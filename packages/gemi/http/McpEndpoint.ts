import type { AnySchema, Infer } from "../ai/Schema";
import type { ServiceToken } from "../container/Container";
import { app } from "../foundation/app";
import type { MiddlewareRegistry } from "../services/middleware/MiddlewareRegistry";
import type { McpToolAnnotations } from "../services/mcp/McpRegistry";
import { overBudget } from "../services/mcp/http/limits";
import {
  checkModernHeaders,
  classify,
  ErrorCode,
  errorResponse,
  isObject,
  JsonRpcError,
  LEGACY_VERSIONS,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  SUPPORTED_VERSIONS,
} from "../services/mcp/http/protocol";
import type { DomainRouter } from "../services/router/DomainRouter";
import type { User } from "../auth/types";
import { requestPublicOrigin } from "../auth/oauth/client";
import { bearerToken } from "../services/mcp/http/callers";
import { McpOAuthServer, type McpOAuthServerOptions } from "../services/mcp/http/oauth/McpOAuthServer";
import type { McpOAuthStore } from "../services/mcp/http/oauth/store";
import { ApiRouter, RouteHandler, type HttpMethod } from "./ApiRouter";
import { HttpRequest } from "./HttpRequest";
import type { Middleware } from "./Middleware";
import { toMiddlewareList, type MiddlewareInput } from "./middlewareList";
import { clientAddress } from "./RateLimitMiddleware";
import { RateLimitExceededError } from "./RateLimitExceededError";
import { RequestContext } from "./requestContext";
import type { CorsPolicy } from "./corsPolicy";

// The services are looked up by their container token, not imported: they
// import the router, which imports this file through `this.mcp()`.
const DOMAIN_ROUTER = { token: "router.domains" } as unknown as ServiceToken<DomainRouter>;
const MIDDLEWARE = { token: "middleware" } as unknown as ServiceToken<MiddlewareRegistry>;

const DEFAULT_RATE_LIMIT = { limit: 600, window: 60 };
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const TWIN = /^(GET|POST|PUT|PATCH|DELETE) (\/\S*)$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const RESOURCE_URI = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/;
/** MCP's error for a URI the server has no resource at. */
const RESOURCE_NOT_FOUND = -32002;

/**
 * Who may call an `McpEndpoint`. Required, so that an endpoint open to
 * everybody is a decision written in the class rather than what a missing
 * resolver means.
 *
 * - `"anonymous"`: anyone, with no credential and no user.
 * - `{ oauth }`: users who signed in to the request's host and agreed, with
 *   an OAuth access token issued on that host (#1468). See `McpEndpointOAuth`.
 */
export type McpEndpointCaller<C = any> = "anonymous" | { oauth: McpEndpointOAuth<C> };

/**
 * OAuth against the host's own users (#1468): every host the endpoint answers
 * on is its own authorization server, with the endpoint's URL on that host
 * (`https://<host>/mcp`) as issuer and resource. A token is bound to it, so
 * one issued on app A is refused on app B, even with one store.
 *
 * Served under the endpoint: `/oauth/register`, `/oauth/authorize`,
 * `/oauth/consent` (gemi's consent page), `/oauth/token`, `/oauth/revoke`,
 * and the metadata at `/.well-known/oauth-protected-resource` and
 * `/.well-known/oauth-authorization-server` under it. Clients look the
 * authorization server up at the origin (`/.well-known/oauth-authorization-server/mcp`):
 * mount `this.mcpWellKnown(Endpoint, "/mcp")` at `"/.well-known"` in the host
 * group's `unprefixedRouter` so they find it.
 *
 * Rate limits: registration (20 an hour per address) and the token endpoint
 * (60 a minute per client) have gemi's own budgets; the endpoint's
 * `rateLimit` covers MCP POSTs only. `.middleware()` on the route reaches the
 * MCP route only, so put an app-level limit on the OAuth routes with a
 * router `middlewares` around the mount if you want one.
 */
export type McpEndpointOAuth<C> = {
  /** Clients, codes and tokens. One store may serve every host. */
  store: McpOAuthStore;
  /**
   * The user a token was issued to, by `String(user.id)`, on every request:
   * look it up in this host's users. `null` refuses the token.
   */
  findUser(id: string, context: C, req: HttpRequest<any, any>): User | null | Promise<User | null>;
  /**
   * The user signed in to this host in the browser, at the consent step, or
   * `null`. Default: gemi's session cookie, which is the host's own.
   */
  sessionUser?(context: C, req: HttpRequest<any, any>): User | null | Promise<User | null>;
  /**
   * Where a signed-out user is sent. `returnTo` is a host-relative path
   * (`/mcp/oauth/consent?request=…`), never a full URL: send the user back to
   * it on this host. Default: `auth.signInPath?redirect=<path>`.
   */
  signInUrl?(returnTo: string, context: C, req: HttpRequest<any, any>): string;
  /**
   * The scopes a client may ask for, by name, with what the consent page says
   * of each. Default `{ mcp: "Use this app's tools as you." }`. A tool's
   * `scopes` name the ones that reach it. A tool or resource without
   * `scopes` is open to every valid token of the host, whatever it carries.
   */
  scopes?: Record<string, string>;
  /** The app's name on the consent page. Default: the host. */
  appName?: string | ((context: C) => string);
} & Pick<McpOAuthServerOptions, "accessTokenTtl" | "refreshTokenTtl" | "registration">;

/** The signed-in caller of an `{ oauth }` endpoint. */
export type McpEndpointUser = {
  user: User;
  /** The scopes the token carries. */
  scopes: string[];
  /** The OAuth client the user authorized. */
  clientId: string;
  /** The grant the token belongs to (one per consent): a key for rate limits and logs. */
  grantId: string;
};

const DEFAULT_SCOPES = { mcp: "Use this app's tools as you." };
const OAUTH_PATHS = ["/oauth/register", "/oauth/authorize", "/oauth/consent", "/oauth/token", "/oauth/revoke"];
const WELL_KNOWN = ["/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"];

/** What a tool's `run` (and `offered`) is handed. */
export type McpEndpointCall<C> = {
  /** What the endpoint's `context(req)` answered for this request. */
  context: C;
  /**
   * The request the route got: its host's `req.domain.params`, its headers,
   * `clientIp(req)`. No user is resolved for it; the caller is anonymous.
   */
  req: HttpRequest<any, any>;
  /**
   * The signed-in user of an `{ oauth }` endpoint, run as; `null` on an
   * anonymous one.
   */
  caller: McpEndpointUser | null;
  /** The tool's name. */
  tool: string;
  /** The call's `params._meta`, as the client sent it (`{}` when there is none). */
  meta: Record<string, unknown>;
  /** Aborts when the client goes away. */
  signal: AbortSignal;
};

/**
 * One tool of an `McpEndpoint`.
 *
 * `inputSchema` is either an `s` schema, which gemi lists as JSON Schema and
 * parses the arguments with (an invalid call is an `isError` result naming
 * what is wrong), or a JSON Schema object, listed exactly as written and not
 * checked: for a protocol that fixes its schemas (an OpenRPC document), with
 * `run` checking the arguments itself. Either way the arguments are an object.
 */
export type McpEndpointTool<C, A = any> = {
  title?: string;
  description: string;
  inputSchema: AnySchema | Record<string, unknown>;
  /** A JSON Schema of the result's `structuredContent`, listed as written. */
  outputSchema?: Record<string, unknown>;
  /** MCP's hints for a client. Advice, never a defence. */
  annotations?: McpToolAnnotations;
  /**
   * The descriptor's `_meta`, listed as written in `tools/list`: an MCP Apps
   * UI's `{ ui: { resourceUri: "ui://..." } }`, say (#1432).
   */
  _meta?: Record<string, unknown>;
  /**
   * Whether this request offers the tool. Decides `tools/list` and
   * `tools/call` alike: a tool not offered is left out of the list, and a
   * call to it is answered as one to a tool that does not exist. Without it
   * the tool is always offered. `caller` is the signed-in user (`null` when
   * anonymous).
   */
  offered?: (context: C, req: HttpRequest<any, any>, caller: McpEndpointUser | null) => boolean | Promise<boolean>;
  /**
   * On an `{ oauth }` endpoint: the scopes that reach the tool, any one of
   * them enough. A token without one is offered neither the tool nor its call.
   * Without it, every signed-in caller is.
   */
  scopes?: string[];
  /**
   * The budget a call spends, before its arguments are read:
   *
   * - `"POST /orders"`: the rate limits of that route, its twin. The route is
   *   looked up in the api of this request's host group (its full path,
   *   without `/api`), and the `rate-limit` middleware in its list — aliases
   *   configured with a `key` of your own included — run as they would for
   *   the route, with the route's `routePath` and this caller's address. Same
   *   middleware, same keys: the call and a direct request share one counter.
   * - `{ limit, window }`: a budget of the tool's own, per client address.
   *
   * Over budget, the call is answered JSON-RPC -32000, HTTP 429, with
   * `Retry-After`.
   */
  rateLimit?: `${HttpMethod} /${string}` | { limit: number; window: number };
  /**
   * Runs the call. What it answers becomes the result:
   *
   * - an object: `structuredContent`, and the same JSON as text;
   * - a string: the text;
   * - `McpEndpoint.result(body, { isError: true })`: a business outcome the
   *   client should read (a 404, a validation failure) as an error result,
   *   `structuredContent` included.
   *
   * Throw an `McpEndpointError` to answer a JSON-RPC error instead, with the
   * HTTP status and headers it names. Anything else thrown is logged and
   * answered as an error result that says only that the tool failed.
   */
  run: (args: A, call: McpEndpointCall<C>) => unknown | Promise<unknown>;
};

/**
 * One static resource of an `McpEndpoint`, served at its URI by
 * `resources/list` and `resources/read` (#1432): the HTML of an MCP Apps UI
 * (`ui://...`, MIME `text/html;profile=mcp-app`, `_meta.ui.csp`), say.
 */
export type McpEndpointResourceMeta = Record<string, unknown>;

export type McpEndpointResource<C> = {
  name: string;
  title?: string;
  description?: string;
  mimeType: string;
  /**
   * Listed in `resources/list` and answered with the contents of
   * `resources/read`. A function of the context and the request answers the
   * `_meta` of that request (#1455): a host's own `ui.domain` or CSP domains,
   * when one endpoint answers on many hosts. It runs once a request, for an
   * offered resource only; `undefined` leaves `_meta` out.
   */
  _meta?:
    | McpEndpointResourceMeta
    | ((
        context: C,
        req: HttpRequest<any, any>,
        caller: McpEndpointUser | null,
      ) => McpEndpointResourceMeta | undefined | Promise<McpEndpointResourceMeta | undefined>);
  /**
   * Whether this request offers the resource, as a tool's `offered`: one not
   * offered is left out of the list, and reading it is answered as reading a
   * URI there is nothing at (-32002). Without it the resource is always offered.
   */
  offered?: (context: C, req: HttpRequest<any, any>, caller: McpEndpointUser | null) => boolean | Promise<boolean>;
  /**
   * On an `{ oauth }` endpoint: the scopes that reach the resource, any one
   * of them enough, checked on list and read as a tool's. Without it, every
   * signed-in caller may list and read it.
   */
  scopes?: string[];
  /**
   * The resource's text. Throw an `McpEndpointError` to answer a JSON-RPC
   * error of your own; anything else thrown is reported and logged, and
   * answered as an internal error.
   */
  read: (context: C, req: HttpRequest<any, any>, caller: McpEndpointUser | null) => string | Promise<string>;
  /**
   * On a 2026-07-28 request: how long a client may keep the contents of
   * `resources/read`, in milliseconds (#1498). Default 60_000. A static MCP
   * Apps HTML document can say longer, say 3_600_000.
   */
  ttlMs?: number;
  /**
   * On a 2026-07-28 request: `"public"` when the contents are the same for
   * every caller of this endpoint, `"private"` when they depend on the caller
   * or the host (#1498). Default `"private"`.
   */
  cacheScope?: "public" | "private";
};

/**
 * A JSON-RPC error a tool answers instead of a result, with the HTTP status
 * the response goes out with (default 200) and any headers of its own.
 *
 * ```ts
 * throw new McpEndpointError(-32000, "Conflict", { status: 409, data: reply.body });
 * ```
 */
export class McpEndpointError extends Error {
  readonly status: number;
  readonly data?: unknown;
  readonly headers?: Record<string, string>;

  constructor(
    readonly code: number,
    message: string,
    options: { status?: number; data?: unknown; headers?: Record<string, string> } = {},
  ) {
    super(message);
    this.name = "McpEndpointError";
    this.status = options.status ?? 200;
    this.data = options.data;
    this.headers = options.headers;
  }
}

/** An icon for `McpServerInfo.icons`, as MCP 2025-11-25 defines it. */
export type McpServerIcon = {
  /** An https URL or a `data:` URI. */
  src: string;
  /** `"image/png"`, `"image/svg+xml"`, ... when the source's own type is missing or generic. */
  mimeType?: string;
  /** `"48x48"`, `"96x96"`, or `"any"` for a scalable one. */
  sizes?: string[];
  /** The background it is drawn for. */
  theme?: "light" | "dark";
};

/**
 * What `initialize` and `server/discover` say about the server (#1458).
 * `name` and `version` default to `"gemi"` and `"1.0.0"`; the rest is sent
 * only when it is set.
 */
export type McpServerInfo = {
  name?: string;
  version?: string;
  /** The name clients show people, in their connector lists. */
  title?: string;
  description?: string;
  websiteUrl?: string;
  icons?: McpServerIcon[];
  /** The `instructions` the model reads about the server. */
  instructions?: string;
};

const RESULT = Symbol("McpEndpoint.result");

type ExplicitResult = {
  [RESULT]: true;
  body: unknown;
  isError: boolean;
  text?: string;
};

/**
 * An MCP endpoint served by a route, for callers who carry no credential: a
 * public protocol's MCP binding, on every host of a domain group (#1401).
 *
 * `route.mcp.remote` is the app's own endpoint: one URL, callers who signed
 * in (OAuth, an API key), the `McpRouter`'s tools run as them. This is the
 * other kind. It is mounted like any route, so it answers on whichever hosts
 * its router serves, and the request decides everything: its host's context,
 * which tools there are, and what each answers. Both can exist in one app.
 *
 * ```ts
 * export class ShopMcp extends McpEndpoint<Shop> {
 *   caller = "anonymous" as const;
 *   server = { name: "shop", version: "1.0.0" };
 *   context = (req: HttpRequest) => Shop.forHost(req.domain?.params.shop);
 *   tools = {
 *     search: this.tool({
 *       description: "Searches the catalog.",
 *       inputSchema: s.object({ query: s.string() }),
 *       offered: (shop) => shop.hasCatalog,
 *       rateLimit: "POST /catalog/search",
 *       run: ({ query }, { context }) => context.search(query),
 *     }),
 *   };
 * }
 *
 * // the shop group's api router
 * "/mcp": this.mcp(ShopMcp).middleware(["rate-limit:120"]),
 * ```
 *
 * The transport is Streamable HTTP, stateless: every POST is answered with
 * one JSON response. No session id is issued, no SSE stream is opened (a
 * progress token is ignored), and GET and DELETE answer 405. Both protocol
 * eras are spoken: `initialize`, `ping`, `tools/list`, `tools/call`,
 * `resources/list` and `resources/read` (when there are `resources`), and the
 * 2026-07-28 stateless requests (`server/discover`, `_meta`).
 */
export abstract class McpEndpoint<C = undefined> {
  static readonly __brand = "McpEndpoint";

  /** Who may call. Required: see `McpEndpointCaller`. */
  abstract caller: McpEndpointCaller<C>;

  /**
   * What `initialize` and `server/discover` say about the server: the same
   * for every request, or a function of the request's context, resolved per
   * request (one tenant's title, icons and instructions). A function that
   * throws fails the request like any other error.
   *
   * ```ts
   * server = (shop: Shop) => ({ name: "shop", title: shop.name, icons: [{ src: shop.logoUrl }] });
   * ```
   */
  server?: McpServerInfo | ((context: C, req: HttpRequest<any, any>) => McpServerInfo | Promise<McpServerInfo>);

  /**
   * Each client address's budget at the endpoint, per `window` seconds: every
   * POST counts once. Default 600 per 60 s; `false` turns it off (the route's
   * own `rate-limit` middleware still runs). Tools spend their own budgets on
   * top (`rateLimit` on the tool).
   */
  rateLimit?: { limit: number; window: number } | false;

  /** The largest request body accepted, in bytes. Default 1 MiB. */
  maxBodyBytes?: number;

  /** The tools, by name. */
  abstract tools: Record<string, McpEndpointTool<C>>;

  /**
   * Static resources, by URI (#1432). When there are any, the endpoint
   * declares the `resources` capability and answers `resources/list`,
   * `resources/read` and `resources/templates/list` (always empty); no
   * subscriptions, templates or list changes.
   */
  resources?: Record<string, McpEndpointResource<C>>;

  /**
   * Once per POST, before the body is read: what this request's tools work
   * on (the host's tenant, say). `null` (or `undefined`) answers 404, for a
   * host that has nothing to serve; a `Response` is answered as it is. Without it the
   * context is `undefined`.
   */
  context?(
    req: HttpRequest<any, any>,
  ): C | null | undefined | Response | Promise<C | null | undefined | Response>;

  /** Declares a tool, typed by the endpoint's context and the tool's schema. */
  protected tool<S extends AnySchema>(
    tool: McpEndpointTool<C, Infer<S>> & { inputSchema: S },
  ): McpEndpointTool<C>;
  protected tool(tool: McpEndpointTool<C, Record<string, unknown>>): McpEndpointTool<C>;
  protected tool(tool: McpEndpointTool<C, any>): McpEndpointTool<C> {
    return tool;
  }

  /**
   * A result said explicitly: `isError` for a business outcome the client
   * should read as a failure. `body` is the `structuredContent` (an object),
   * and its JSON the text unless `text` is given.
   */
  static result(body: unknown, options: { isError?: boolean; text?: string } = {}): ExplicitResult {
    return { [RESULT]: true, body, isError: options.isError === true, text: options.text };
  }

  // --- mounting ---------------------------------------------------------------

  /** @internal The routes `this.mcp(Endpoint)` mounts. */
  static __routes(this: new () => McpEndpoint<any>): McpEndpointRoute {
    const endpoint = new this();
    endpoint.check(this.name || "McpEndpoint");
    return endpoint.oauth() ? (oauthRoutes(endpoint) as unknown as McpEndpointRoute) : new McpEndpointRoute(endpoint);
  }

  /** @internal The routes `this.mcpWellKnown(Endpoint)` mounts. */
  static __wellKnown(this: new () => McpEndpoint<any>, path: string): typeof ApiRouter {
    if (!/^\/[^?#]*[^/?#]$/.test(path)) {
      throw new Error(`mcpWellKnown(): "${path}" must be the endpoint's full path, like "/mcp".`);
    }
    const endpoint = new this();
    endpoint.check(this.name || "McpEndpoint");
    if (!endpoint.oauth()) {
      throw new Error(`${endpoint.checked}: mcpWellKnown() is for an endpoint with caller = { oauth }.`);
    }
    return wellKnownRoutes(endpoint, path);
  }

  private checked?: string;

  /** @internal */
  oauth(): McpEndpointOAuth<C> | null {
    const caller = this.caller as unknown;
    return isObject(caller) && isObject(caller.oauth) ? (caller.oauth as McpEndpointOAuth<C>) : null;
  }

  private scopeList(): { name: string; description: string }[] {
    const scopes = this.oauth()?.scopes ?? DEFAULT_SCOPES;
    return Object.entries(scopes).map(([name, description]) => ({ name, description }));
  }

  private checkScopes(at: string, scopes: unknown) {
    if (scopes === undefined) return;
    if (!this.oauth()) throw new Error(`${at}: scopes are for an endpoint with caller = { oauth }.`);
    const known = this.scopeList().map((scope) => scope.name);
    if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((scope) => !known.includes(scope))) {
      throw new Error(`${at}: scopes must list scopes of caller.oauth.scopes (${known.join(", ")}).`);
    }
  }

  private check(where: string) {
    this.checked = where;
    const oauth = this.oauth();
    if ((this.caller as unknown) !== "anonymous" && !oauth) {
      throw new Error(
        `${where}: set \`caller = "anonymous" as const\` to serve this endpoint to anyone, or \`caller = { oauth: {...} }\` to users signed in to the host. It is required: an endpoint that names no caller would be open without anybody having said so.`,
      );
    }
    if (oauth) {
      if (!isObject(oauth.store) || typeof oauth.findUser !== "function") {
        throw new Error(`${where}: caller.oauth needs a store and findUser(id, context, req).`);
      }
      if (oauth.scopes !== undefined) {
        if (!isObject(oauth.scopes) || Object.keys(oauth.scopes).length === 0) {
          throw new Error(`${where}: caller.oauth.scopes must name at least one scope, with its description.`);
        }
        for (const [name, description] of Object.entries(oauth.scopes)) {
          if (!/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(name) || typeof description !== "string") {
            throw new Error(`${where}: scope "${name}" must be a scope token, with a description.`);
          }
        }
      }
    }
    if (!isObject(this.tools)) {
      throw new Error(`${where}: tools must be an object of tools, by name.`);
    }
    for (const [name, tool] of Object.entries(this.tools)) {
      const at = `${where}: tool "${name}"`;
      if (!TOOL_NAME.test(name)) {
        throw new Error(`${at}: a tool name is 1 to 128 letters, digits, "_", "-" or ".".`);
      }
      if (!isObject(tool) || typeof tool.run !== "function" || typeof tool.description !== "string") {
        throw new Error(`${at} needs a description and a run().`);
      }
      if (!isObject(tool.inputSchema)) {
        throw new Error(`${at}: inputSchema must be an s schema or a JSON Schema object.`);
      }
      if (tool.offered !== undefined && typeof tool.offered !== "function") {
        throw new Error(`${at}: offered must be a function.`);
      }
      this.checkScopes(at, tool.scopes);
      const limit = tool.rateLimit;
      if (typeof limit === "string") {
        if (!TWIN.test(limit)) {
          throw new Error(`${at}: rateLimit "${limit}" is not "METHOD /path", like "POST /orders".`);
        }
      } else if (limit !== undefined && !isBudget(limit)) {
        throw new Error(`${at}: rateLimit must be "METHOD /path" or { limit, window } in positive numbers.`);
      }
    }
    if (this.resources !== undefined) {
      if (!isObject(this.resources) || Array.isArray(this.resources)) {
        throw new Error(`${where}: resources must be an object of resources, by URI.`);
      }
      for (const [uri, resource] of Object.entries(this.resources)) {
        const at = `${where}: resource "${uri}"`;
        if (!RESOURCE_URI.test(uri)) {
          throw new Error(`${at}: the key must be a URI, like "ui://shop/card.html".`);
        }
        if (!isObject(resource) || typeof resource.read !== "function") {
          throw new Error(`${at} needs a read().`);
        }
        if (typeof resource.name !== "string" || resource.name === "") {
          throw new Error(`${at} needs a name.`);
        }
        if (typeof resource.mimeType !== "string" || resource.mimeType === "") {
          throw new Error(`${at} needs a mimeType.`);
        }
        if (resource.offered !== undefined && typeof resource.offered !== "function") {
          throw new Error(`${at}: offered must be a function.`);
        }
        this.checkScopes(at, resource.scopes);
        if (resource._meta !== undefined && typeof resource._meta !== "function" && !isObject(resource._meta)) {
          throw new Error(`${at}: _meta must be an object or a function of the context and the request.`);
        }
        if (resource.ttlMs !== undefined && !(Number.isSafeInteger(resource.ttlMs) && resource.ttlMs >= 0)) {
          throw new Error(`${at}: ttlMs must be a whole number of milliseconds, 0 or more.`);
        }
        if (resource.cacheScope !== undefined && resource.cacheScope !== "public" && resource.cacheScope !== "private") {
          throw new Error(`${at}: cacheScope must be "public" or "private".`);
        }
      }
    }
    if (this.server !== undefined && typeof this.server !== "function" && !isObject(this.server)) {
      throw new Error(`${where}: server must be an object or a function of the context.`);
    }
    if (this.rateLimit !== undefined && this.rateLimit !== false && !isBudget(this.rateLimit)) {
      throw new Error(`${where}: rateLimit must be { limit, window } in positive numbers, or false.`);
    }
  }

  // --- the request --------------------------------------------------------------

  /** @internal */
  async __post(req: HttpRequest<any, any>): Promise<Response> {
    const raw = req.rawRequest;
    const budget = this.rateLimit === false ? null : (this.rateLimit ?? DEFAULT_RATE_LIMIT);
    if (budget) {
      const retryAfter = await overBudget(`mcp-endpoint:${clientAddress(req)}:${req.routePath ?? "*"}`, budget);
      if (retryAfter !== null) {
        return json(
          errorResponse(null, new JsonRpcError(ErrorCode.InvalidRequest, "Rate limit exceeded.")),
          429,
          { "Retry-After": String(retryAfter) },
        );
      }
    }
    if (!/^application\/json\s*(;|$)/i.test(raw.headers.get("content-type") ?? "")) {
      return new Response("Content-Type must be application/json.", {
        status: 415,
        headers: { "Cache-Control": "no-store" },
      });
    }
    const versionHeader = raw.headers.get("mcp-protocol-version");
    if (versionHeader !== null && !SUPPORTED_VERSIONS.includes(versionHeader)) {
      return json(
        errorResponse(
          null,
          new JsonRpcError(ErrorCode.InvalidRequest, `Unsupported MCP-Protocol-Version: ${versionHeader.slice(0, 40)}`),
        ),
        400,
      );
    }

    // The host's context first: a host with nothing to serve has its body
    // neither read nor parsed.
    const context = this.context ? await this.context(req) : (undefined as C);
    if (context instanceof Response) return context;
    // `undefined` from a `context()` that forgot to say `null` is a 404 too,
    // never a context of nothing handed to every tool.
    if (context === null || (this.context && context === undefined)) {
      return json(errorResponse(null, new JsonRpcError(ErrorCode.InvalidRequest, "Not found.")), 404);
    }

    // Signed in before the body is read: nobody gets a large body parsed
    // without a credential.
    let caller: McpEndpointUser | null = null;
    if (this.oauth()) {
      const server = this.oauthServer(req, context as C, routeBase(req, ""));
      const resolution = bearerToken(raw) === null ? null : await server.resolve(raw);
      if (resolution === null || resolution.ok === false) {
        const description = resolution?.ok === false ? resolution.description : null;
        const challenge =
          server.challenge() + (description ? `, error="invalid_token", error_description=${quoted(description)}` : "");
        return json(
          errorResponse(null, new JsonRpcError(ErrorCode.InvalidRequest, description ?? "Sign in to use this server.")),
          401,
          { "WWW-Authenticate": challenge },
        );
      }
      const { principal } = resolution;
      caller = {
        user: principal.user as User,
        scopes: [...(principal.scopes ?? [])],
        clientId: String(principal.clientId),
        grantId: String(principal.id),
      };
    }

    let body: unknown;
    const max = this.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    try {
      body = JSON.parse(await readBody(raw, max));
    } catch (error) {
      if (error instanceof TooLarge) {
        return json(
          errorResponse(null, new JsonRpcError(ErrorCode.InvalidRequest, `The request is larger than ${max} bytes.`)),
          413,
        );
      }
      return json(errorResponse(null, new JsonRpcError(ErrorCode.ParseError, "Parse error.")), 400);
    }

    const id = isObject(body) && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null;
    try {
      return await this.dispatch(req, context as C, caller, body);
    } catch (error) {
      if (error instanceof McpEndpointError) {
        return json(
          errorResponse(id, new JsonRpcError(error.code, error.message, error.data)),
          error.status,
          error.headers,
        );
      }
      if (error instanceof JsonRpcError) {
        return json(errorResponse(id, error), error.status);
      }
      this.report(req, error);
      console.error(`[gemi/mcp] ${this.checked} failed:`, error);
      return json(errorResponse(id, new JsonRpcError(ErrorCode.InternalError, "Internal error.")), 500);
    }
  }

  /**
   * An unexpected error, answered here, goes to the api router's
   * `onRequestFail` first (#1428): the one a controller's throw reaches, the
   * host group's own when it has one.
   */
  private report(req: HttpRequest<any, any>, error: unknown) {
    app(DOMAIN_ROUTER).dispatchers(req.domain).api.reportFailure(req, error);
  }

  /**
   * @internal The OAuth endpoints and metadata of this request's host, for
   * the endpoint mounted at `base`.
   */
  async __oauth(req: HttpRequest<any, any>, base: string): Promise<Response> {
    const context = this.context ? await this.context(req) : (undefined as C);
    if (context instanceof Response) return context;
    if (context === null || (this.context && context === undefined)) {
      return new Response("Not found.", { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    const answered = await this.oauthServer(req, context as C, base).handle(req.rawRequest);
    return answered ?? new Response("Not found.", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  /**
   * The host's authorization server: built for the request, with the
   * endpoint's URL on this host as its resource, so whatever it issues is
   * bound to this host.
   */
  private oauthServer(req: HttpRequest<any, any>, context: C, base: string): McpOAuthServer {
    const oauth = this.oauth()!;
    const resource = `${requestPublicOrigin(req.rawRequest, { trustedSchemeOnly: true })}${base}`;
    const scopes = this.scopeList();
    const server = new McpOAuthServer({
      store: oauth.store,
      issuer: "resource",
      findUser: async (id) => (await oauth.findUser(id, context, req)) ?? null,
      sessionUser: oauth.sessionUser ? async () => (await oauth.sessionUser!(context, req)) ?? null : undefined,
      signInUrl: oauth.signInUrl ? (back) => oauth.signInUrl!(back, context, req) : undefined,
      appName: typeof oauth.appName === "function" ? oauth.appName(context) : oauth.appName,
      accessTokenTtl: oauth.accessTokenTtl,
      refreshTokenTtl: oauth.refreshTokenTtl,
      registration: oauth.registration,
    });
    // Only `scopes()` of the registry is read by the server.
    server.boot({ resource, registry: { scopes: () => scopes } as never });
    return server;
  }

  private async dispatch(
    req: HttpRequest<any, any>,
    context: C,
    caller: McpEndpointUser | null,
    body: unknown,
  ): Promise<Response> {
    const incoming = classify(body);
    // A notification, or a response to a request this server never sends:
    // accepted, with nothing to answer.
    if (incoming.kind !== "request") return new Response(null, { status: 202 });
    const { message } = incoming;
    const params = message.params ?? {};
    const meta = isObject(params._meta) ? params._meta : {};

    const version = meta[META_PROTOCOL_VERSION];
    const modern = typeof version === "string";
    if (modern) checkModernHeaders(req.rawRequest, message, version);

    // Resolved at most once per request, and only when the answer says it.
    let described: Promise<McpServerInfo> | undefined;
    const describe = () => (described ??= this.describe(req, context));
    // Every 2026-07-28 result carries it: resolved before a tool runs, so a
    // describer that throws fails the request before any tool does its work.
    if (modern) await describe();
    const result = await this.answer(req, context, caller, message.method, params, meta, modern, describe);
    return json({ jsonrpc: "2.0", id: message.id, result: modern ? await this.complete(result, describe) : result }, 200);
  }

  private async describe(req: HttpRequest<any, any>, context: C): Promise<McpServerInfo> {
    const server = this.server;
    const info = typeof server === "function" ? await server.call(this, context, req) : (server ?? {});
    if (!isObject(info)) {
      throw new Error(`${this.checked}: server(context, req) must answer an object, got ${info === null ? "null" : typeof info}.`);
    }
    return info as McpServerInfo;
  }

  private async answer(
    req: HttpRequest<any, any>,
    context: C,
    caller: McpEndpointUser | null,
    method: string,
    params: Record<string, unknown>,
    meta: Record<string, unknown>,
    modern: boolean,
    describe: () => Promise<McpServerInfo>,
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case "initialize": {
        if (modern) break;
        const requested = params.protocolVersion;
        const info = await describe();
        return {
          protocolVersion: (LEGACY_VERSIONS as readonly unknown[]).includes(requested) ? requested : LEGACY_VERSIONS[0],
          capabilities: { tools: { listChanged: false }, ...(this.hasResources() ? { resources: {} } : {}) },
          serverInfo: serverInfo(info),
          ...(info.instructions ? { instructions: info.instructions } : {}),
        };
      }
      case "server/discover": {
        if (!modern) break;
        const info = await describe();
        return {
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: { tools: {}, ...(this.hasResources() ? { resources: {} } : {}) },
          ...(info.instructions ? { instructions: info.instructions } : {}),
          // Required on a DiscoverResult (#1498). The answer can depend on the
          // host and the caller (server, offered tools), so it stays private.
          ttlMs: 60_000,
          cacheScope: "private",
        };
      }
      case "ping":
        return {};
      case "tools/list": {
        const tools: Record<string, unknown>[] = [];
        for (const [name, tool] of Object.entries(this.tools)) {
          if (await this.offersTool(tool, context, req, caller)) tools.push(toolJson(name, tool));
        }
        // The list is this host's: cached by the client for this endpoint only.
        return modern ? { tools, ttlMs: 60_000, cacheScope: "private" } : { tools };
      }
      case "tools/call":
        return await this.call(req, context, caller, params, meta);
      case "resources/list": {
        if (!this.hasResources()) break;
        const resources: Record<string, unknown>[] = [];
        for (const [uri, resource] of Object.entries(this.resources!)) {
          if (!(await this.offersTool(resource, context, req, caller))) continue;
          const _meta = await this.guard(req, uri, () => resourceMeta(resource, context, req, caller));
          resources.push(resourceJson(uri, resource, _meta));
        }
        return modern ? { resources, ttlMs: 60_000, cacheScope: "private" } : { resources };
      }
      case "resources/templates/list":
        if (!this.hasResources()) break;
        // Only static resources are served: the list is always empty (#1455).
        return modern
          ? { resourceTemplates: [], ttlMs: 60_000, cacheScope: "private" }
          : { resourceTemplates: [] };
      case "resources/read":
        if (!this.hasResources()) break;
        return await this.read(req, context, caller, params, modern);
    }
    throw new JsonRpcError(ErrorCode.MethodNotFound, `Method not found: ${method.slice(0, 100)}`);
  }

  private async call(
    req: HttpRequest<any, any>,
    context: C,
    caller: McpEndpointUser | null,
    params: Record<string, unknown>,
    meta: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const name = params.name;
    const tool = typeof name === "string" && Object.hasOwn(this.tools, name) ? this.tools[name] : undefined;
    // A tool this host does not offer is answered as one there is none of,
    // as its listing leaves it out.
    if (!tool || !(await this.offersTool(tool, context, req, caller))) {
      throw new JsonRpcError(ErrorCode.InvalidParams, `Unknown tool: ${String(name).slice(0, 100)}`);
    }

    // Spent before the arguments are read, as the twin's middleware spends it
    // before its handler parses the body.
    const retryAfter = await this.spend(req, name as string, tool);
    if (retryAfter !== null) {
      throw new McpEndpointError(-32000, "Rate limit exceeded", {
        status: 429,
        data: { retry_after: retryAfter },
        headers: { "Retry-After": String(retryAfter) },
      });
    }

    let args = params.arguments === undefined ? {} : params.arguments;
    if (!isObject(args)) {
      throw new JsonRpcError(ErrorCode.InvalidParams, "arguments must be an object.");
    }
    if (isSchema(tool.inputSchema)) {
      const parsed = tool.inputSchema.safeParse(args);
      if (parsed.ok === false) {
        return {
          content: [{ type: "text", text: `Invalid arguments for "${name}": ${parsed.errors.join(", ")}` }],
          isError: true,
        };
      }
      args = parsed.value;
    }

    let value: unknown;
    try {
      value = await tool.run(args, {
        context,
        req,
        caller,
        tool: name as string,
        meta,
        signal: req.rawRequest.signal,
      });
    } catch (error) {
      if (error instanceof McpEndpointError || error instanceof JsonRpcError) throw error;
      this.report(req, error);
      console.error(`[gemi/mcp] ${this.checked}: "${name}" failed:`, error);
      return { content: [{ type: "text", text: `"${name}" failed on the server.` }], isError: true };
    }
    return toolResult(value);
  }

  private async read(
    req: HttpRequest<any, any>,
    context: C,
    caller: McpEndpointUser | null,
    params: Record<string, unknown>,
    modern: boolean,
  ): Promise<Record<string, unknown>> {
    const uri = params.uri;
    const resource =
      typeof uri === "string" && Object.hasOwn(this.resources!, uri) ? this.resources![uri] : undefined;
    // A resource this host does not offer is answered as one there is none of.
    if (!resource || !(await this.offersTool(resource, context, req, caller))) {
      throw new JsonRpcError(
        RESOURCE_NOT_FOUND,
        "Resource not found",
        typeof uri === "string" ? { uri: uri.slice(0, 2048) } : undefined,
      );
    }
    const text = await this.guard(req, uri as string, async () => {
      const text: unknown = await resource.read(context, req, caller);
      if (typeof text !== "string") {
        throw new Error(`read() must answer a string, and answered ${text === null ? "null" : typeof text}.`);
      }
      return text;
    });
    const _meta = await this.guard(req, uri as string, () => resourceMeta(resource, context, req, caller));
    const contents = [{ uri, mimeType: resource.mimeType, text, ...(_meta ? { _meta } : {}) }];
    // A ReadResourceResult of the 2026-07-28 era requires both (#1498); the
    // legacy era has neither.
    return modern
      ? { contents, ttlMs: resource.ttlMs ?? 60_000, cacheScope: resource.cacheScope ?? "private" }
      : { contents };
  }

  /**
   * Runs a resource's own code (`read`, a `_meta` function): an
   * `McpEndpointError` is its answer, anything else is reported, logged and
   * answered as an internal error.
   */
  private async guard<T>(req: HttpRequest<any, any>, uri: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof McpEndpointError || error instanceof JsonRpcError) throw error;
      this.report(req, error);
      console.error(`[gemi/mcp] ${this.checked}: resource "${uri}" failed:`, error);
      throw new JsonRpcError(ErrorCode.InternalError, "Internal error.", undefined, 500);
    }
  }

  private hasResources() {
    return this.resources !== undefined && Object.keys(this.resources).length > 0;
  }

  /**
   * A tool or resource is offered when its scopes reach the caller, and its
   * `offered` says so.
   */
  private async offersTool(
    tool: Pick<McpEndpointTool<C>, "scopes" | "offered">,
    context: C,
    req: HttpRequest<any, any>,
    caller: McpEndpointUser | null,
  ) {
    if (tool.scopes && !tool.scopes.some((scope) => caller?.scopes.includes(scope))) return false;
    return tool.offered ? (await tool.offered(context, req, caller)) === true : true;
  }

  /** The tool's budget: the seconds to wait when it is spent, else `null`. */
  private async spend(req: HttpRequest<any, any>, name: string, tool: McpEndpointTool<C>): Promise<number | null> {
    const limit = tool.rateLimit;
    if (limit === undefined) return null;
    if (typeof limit !== "string") {
      return await overBudget(`mcp-endpoint-tool:${clientAddress(req)}:${req.routePath ?? "*"}:${name}`, limit);
    }
    const [, method, path] = TWIN.exec(limit)!;
    const limiters = this.twinLimits(req, name, method, path);
    if (limiters.length === 0) return null;
    // The twin's middleware, run as for a request to the twin: its routePath,
    // and this request's address (the raw request is the same one), so its
    // key, whatever `key` an alias was configured with, is the twin's.
    const twin = new HttpRequest(req.rawRequest, {}, "api", path);
    try {
      await RequestContext.run(twin, async () => {
        for (const { Middleware, params } of limiters) {
          await new Middleware(twin).run(...params);
        }
      });
    } catch (error) {
      if (error instanceof RateLimitExceededError || (error as { name?: string })?.name === "RateLimitExceededError") {
        const ms = (error as RateLimitExceededError).retryAfter ?? 1000;
        return Math.max(1, Math.ceil(ms / 1000));
      }
      throw error;
    }
    return null;
  }

  /**
   * The rate-limit middleware of `method path` in the api of the request's
   * host group. A twin that is not there is the app's mistake, and fails
   * every call of the tool loudly rather than letting it run unlimited.
   */
  private twinLimits(req: HttpRequest<any, any>, name: string, method: string, path: string) {
    const api = app(DOMAIN_ROUTER).dispatchers(req.domain).api;
    // Under `/api` first, then the group's routes outside it (#1426).
    const route = api.flatRoutes[path]?.[method] ?? api.unprefixed?.flatRoutes[path]?.[method];
    if (!route) {
      throw new Error(
        `${this.checked}: tool "${name}" spends the rate limits of ${method} ${path}, and this host's api has no such route. Name the route by its full path, without /api.`,
      );
    }
    return app(MIDDLEWARE)
      .resolve(route.middleware)
      .filter(({ Middleware }) => (Middleware as { isRateLimit?: unknown }).isRateLimit === true) as {
      Middleware: new (req: HttpRequest) => Middleware & { run(...params: string[]): unknown };
      params: string[];
    }[];
  }

  private async complete(result: Record<string, unknown>, describe: () => Promise<McpServerInfo>) {
    return { resultType: "complete", ...result, _meta: { [META_SERVER_INFO]: serverInfo(await describe()) } };
  }
}

/** MCP's `Implementation`: name and version always, the rest only when set. */
function serverInfo(info: McpServerInfo): Record<string, unknown> {
  return {
    name: info.name ?? "gemi",
    version: info.version ?? "1.0.0",
    ...(info.title ? { title: info.title } : {}),
    ...(info.description ? { description: info.description } : {}),
    ...(info.websiteUrl ? { websiteUrl: info.websiteUrl } : {}),
    ...(Array.isArray(info.icons) && info.icons.length > 0 ? { icons: info.icons.map(icon) } : {}),
  };
}

function icon(given: McpServerIcon): McpServerIcon {
  return {
    src: given.src,
    ...(given.mimeType ? { mimeType: given.mimeType } : {}),
    ...(given.sizes ? { sizes: given.sizes } : {}),
    ...(given.theme ? { theme: given.theme } : {}),
  };
}

/**
 * What `this.mcp(Endpoint)` mounts: POST runs the endpoint, GET and DELETE
 * answer 405 (no stream to open, no session to end). `.middleware()` and
 * `.cors()` apply to all three.
 */
export class McpEndpointRoute {
  post: RouteHandler<"POST", any, any, any>;
  get: RouteHandler<"GET", any, any, any>;
  delete: RouteHandler<"DELETE", any, any, any>;

  constructor(endpoint: McpEndpoint<any>) {
    this.post = new RouteHandler("POST", (req: HttpRequest<any, any>) => endpoint.__post(req));
    const notAllowed = (_req: HttpRequest<any, any>) =>
      new Response(null, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } });
    this.get = new RouteHandler("GET", notAllowed);
    this.delete = new RouteHandler("DELETE", notAllowed);
    this.get.__internal_refuses = true;
    this.delete.__internal_refuses = true;
  }

  middleware(middlewareList: MiddlewareInput) {
    const list = toMiddlewareList(middlewareList);
    for (const handler of [this.post, this.get, this.delete]) handler.middleware(list);
    return this;
  }

  cors(policy: CorsPolicy | false) {
    for (const handler of [this.post, this.get, this.delete]) handler.cors(policy);
    return this;
  }
}

/** The endpoint's own path: the request's, less the sub-path the route serves. */
function routeBase(req: HttpRequest<any, any>, suffix: string): string {
  const path = new URL(req.rawRequest.url).pathname.replace(/\/$/, "");
  return suffix && path.endsWith(suffix) ? path.slice(0, -suffix.length) : path;
}

/**
 * What `this.mcp(Endpoint)` mounts for an `{ oauth }` endpoint: a router of
 * the MCP route and its host's OAuth endpoints. `.middleware()` and `.cors()`
 * apply to the MCP route only: the OAuth endpoints set their own CORS, and a
 * middleware that wants a signed-in user would lock the sign-in itself out.
 */
function oauthRoutes(endpoint: McpEndpoint<any>) {
  const mcp = new McpEndpointRoute(endpoint);
  const handlers: Record<string, Record<string, RouteHandler<any, any, any, any>>> = {
    "/": { post: mcp.post, get: mcp.get, delete: mcp.delete },
  };
  for (const suffix of [...OAUTH_PATHS, ...WELL_KNOWN]) {
    const run = (req: HttpRequest<any, any>) => endpoint.__oauth(req, routeBase(req, suffix));
    const methods = suffix === "/oauth/consent" ? ["get", "post"] : suffix === "/oauth/authorize" || suffix.startsWith("/.well-known") ? ["get"] : ["post"];
    handlers[suffix] = Object.fromEntries(methods.map((method) => [method, new RouteHandler(method.toUpperCase() as HttpMethod, run)]));
  }
  return class McpEndpointOAuthRoutes extends ApiRouter {
    routes = handlers as never;
    static middleware(list: MiddlewareInput) {
      mcp.middleware(list);
      return this;
    }
    static cors(policy: CorsPolicy | false) {
      mcp.cors(policy);
      return this;
    }
  };
}

/**
 * What `this.mcpWellKnown(Endpoint)` mounts at `"/.well-known"`: the host's
 * metadata where clients look first, by RFC 9728 and RFC 8414 path insertion
 * (`/.well-known/oauth-authorization-server/mcp` for the endpoint at `/mcp`).
 */
function wellKnownRoutes(endpoint: McpEndpoint<any>, path: string): typeof ApiRouter {
  const run = (req: HttpRequest<any, any>) => endpoint.__oauth(req, path);
  return class McpEndpointWellKnown extends ApiRouter {
    routes = {
      [`/oauth-protected-resource${path}`]: new RouteHandler("GET", run),
      [`/oauth-authorization-server${path}`]: new RouteHandler("GET", run),
    } as never;
  };
}

function toolJson(name: string, tool: McpEndpointTool<any>): Record<string, unknown> {
  return {
    name,
    ...(tool.title ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: isSchema(tool.inputSchema) ? tool.inputSchema.toJSONSchema() : tool.inputSchema,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    ...(tool.annotations || tool.title
      ? { annotations: { ...(tool.title ? { title: tool.title } : {}), ...tool.annotations } }
      : {}),
    ...(tool._meta ? { _meta: tool._meta } : {}),
  };
}

/** A resource's `_meta` for this request: as written, or what its function answers. */
async function resourceMeta<C>(
  resource: McpEndpointResource<C>,
  context: C,
  req: HttpRequest<any, any>,
  caller: McpEndpointUser | null,
): Promise<McpEndpointResourceMeta | undefined> {
  const meta = resource._meta;
  if (typeof meta !== "function") return meta;
  const value: unknown = await meta(context, req, caller);
  if (value !== undefined && !isObject(value)) {
    const got = value === null ? "null" : Array.isArray(value) ? "an array" : typeof value;
    throw new Error(`_meta(context, req) must answer an object or undefined, and answered ${got}.`);
  }
  return value as McpEndpointResourceMeta | undefined;
}

function resourceJson(
  uri: string,
  resource: McpEndpointResource<any>,
  _meta: McpEndpointResourceMeta | undefined,
): Record<string, unknown> {
  return {
    uri,
    name: resource.name,
    ...(resource.title ? { title: resource.title } : {}),
    ...(resource.description ? { description: resource.description } : {}),
    mimeType: resource.mimeType,
    ...(_meta ? { _meta } : {}),
  };
}

function toolResult(value: unknown): Record<string, unknown> {
  if (isObject(value) && (value as Partial<ExplicitResult>)[RESULT] === true) {
    const explicit = value as unknown as ExplicitResult;
    return {
      content: [{ type: "text", text: explicit.text ?? textOf(explicit.body) }],
      ...(isObject(explicit.body) ? { structuredContent: explicit.body } : {}),
      isError: explicit.isError,
    };
  }
  if (typeof value === "string") return { content: [{ type: "text", text: value }], isError: false };
  return {
    content: [{ type: "text", text: textOf(value) }],
    // `structuredContent` is an object in every protocol version.
    ...(isObject(value) ? { structuredContent: value } : {}),
    isError: false,
  };
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function isSchema(value: unknown): value is AnySchema {
  return (
    isObject(value) &&
    typeof (value as { safeParse?: unknown }).safeParse === "function" &&
    typeof (value as { toJSONSchema?: unknown }).toJSONSchema === "function"
  );
}

function isBudget(value: unknown): value is { limit: number; window: number } {
  return (
    isObject(value) &&
    typeof value.limit === "number" &&
    value.limit > 0 &&
    Number.isFinite(value.limit) &&
    typeof value.window === "number" &&
    value.window > 0 &&
    Number.isFinite(value.window)
  );
}

class TooLarge extends Error {}

async function readBody(req: Request, max: number): Promise<string> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new TooLarge();
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new TooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** An RFC 9110 quoted-string: `"` and `\\` escaped, controls dropped. */
function quoted(value: string): string {
  return `"${value.replace(/[\x00-\x1f\x7f]/g, "").replace(/["\\]/g, "\\$&")}"`;
}

function json(body: unknown, status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

