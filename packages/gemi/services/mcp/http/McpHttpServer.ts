import { createHash, randomBytes } from "node:crypto";

import { canonicalize, purposeKey } from "../../../ai/signing";
import { MemoryNonceStore, type NonceStore } from "../../../ai/store/Nonces";
import type { FeatureKey } from "../../../client/rpc";
import { HttpRequest } from "../../../http/HttpRequest";
import { clientAddress } from "../../../http/RateLimitMiddleware";
import type { ProgressUpdate } from "../../../http/modelOriginated";
import { RequestContext } from "../../../http/requestContext";
import {
  McpCallRefusedError,
  McpToolError,
  checkTaskTimes,
  isMcpRefusal,
  type McpCaller,
  type McpClientInfo,
  type McpImageContent,
  type McpRegistry,
  type McpRemotePrincipal,
  type McpTaskAnswer,
  type McpTaskStarted,
  type McpTaskState,
  type McpToolDescriptor,
} from "../McpRegistry";
import { bearerToken, type McpCallerResolver, type McpResolveContext } from "./callers";
import { overBudget } from "./limits";
import {
  checkedMeta,
  checkedText,
  checkResourceFields,
  readResult,
  resourceJson,
  RESOURCE_NOT_FOUND,
  type McpResourceFields,
  type McpResourceMeta,
} from "./resources";
import {
  checkModernHeaders,
  checkNameHeader,
  classify,
  ErrorCode,
  errorResponse,
  isObject,
  JsonRpcError,
  LEGACY_VERSIONS,
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  serverInfo,
  SUPPORTED_VERSIONS,
  toolJson,
  type JsonRpcId,
  type McpServerInfo,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type LegacyVersion,
} from "./protocol";
import { sign, verify } from "./signedState";
import { servedSkills, SKILLS_EXTENSION, type McpSkills, type ServedSkill } from "./skills";
import {
  createTaskResult,
  readTaskId,
  TASK_METHODS,
  taskFields,
  taskIdFor,
  TASKS_EXTENSION,
  takesTasks,
  type TaskRef,
} from "./tasks";
import { featureOn } from "../../features/gate";

/**
 * One static resource of the remote server, served at its URI by
 * `resources/list` and `resources/read` (#1506), as an `McpEndpoint`'s
 * `resources` are: the HTML of an MCP Apps UI (`ui://...`, MIME
 * `text/html;profile=mcp-app`, `_meta.ui.csp`) that a route tool names in its
 * `_meta` (`ui.resourceUri`, `openai/outputTemplate`), say.
 *
 * Every caller the endpoint authenticates may list and read every resource:
 * a resource has no scope of its own, since the document is static UI and
 * the data comes from the tool call.
 */
export type McpRemoteResource = McpResourceFields & {
  /**
   * Listed in `resources/list` and answered with the contents of
   * `resources/read`. A function of the caller (the grant: its user, scopes,
   * client and `context`) and the request answers that request's `_meta`;
   * `undefined` leaves it out.
   */
  _meta?:
    | McpResourceMeta
    | ((
        principal: McpRemotePrincipal,
        req: HttpRequest<any, any>,
      ) => McpResourceMeta | undefined | Promise<McpResourceMeta | undefined>);
  /**
   * The resource's text, or a function of the caller and the request that
   * answers it (a document that depends on the grant's organization, say).
   * Anything it throws is logged and answered as an internal error.
   */
  read: string | ((principal: McpRemotePrincipal, req: HttpRequest<any, any>) => string | Promise<string>);
};

/**
 * `route.mcp.remote`: the MCP endpoint remote clients connect to (#762).
 */
export type McpRemoteHttpConfig = {
  /**
   * Off unless `true`. The endpoint is not mounted, and nothing below is
   * read, until an app turns it on.
   */
  enabled?: boolean;
  /**
   * Serves the endpoint only while this `app/features` flag is on (#885), so
   * turning it on or off is a switch in the `FeatureFlag` table rather than a
   * deploy. `enabled` still has to be `true`: it is what builds and checks the
   * endpoint at boot (`url`, `resolvers`, `SECRET`), whatever the flag says.
   *
   * Off: the endpoint and every resolver endpoint — the OAuth metadata,
   * registration, authorize, consent, token and revoke — answer as they do
   * with `enabled: false`, falling through to the app's routes (a 404).
   *
   * Asked only for the paths the endpoint can own: its path, the paths under
   * it, and `/.well-known/…`, so the rest of the app's traffic never
   * evaluates it. With `feature` set, a custom resolver's `handle()` is asked
   * only for those paths too. It is evaluated before any credential is read,
   * so there is no user: use it as an on/off switch — a `when` sees an
   * anonymous request.
   *
   * `server.version` does not change with it, nor with the features of
   * individual tools: see `server`.
   */
  feature?: FeatureKey;
  /**
   * The endpoint's canonical URL, like `"https://example.com/mcp"`: where it
   * is served (its path), which host it answers on, and the OAuth `resource`
   * tokens must be issued for. `https`, or `http` on localhost. Required when
   * `enabled`.
   */
  url?: string;
  /**
   * Other hosts (`host[:port]`) the endpoint answers on, besides `url`'s.
   * For a proxy in front that rewrites `Host` — a tunnel run as
   * `ngrok http 5192 --host-header=localhost:5192`, say — so the app sees
   * `localhost:5192` while clients address the public name. `url` stays the
   * public URL: it is what the OAuth metadata, the `resource` and every
   * endpoint URL advertise. Name only hosts that reach this app; any other
   * still falls through to the app's own routes (DNS rebinding).
   */
  hosts?: readonly string[];
  /**
   * Who may call: tried in order, and at least one is required — the boot is
   * refused without one, since an endpoint that resolves nobody would be
   * either useless or, worse, open. See `McpCallerResolver`,
   * `McpOAuthServer` and `McpApiKeyResolver`.
   */
  resolvers?: McpCallerResolver[];
  /**
   * Browser origins allowed to call the endpoint, besides its own. A request
   * with any other `Origin` is refused with 403 — what keeps a page the user
   * visits, or a DNS-rebound host, from talking to it. Requests without an
   * `Origin` (every non-browser client) are not affected.
   */
  allowedOrigins?: readonly string[];
  /**
   * Each remote credential's budget at the endpoint, per `window` seconds:
   * every JSON-RPC request counts once. Default 600 per 60 s. `false` turns
   * it off. Tool calls also spend their routes' own `rate-limit` budgets,
   * keyed on the credential.
   */
  rateLimit?: { limit: number; window: number } | false;
  /** The largest request body accepted, in bytes. Default: room for one file of `files.maxBytes` as base64, plus 1 MiB. */
  maxBodyBytes?: number;
  /**
   * What `initialize` and `server/discover` say about the server: the same
   * `McpServerInfo` an `McpEndpoint` takes (#1500). `title`, `description`,
   * `websiteUrl` and `icons` reach `serverInfo` only when set, so a client's
   * connector list can show the app's name and logo.
   *
   * `version` is sent as given. gemi does not fold feature state into it — not
   * the endpoint's `feature`, nor a tool's — because tools behind a `when` are
   * per user: two callers would be told different versions of one server,
   * and a client comparing them would read a flag as a deploy. A flip reaches
   * clients through `tools/list`, which is cached privately for 60 s. An app
   * that derives `version` from its tool names should hash every declared tool
   * (`registry.descriptors()`), not the ones a caller is shown.
   */
  server?: McpServerInfo;
  /**
   * Where single-use approvals are spent. The default remembers them in
   * this process, which is right for one instance; with several, use a shared
   * store (`RedisNonceStore`), or an approval answered to one instance could
   * be replayed to another within its ten minutes.
   */
  nonces?: NonceStore;
  /** How long a legacy client waits to answer an approval prompt, in ms. Default 10 minutes. */
  approvalTimeoutMs?: number;
  /**
   * Called once after every remote `tools/call` has been answered: one that
   * ran, one that failed, and one that was refused (a tool the credential
   * cannot see, an approval that was declined, replayed or could not be
   * asked, a route that answered 401 or 403). For an audit log.
   *
   * Awaited before the answer is sent, so a row written here is there when
   * the client sees the result. It never changes the answer: a hook that
   * throws is logged and the call is answered as it would have been.
   *
   * A modern client's first call to a `requiresApproval` tool, answered
   * `input_required`, is not reported: the retry that carries the user's
   * answer is the call, and it is reported once.
   *
   * `arguments` are the client's, as sent, file data included. Keep only what
   * you need (often the keys, or nothing for a tool whose input is private).
   */
  onCall?: (event: McpCallEvent) => void | Promise<void>;
  /**
   * Called once for every `tools/list` that is answered, in both protocol
   * eras, with the tools the answer lists (#1528). Some clients keep the list
   * they fetched when the user connected until the user refreshes it, so an
   * app that records what a credential last fetched can tell which
   * connections are out of date.
   *
   * Awaited before the answer is sent, like `onCall`, so a call that follows
   * the list at once sees the write. It never changes the answer: a hook that
   * throws is logged and the list is sent.
   */
  onList?: (event: McpListEvent) => void | Promise<void>;
  /**
   * Text to add to a call's answer (#1528), such as a hint that the
   * connection's tool list is out of date. Asked once for each `tools/call`
   * answered with a tool result: one that ran, one that failed (gemi's own
   * "Invalid arguments" included) and one that was refused with a result. A
   * non-empty string becomes one more text item at the end of `content`; the
   * rest of the answer stays as it is. `null`, `undefined` or `""` changes
   * nothing.
   *
   * Not asked for an `input_required` answer (the call is not over) or for a
   * JSON-RPC error, such as an unknown tool, which has no `content`.
   *
   * Runs before `onCall`, and the answer waits for it. One that throws, or
   * answers anything else, is logged and the answer is sent without a note.
   *
   * The model reads the note. The event's `client` and `arguments` are the
   * client's own, so do not copy them into it unchecked.
   */
  answerNote?: (
    event: Omit<McpCallEvent, "durationMs">,
  ) => string | null | undefined | Promise<string | null | undefined>;
  /**
   * Static resources, by URI (#1506), as an `McpEndpoint` declares them.
   * When there are any, the server declares the `resources` capability in
   * `initialize` and `server/discover`, and answers `resources/list`,
   * `resources/read` and `resources/templates/list` (always empty) under the
   * same authentication, rate limit and protocol headers as `tools/call`.
   * A resource read is not a tool call: `onCall` is not told of it. See
   * `McpRemoteResource`.
   */
  resources?: Record<string, McpRemoteResource>;
  /**
   * The skills this caller is offered (#1533), MCP's skills extension:
   * instructions a client loads when it needs them, so they are not held to
   * the length of `server.instructions`, which stay for every other client.
   *
   * ```ts
   * skills: ({ principal }) => [
   *   {
   *     name: "import-products",
   *     description: "How to import a seller's products. Use it before import_products.",
   *     files: { "SKILL.md": importing, "references/fields.md": fields },
   *   },
   * ],
   * ```
   *
   * Set, `server/discover` declares the extension, and `skills/list`,
   * `skills/get` and `resources/read` answer from it to a 2026-07-28 client;
   * an older one sees nothing of it. Asked on each of those requests, so it
   * can follow the caller's scopes and should be quick. See `McpSkill`. A
   * throw, or a skill no client could load, is logged and answered as an
   * internal error.
   */
  skills?: McpSkills;
};

/**
 * How a remote tool call ended, for `route.mcp.remote.onCall`.
 *
 * - `ok`: the tool ran and answered.
 * - `error`: the tool's answer is an error: invalid arguments, a
 *   `McpToolError`, a route that answered 4xx (other than 401 and 403) or
 *   5xx, a timeout, or an unexpected failure.
 * - `denied`: the caller was refused: `reason` says why.
 */
export type McpCallOutcome = "ok" | "error" | "denied";

/**
 * Why a call was `denied`:
 *
 * - `unknown-tool`: no tool by that name is available to this credential (out
 *   of its scopes, behind a feature that is off, or not there at all).
 * - `approval-declined`: the user said no.
 * - `approval-cancelled`: the user closed the question without answering, or
 *   the client ended the call while it was open (#1548).
 * - `approval-unconfirmed`: the user accepted without ticking the box of a
 *   tool with `approvalCheckbox` (#1548).
 * - `approval-timeout`: the user did not answer within `approvalTimeoutMs`
 *   (#1548). Only for a legacy client: a modern one that never brings an answer
 *   makes no second call to report.
 * - `approval-unavailable`: the client cannot ask for an approval, or answered
 *   the question with an error.
 * - `approval-invalid`: the approval sent back was not valid for this call
 *   (forged, expired, another call's or another credential's), or not an
 *   answer at all.
 * - `approval-replayed`: the approval was already used, or its single use
 *   could not be recorded.
 * - `approval-required`: it needs an approval it does not have. The registry
 *   refused to run it, or the tool's `approvalUnavailable` function answered
 *   it in the route's place (#1526).
 * - `forbidden`: the route answered 401 or 403.
 * - `refused`: the app refused the call (#1486): a param binder threw an
 *   `McpToolError`, or a native tool a `ToolRefusal`. `message` is what the
 *   model was told; `refusalReason` is the error's `reason` (a
 *   `ToolRefusal`'s `code`), when it has one.
 * - `insufficient-scope`: the grant lacks the tool's scope, or the one an
 *   `McpToolError` named, and the client was asked for it (#1540). Only for a
 *   tool that sets `askForScope`.
 */
export type McpCallDenial =
  | "unknown-tool"
  | "approval-declined"
  | "approval-cancelled"
  | "approval-unconfirmed"
  | "approval-timeout"
  | "approval-unavailable"
  | "approval-invalid"
  | "approval-replayed"
  | "approval-required"
  | "forbidden"
  | "refused"
  | "insufficient-scope";

/** What `route.mcp.remote.onCall` is told about one remote tool call. */
export type McpCallEvent = {
  /** The user the call ran (or would have run) as. */
  user: McpRemotePrincipal["user"];
  /** The resolver that vouched for the credential: `"oauth"`, `"api-key"`, or an app's own. */
  via: string;
  /** The credential's stable id: the OAuth grant (its family) or the API key's id. Never the secret. */
  credentialId: string;
  /** The OAuth client the token was issued to, or `null` (an API key). */
  clientId: string | null;
  /** The scopes the credential carries. */
  scopes: readonly string[];
  /**
   * The MCP client as it described itself (#1510): its `clientInfo` name and
   * version, and its declared capabilities. Absent when it sent none.
   * Client-supplied and unauthenticated: for logging, never for
   * authorization. See `McpClientInfo`.
   */
  client?: McpClientInfo;
  /** The tool's name, as the client called it. */
  tool: string;
  /** The arguments, as the client sent them. */
  arguments: unknown;
  outcome: McpCallOutcome;
  /** For `denied`, why. */
  reason?: McpCallDenial;
  /**
   * For a call the app `refused`: the `reason` its `McpToolError` carried (a
   * `ToolRefusal`'s `code`), when there was one (#1486). Never sent to the
   * client.
   */
  refusalReason?: string;
  /**
   * For `error` and `denied`: what the client was told. For a call an
   * `approvalUnavailable` function answered (#1526), that it did, not the answer.
   */
  message?: string;
  /** The HTTP status the tool's route answered, when it answered an error. */
  status?: number;
  /** For an unexpected failure: what was thrown. It was logged, and the client was told only that the tool failed. */
  error?: unknown;
  /** Whether the user approved this call (a `requiresApproval` tool). */
  approved: boolean;
  /**
   * Whether the user was asked (#1515). `false` with `approved: false` and
   * `outcome: "ok"` is a call that ran without a question: its
   * `approvalMessage` answered `null`, or the client cannot ask and the tool
   * says `approvalUnavailable: "run"`.
   */
  approvalAsked: boolean;
  /**
   * Set when the call is about a task (#1533): its start (`tools/call`), a
   * `tasks/get` that found it finished, or a `tasks/cancel`. `id` is the app's
   * own. The last two carry no `arguments`; `durationMs` is the request's, not
   * the work's. A finished task is `ok`, or `error` with the `message` the
   * client was told; one that was cancelled is `ok`.
   */
  task?: { id: string; method: "tools/call" | "tasks/get" | "tasks/cancel"; status: McpTaskState["status"] };
  /** How long the call took to answer, in ms: for a legacy client, including the wait for its user's approval. */
  durationMs: number;
  /** The MCP endpoint's request: its headers and `clientIp(req)`. */
  req: HttpRequest<any, any>;
};

/** What `route.mcp.remote.onList` is told about one answered `tools/list` (#1528). */
export type McpListEvent = Pick<
  McpCallEvent,
  "user" | "via" | "credentialId" | "clientId" | "scopes" | "client" | "req"
> & {
  /**
   * The tools the answer lists, in order: those the credential's scopes and
   * the features they sit behind let it see.
   */
  tools: readonly McpToolDescriptor[];
};

/** What `callTool` found out, for the `onCall` and `answerNote` events. */
type CallAudit = Partial<
  Pick<McpCallEvent, "outcome" | "reason" | "refusalReason" | "message" | "status" | "error" | "task">
> & {
  approved: boolean;
  /** The user was asked (#1515). */
  asked?: boolean;
  /** An `input_required` answer: not the end of the call. */
  pending?: boolean;
};

const REQUEST_STATE = "gemi.mcp.request-state.v1";
const SESSION = "gemi.mcp.session.v1";
const SESSION_TTL = 24 * 60 * 60 * 1000;
const APPROVAL_TTL = 10 * 60 * 1000;
const APPROVAL_KEY = "gemi_approval";
/** How much of a call's arguments an approval prompt shows. */
const APPROVAL_SHOWN = 2000;
/** How much of an app's own approval message is shown (#1509). */
const APPROVAL_MESSAGE_SHOWN = 4000;
/** How much of a client's name or version is kept (#1510). */
const CLIENT_FIELD_SHOWN = 200;
/** Capabilities over this many characters of JSON keep only their keys (#1510). */
const CLIENT_CAPABILITIES_KEPT = 4096;
const DEFAULT_RATE_LIMIT = { limit: 600, window: 60 };
const RESOURCE_METHODS = new Set(["resources/list", "resources/templates/list", "resources/read"]);
const FAILED_AUTH_BUDGET = { limit: 30, window: 60 };

/** What a legacy session carries: no authority, only what was negotiated. */
type SessionState = {
  /** The negotiated legacy protocol version. */
  v: LegacyVersion;
  /** Whether the client can be asked to approve a call (form elicitation). */
  e: boolean;
  /** The credential the session was opened under, hashed. */
  p: string;
  /** The client is ChatGPT's (#1499): it sends `openai/fileParams` files as OpenAI's file object. */
  o?: true;
  /** The client as `initialize` described it (#1510), when it did. */
  c?: McpClientInfo;
  exp: number;
};

type RequestState = {
  /** The credential, hashed. */
  p: string;
  /** The tool and a digest of its arguments: the call the approval is for. */
  t: string;
  a: string;
  /** Single-use. */
  n: string;
  /** What the app's question carried for the approved call (#1542). */
  s?: unknown;
  exp: number;
};

/** A request, as the handlers see it once the transport has decided who and which era. */
type Call = {
  principal: McpRemotePrincipal;
  caller: McpCaller;
  message: JsonRpcRequest & { id: JsonRpcId };
  params: Record<string, unknown>;
  era: { modern: true } | { modern: false; session: SessionState; sessionId: string };
  stream: Stream | null;
  signal: AbortSignal;
};

/**
 * The MCP endpoint: Streamable HTTP, for remote MCP clients (#762).
 *
 * One URL, POST only. It serves both eras of the protocol (see
 * `./protocol.ts`): a modern client is served statelessly, and a legacy one
 * through a session opened by `initialize`. Every request is authenticated —
 * there is no unauthenticated method — by the configured resolvers, and
 * every tool call is handed to `McpRegistry.execute` as a remote caller, so
 * the route's middleware is the only authorization, exactly as for the
 * user's own request.
 *
 * Mounted by `App.fetch` ahead of routing when `route.mcp.remote.enabled`.
 */
export class McpHttpServer {
  static token = "router.mcp.http";

  readonly endpoint: URL;
  private readonly resolvers: McpCallerResolver[];
  private readonly context: McpResolveContext;
  private readonly allowedOrigins: Set<string>;
  /** The hosts the endpoint answers on: `url`'s and `hosts`. */
  private readonly hosts: Set<string>;
  private readonly rateLimit: { limit: number; window: number } | false;
  private readonly maxBodyBytes: number;
  private readonly serverInfo: Record<string, unknown>;
  private readonly instructions?: string;
  private readonly nonces: NonceStore;
  private readonly approvalTimeoutMs: number;
  private readonly onCall?: McpRemoteHttpConfig["onCall"];
  private readonly onList?: McpRemoteHttpConfig["onList"];
  private readonly answerNote?: McpRemoteHttpConfig["answerNote"];
  /** `resources`, by URI (#1506); empty when none are declared. */
  private readonly resources: Record<string, McpRemoteResource>;
  /** `skills` (#1533), when the app offers any. */
  private readonly skills?: McpSkills;
  /** `feature`: the flag the endpoint is served behind, if any (#885). */
  private readonly feature?: string;
  private readonly featureOn: (key: string) => boolean | Promise<boolean>;
  /**
   * The host a trusted proxy says the client addressed (`route.domains`'
   * `trustProxy`, #1484), or `null` when no proxy vouches for the request.
   */
  private readonly trustedHost?: (req: Request) => string | null;
  /** Legacy elicitations waiting for the client's answer, by the request id they were sent under. */
  private readonly pending = new Map<
    string,
    { session: string; resolve: (message: JsonRpcResponse) => void }
  >();
  /** Legacy calls in flight, so `notifications/cancelled` can stop one. */
  private readonly inflight = new Map<string, AbortController>();

  constructor(
    private readonly registry: McpRegistry,
    config: McpRemoteHttpConfig,
    options: {
      featureOn?: (key: string) => boolean | Promise<boolean>;
      /**
       * The host the app's trusted proxy says the client addressed, or `null`
       * when no proxy vouches for `req` — `DomainResolver.trustedHost`, passed
       * in when `route.domains` is configured (#1484). Without it, or when it
       * answers `null`, the request's own `Host` is matched.
       */
      trustedHost?: (req: Request) => string | null;
    } = {},
  ) {
    if (typeof config.url !== "string") {
      throw new Error(
        'route.mcp.remote.url is required: the endpoint\'s canonical URL, like "https://example.com/mcp".',
      );
    }
    this.endpoint = canonicalEndpoint(config.url);
    const resolvers = config.resolvers ?? [];
    if (!Array.isArray(resolvers) || resolvers.length === 0) {
      throw new Error(
        "route.mcp.remote is enabled without a caller resolver. Configure route.mcp.remote.resolvers — an McpOAuthServer, an McpApiKeyResolver, or your own — or leave the endpoint off. Without one every request would be refused, or answered as nobody.",
      );
    }
    for (const resolver of resolvers) {
      if (typeof resolver?.resolve !== "function" || typeof resolver.name !== "string" || resolver.name === "") {
        throw new Error("route.mcp.remote.resolvers: each resolver needs a name and a resolve().");
      }
    }
    this.resolvers = resolvers;
    // Fails the boot rather than the first tool call when SECRET is missing:
    // sessions and approvals are signed with it.
    purposeKey(REQUEST_STATE);
    this.context = { resource: this.resource, registry };
    this.allowedOrigins = new Set(
      (config.allowedOrigins ?? []).map((origin) => {
        const url = new URL(origin);
        if (url.origin !== origin) {
          throw new Error(`route.mcp.remote.allowedOrigins: "${origin}" is not an origin (scheme://host[:port]).`);
        }
        return origin;
      }),
    );
    this.allowedOrigins.add(this.endpoint.origin);
    this.hosts = new Set([this.endpoint.host]);
    for (const host of config.hosts ?? []) {
      let parsed: URL | null = null;
      try {
        parsed = typeof host === "string" && host !== "" && !/[/?#@\\\s]/.test(host) ? new URL(`http://${host}`) : null;
      } catch {}
      if (!parsed) throw new Error(`route.mcp.remote.hosts: "${String(host)}" is not a host (host[:port]).`);
      this.hosts.add(parsed.host);
    }
    this.rateLimit = config.rateLimit === false ? false : (config.rateLimit ?? DEFAULT_RATE_LIMIT);
    this.maxBodyBytes =
      config.maxBodyBytes ?? Math.ceil(registry.maxFileBytes * 1.4) + 1024 * 1024;
    // title, description, websiteUrl and icons as McpEndpoint sends them
    // (#1500); unset, serverInfo is { name, version } as before.
    this.serverInfo = serverInfo(config.server ?? {});
    this.instructions = config.server?.instructions;
    this.nonces = config.nonces ?? new MemoryNonceStore();
    this.approvalTimeoutMs = config.approvalTimeoutMs ?? APPROVAL_TTL;
    for (const hook of ["onCall", "onList", "answerNote", "skills"] as const) {
      if (config[hook] !== undefined && typeof config[hook] !== "function") {
        throw new Error(`route.mcp.remote.${hook} must be a function.`);
      }
    }
    this.onCall = config.onCall;
    this.onList = config.onList;
    this.answerNote = config.answerNote;
    this.resources = checkedResources(config.resources);
    this.skills = config.skills;
    if (config.feature !== undefined) {
      if (typeof config.feature !== "string" || config.feature === "") {
        throw new Error("route.mcp.remote.feature must be a feature key from app/features.");
      }
      this.feature = config.feature;
    }
    this.featureOn = options.featureOn ?? featureOn;
    this.trustedHost = options.trustedHost;
    for (const resolver of resolvers) resolver.boot?.(this.context);
  }

  /** The endpoint's URL as a resource identifier: no trailing slash, no query. */
  get resource(): string {
    return this.endpoint.href.replace(/\/$/, "");
  }

  /**
   * Answers a request that is the endpoint's, or one of its resolvers' (OAuth
   * metadata and endpoints), and `null` for anything else.
   *
   * Only on the configured hosts. The name a client used is compared, not
   * trusted: a DNS-rebinding page reaches this server under its own host name,
   * and is answered by the app's ordinary routes, never by this.
   *
   * Behind a proxy `route.domains.trustProxy` trusts, the name compared is the
   * one that proxy forwards (only with its secret, when it has one), as for
   * domain routing; otherwise the request's own `Host` (#1484). A forwarded
   * host header no trusted proxy vouches for is ignored.
   */
  async handle(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    const host = this.trustedHost?.(req) ?? url.host;
    if (!this.hosts.has(host)) return null;
    if (this.feature !== undefined) {
      // Only for a path the endpoint or its resolvers can own, so the app's
      // own pages never pay for the evaluation (#885).
      if (!this.ownsPath(url.pathname)) return null;
      if ((await this.featureOn(this.feature)) !== true) return null;
    }
    for (const resolver of this.resolvers) {
      const answered = await resolver.handle?.(req, this.context);
      if (answered) return answered;
    }
    if (url.pathname !== this.endpoint.pathname) return null;

    const origin = req.headers.get("origin");
    if (origin !== null && !this.allowedOrigins.has(origin)) {
      return jsonResponse(
        errorResponse(null, new JsonRpcError(ErrorCode.InvalidRequest, "Origin not allowed.")),
        403,
      );
    }
    const cors = origin ? corsHeaders(origin) : {};

    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "Access-Control-Allow-Methods": "POST",
          "Access-Control-Allow-Headers":
            "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name, Last-Event-ID",
          "Access-Control-Max-Age": "600",
        },
      });
    }
    if (req.method !== "POST") {
      // No standalone stream (GET) and no session to end (DELETE): sessions
      // are signed, not stored, so there is nothing to delete.
      return withHeaders(new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS" } }), cors);
    }
    return withHeaders(await this.post(req), cors);
  }

  /** The endpoint's path, a path under it, or `/.well-known/…`. */
  private ownsPath(pathname: string): boolean {
    const base = this.endpoint.pathname.replace(/\/$/, "");
    return (
      pathname === this.endpoint.pathname ||
      pathname === base ||
      pathname.startsWith(`${base}/`) ||
      pathname.startsWith("/.well-known/")
    );
  }

  // --- the request ---------------------------------------------------------

  private async post(req: Request): Promise<Response> {
    // Authenticated before the body is read: nobody gets a large body parsed
    // without a credential.
    let principal: McpRemotePrincipal | null = null;
    for (const resolver of this.resolvers) {
      const resolution = await resolver.resolve(req, this.context);
      if (resolution === null) continue;
      if (resolution.ok === false) {
        return (await this.failedAttempt(req)) ?? this.unauthorized(resolution.description);
      }
      principal = { ...resolution.principal, via: resolver.name };
      break;
    }
    if (!principal) {
      // No credential at all is how every client starts (it is told where to
      // get one); a credential nobody accepts is a guess, and is counted.
      const presented = bearerToken(req) !== null;
      return (presented ? await this.failedAttempt(req) : null) ?? this.unauthorized();
    }

    const limited = await this.spend(principal);
    if (limited) return limited;

    const type = req.headers.get("content-type") ?? "";
    if (!/^application\/json\s*(;|$)/i.test(type)) {
      return new Response("Content-Type must be application/json.", { status: 415 });
    }

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req, this.maxBodyBytes));
    } catch (error) {
      if (error instanceof TooLarge) {
        return jsonResponse(
          errorResponse(null, new JsonRpcError(ErrorCode.InvalidRequest, `The request is larger than ${this.maxBodyBytes} bytes.`)),
          413,
        );
      }
      return jsonResponse(errorResponse(null, new JsonRpcError(ErrorCode.ParseError, "Parse error.")), 400);
    }

    const httpRequest = new HttpRequest(req, {}, "api", this.endpoint.pathname);
    return await RequestContext.run(
      httpRequest,
      async () => {
        try {
          return await this.dispatch(req, httpRequest, principal!, body);
        } catch (error) {
          if (error instanceof JsonRpcError) {
            const id = isObject(body) && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null;
            return jsonResponse(errorResponse(id, error), error.status, error.headers);
          }
          console.error("[gemi/mcp] The MCP endpoint failed:", error);
          return jsonResponse(errorResponse(null, new JsonRpcError(ErrorCode.InternalError, "Internal error.")), 500);
        }
      },
      // The principal's user is this request's signed-in user, so a binder
      // reading `req.ctx().user` reads the same user a local run's would.
      { user: principal.user },
    );
  }

  private async dispatch(
    req: Request,
    httpRequest: HttpRequest,
    principal: McpRemotePrincipal,
    body: unknown,
  ): Promise<Response> {
    const incoming = classify(body);
    const caller: McpCaller & { kind: "remote" } = { kind: "remote", req: httpRequest, principal };

    // A client's answer to an approval this server asked a legacy client for.
    if (incoming.kind === "response") {
      const session = this.session(req, principal);
      const waiting = this.pending.get(String(incoming.message.id));
      if (waiting && waiting.session === session.id) {
        this.pending.delete(String(incoming.message.id));
        waiting.resolve(incoming.message);
      }
      return new Response(null, { status: 202 });
    }

    const { message } = incoming;
    const params = (message.params ?? {}) as Record<string, unknown>;
    const meta = isObject(params._meta) ? params._meta : {};

    if (typeof meta[META_PROTOCOL_VERSION] === "string") {
      checkModernHeaders(req, message, meta[META_PROTOCOL_VERSION] as string);
      const clientInfo = meta[META_CLIENT_INFO];
      if (isOpenAiClient(isObject(clientInfo) ? clientInfo.name : undefined, req)) caller.fileParams = "openai";
      const client = clientOf(clientInfo, meta[META_CLIENT_CAPABILITIES]);
      if (client) caller.client = client;
      if (incoming.kind === "notification") return new Response(null, { status: 202 });
      return await this.respond(message as Call["message"], async (stream, signal) =>
        this.modern({
          principal,
          caller,
          message: message as Call["message"],
          params,
          era: { modern: true },
          stream,
          signal,
        }),
      wantsStream(params), req.signal, undefined, mayAskForScope(this.registry, message));
    }

    if (message.method === "initialize") {
      if (incoming.kind !== "request") {
        throw new JsonRpcError(ErrorCode.InvalidRequest, "initialize is a request.", undefined, 400);
      }
      return this.initialize(incoming.message, params, principal, req);
    }

    // A legacy request: it belongs to a session `initialize` opened.
    const session = this.session(req, principal);
    if (session.state.o) caller.fileParams = "openai";
    if (session.state.c) caller.client = session.state.c;
    const versionHeader = req.headers.get("mcp-protocol-version");
    if (versionHeader !== null && versionHeader !== session.state.v) {
      throw new JsonRpcError(
        ErrorCode.InvalidRequest,
        `MCP-Protocol-Version ${versionHeader} is not the session's ${session.state.v}.`,
        undefined,
        400,
      );
    }
    if (incoming.kind === "notification") {
      if (message.method === "notifications/cancelled") {
        const requestId = params.requestId;
        this.inflight.get(`${session.id}:${String(requestId)}`)?.abort();
      }
      return new Response(null, { status: 202 });
    }
    const inflightKey = `${session.id}:${String(message.id)}`;
    const controller = new AbortController();
    this.inflight.set(inflightKey, controller);
    const signal = AbortSignal.any([controller.signal, req.signal]);
    try {
      return await this.respond(
        message as Call["message"],
        async (stream, signal) =>
          this.legacy({
            principal,
            caller,
            message: message as Call["message"],
            params,
            era: { modern: false, session: session.state, sessionId: session.id },
            stream,
            signal,
          }),
        wantsStream(params) || needsApproval(this.registry, message, session.state),
        signal,
        () => this.inflight.delete(inflightKey),
        mayAskForScope(this.registry, message),
      );
    } catch (error) {
      this.inflight.delete(inflightKey);
      throw error;
    }
  }

  // --- the two eras -----------------------------------------------------------

  private async modern(call: Call): Promise<unknown> {
    if (this.skills) {
      const answer = await this.serveSkill(call, this.skills);
      if (answer) return this.complete(answer);
    }
    if (TASK_METHODS.has(call.message.method) && this.registry.hasTasks) return await this.followTask(call);
    if (this.servesResource(call)) return this.complete(await this.serveResource(call, true));
    switch (call.message.method) {
      case "server/discover":
        return this.complete({
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: {
            tools: {},
            // The skills extension reads its files as resources.
            ...(this.hasResources() || this.skills ? { resources: {} } : {}),
            ...this.extensions(),
          },
          ...(this.instructions ? { instructions: this.instructions } : {}),
          ttlMs: 60_000,
          cacheScope: "private",
        });
      case "tools/list":
        return this.complete({
          tools: await this.listTools(call, true),
          // The list is the credential's: its scopes decide it, and the
          // features its tools sit behind, evaluated as its user (#885).
          ttlMs: 60_000,
          cacheScope: "private",
        });
      case "tools/call":
        return await this.callTool(call);
      default:
        throw new JsonRpcError(ErrorCode.MethodNotFound, `Method not found: ${call.message.method}`, undefined, 404);
    }
  }

  private async legacy(call: Call): Promise<unknown> {
    if (this.servesResource(call)) return await this.serveResource(call, false);
    switch (call.message.method) {
      case "ping":
        return {};
      case "tools/list":
        return { tools: await this.listTools(call, false) };
      case "tools/call":
        return await this.callTool(call);
      default:
        throw new JsonRpcError(ErrorCode.MethodNotFound, `Method not found: ${call.message.method}`);
    }
  }

  private complete(result: Record<string, unknown>) {
    return {
      resultType: "complete",
      ...result,
      _meta: { ...(isObject(result._meta) ? result._meta : {}), [META_SERVER_INFO]: this.serverInfo },
    };
  }

  /** The extensions `server/discover` declares (#1533): none, unless the app set them up. */
  private extensions() {
    const extensions = {
      ...(this.registry.hasTasks ? { [TASKS_EXTENSION]: {} } : {}),
      ...(this.skills ? { [SKILLS_EXTENSION]: {} } : {}),
    };
    return Object.keys(extensions).length > 0 ? { extensions } : {};
  }

  private initialize(
    message: JsonRpcRequest & { id: JsonRpcId },
    params: Record<string, unknown>,
    principal: McpRemotePrincipal,
    req: Request,
  ) {
    const requested = params.protocolVersion;
    const version = (LEGACY_VERSIONS as readonly string[]).includes(requested as string)
      ? (requested as LegacyVersion)
      : LEGACY_VERSIONS[0];
    const capabilities = isObject(params.capabilities) ? params.capabilities : {};
    const client = clientOf(params.clientInfo, params.capabilities);
    const state: SessionState = {
      v: version,
      e: supportsFormElicitation(capabilities.elicitation),
      p: principalKey(principal),
      ...(isOpenAiClient(isObject(params.clientInfo) ? params.clientInfo.name : undefined, req) ? { o: true as const } : {}),
      ...(client ? { c: client } : {}),
      exp: Date.now() + SESSION_TTL,
    };
    const sessionId = sign(SESSION, "gms1", state);
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false }, ...(this.hasResources() ? { resources: {} } : {}) },
          serverInfo: this.serverInfo,
          ...(this.instructions ? { instructions: this.instructions } : {}),
        },
      },
      200,
      { "Mcp-Session-Id": sessionId },
    );
  }

  /**
   * The legacy session a request names, verified and bound to the credential
   * it was opened under. A session id is not a credential — every request is
   * authenticated on its own — but one opened under somebody else's token is
   * refused all the same (404, which tells the client to start over), so a
   * session id handed to a victim cannot carry the attacker's negotiation
   * into the victim's calls.
   */
  private session(req: Request, principal: McpRemotePrincipal): { id: string; state: SessionState } {
    const id = req.headers.get("mcp-session-id");
    if (!id) {
      throw new JsonRpcError(
        ErrorCode.InvalidRequest,
        "Missing Mcp-Session-Id. Send initialize first, or a request carrying io.modelcontextprotocol/protocolVersion in _meta.",
        undefined,
        400,
      );
    }
    const state = verify<SessionState>(SESSION, "gms1", id);
    if (!state || state.p !== principalKey(principal)) {
      throw new JsonRpcError(ErrorCode.InvalidRequest, "Session not found.", undefined, 404);
    }
    return { id, state };
  }

  // --- resources -------------------------------------------------------------

  private hasResources() {
    return Object.keys(this.resources).length > 0;
  }

  /** A resource method, on a server that declares resources; any other server has no such method. */
  private servesResource(call: Call) {
    return (
      RESOURCE_METHODS.has(call.message.method) &&
      (this.hasResources() || (call.era.modern && this.skills !== undefined))
    );
  }

  /**
   * `resources/list`, `resources/templates/list` and `resources/read` (#1506).
   * Only static resources are served, so the template list is always empty.
   */
  private async serveResource(call: Call, modern: boolean): Promise<Record<string, unknown>> {
    const { principal, caller } = call;
    // Private: a `_meta` or `read` function can depend on the caller.
    const cached = modern ? { ttlMs: 60_000, cacheScope: "private" } : {};
    switch (call.message.method) {
      case "resources/list": {
        const resources: Record<string, unknown>[] = [];
        for (const [uri, resource] of Object.entries(this.resources)) {
          const _meta = await this.guard(uri, () => remoteMeta(resource, principal, caller.req));
          resources.push(resourceJson(uri, resource, _meta));
        }
        return { resources, ...cached };
      }
      case "resources/templates/list":
        return { resourceTemplates: [], ...cached };
      default: {
        const uri = call.params.uri;
        const resource =
          typeof uri === "string" && Object.hasOwn(this.resources, uri) ? this.resources[uri] : undefined;
        if (!resource) {
          throw new JsonRpcError(
            RESOURCE_NOT_FOUND,
            "Resource not found",
            typeof uri === "string" ? { uri: uri.slice(0, 2048) } : undefined,
          );
        }
        const text = await this.guard(uri as string, async () =>
          checkedText(typeof resource.read === "string" ? resource.read : await resource.read(principal, caller.req)),
        );
        const _meta = await this.guard(uri as string, () => remoteMeta(resource, principal, caller.req));
        return readResult(uri as string, resource, text, _meta, modern);
      }
    }
  }

  /**
   * Runs a resource's own code (`read`, a `_meta` function): what it throws
   * is logged and answered as an internal error.
   */
  private async guard<T>(uri: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      console.error(`[gemi/mcp] route.mcp.remote: resource "${uri}" failed:`, error);
      throw new JsonRpcError(ErrorCode.InternalError, "Internal error.", undefined, 500);
    }
  }

  // --- skills (#1533) ----------------------------------------------------------

  /**
   * `skills/list`, `skills/get`, and `resources/read` of a skill's file;
   * `null` for anything else. All three are made from `skills(caller)` anew:
   * what one caller is offered is no other's.
   */
  private async serveSkill(call: Call, skills: McpSkills): Promise<Record<string, unknown> | null> {
    const { method } = call.message;
    const { uri } = call.params;
    const reads =
      method === "resources/read" &&
      typeof uri === "string" &&
      uri.startsWith("skill://") &&
      !Object.hasOwn(this.resources, uri);
    if (method !== "skills/list" && method !== "skills/get" && !reads) return null;
    let served: ServedSkill[];
    try {
      served = servedSkills(await skills(call.caller));
    } catch (error) {
      console.error("[gemi/mcp] route.mcp.remote.skills failed:", error);
      throw new JsonRpcError(ErrorCode.InternalError, "Internal error.", undefined, 500);
    }
    const cached = { ttlMs: 60_000, cacheScope: "private" };
    if (method === "skills/list") return { skills: served.map(({ entry }) => entry), ...cached };
    if (method === "skills/get") {
      const skill = served.find((skill) => skill.uri === uri);
      if (!skill) throw new JsonRpcError(ErrorCode.InvalidParams, "Skill not found");
      return { skill: skill.entry, ...cached };
    }
    for (const { files } of served) {
      const file = files.get(uri as string);
      if (file) return { contents: [{ uri, ...file }], ...cached };
    }
    throw new JsonRpcError(ErrorCode.InvalidParams, "Resource not found", { uri: (uri as string).slice(0, 2048) });
  }

  // --- tasks (#1533) -----------------------------------------------------------

  /**
   * `tasks/get`, `tasks/update` and `tasks/cancel`, on a server with a tool
   * that starts tasks. The id names the tool and is only good for the
   * credential it was made for; the tool must still be one it can call. Any
   * other id is one there is no task for, and never says why.
   */
  private async followTask(call: Call): Promise<Record<string, unknown>> {
    const { method } = call.message;
    const id = call.params.taskId;
    checkNameHeader(call.caller.req.rawRequest, id);
    if (!takesTasks(capabilitiesOf(call))) {
      throw new JsonRpcError(
        ErrorCode.MissingRequiredClientCapability,
        `${method} needs a client that declares ${TASKS_EXTENSION}.`,
        { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } },
        400,
      );
    }
    const unknown = () => new JsonRpcError(ErrorCode.InvalidParams, "Task not found");
    const ref = readTaskId(principalKey(call.principal), id);
    const task = ref ? this.registry.taskOf(ref.tool) : undefined;
    const tool = task && (await this.registry.available(call.caller, { names: [ref!.tool] }))[0];
    if (!ref || !task || !tool) throw unknown();

    if (method === "tasks/update") {
      const answers = answersOf(call.params.inputResponses);
      if (task.update && Object.keys(answers).length > 0) {
        await this.taskCode(ref, method, () => task.update!(ref.taskId, answers, call.caller));
      }
      return this.complete({});
    }

    const started = performance.now();
    const read = method === "tasks/get" ? task.get : task.cancel;
    if (!read) return this.complete({});
    const audit: CallAudit = { approved: false };
    const answer = await this.taskCode(ref, method, async () => {
      const state: McpTaskState | null = await read.call(task, ref.taskId, call.caller);
      if (state === null || state === undefined) return null;
      if (typeof state !== "object") throw new Error("It must answer a task's state, or null.");
      // A cancel is only acknowledged: `tasks/get` says where the task is.
      return { state, json: read === task.get ? await this.taskJson(call, id as string, ref, tool, state, audit) : {} };
    });
    if (!answer) throw unknown();
    const { status } = answer.state;
    if (method === "tasks/cancel" || !["working", "input_required"].includes(status)) {
      audit.task = { id: ref.taskId, method: method as "tasks/get" | "tasks/cancel", status };
      await this.report(call, tool.name, undefined, audit, started);
    }
    return this.complete(answer.json);
  }

  /** Runs a task's hook: what it throws is logged and answered as an internal error, which a client may ask again after. */
  private async taskCode<T>(ref: TaskRef, method: string, run: () => T | Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof JsonRpcError) throw error;
      console.error(`[gemi/mcp] ${method} of "${ref.tool}" failed:`, error);
      throw new JsonRpcError(ErrorCode.InternalError, "Internal error.", undefined, 500);
    }
  }

  /** A task as `tasks/get` answers it. */
  private async taskJson(
    call: Call,
    id: string,
    ref: TaskRef,
    tool: McpToolDescriptor,
    state: McpTaskState,
    audit: CallAudit,
  ): Promise<Record<string, unknown>> {
    checkTaskTimes(state);
    const fields = taskFields(id, state.status, ref, state);
    const fail = (message: string) => {
      audit.outcome = "error";
      audit.message = message;
    };
    switch (state.status) {
      case "working":
      case "cancelled":
        return fields;
      case "input_required": {
        const { inputRequests } = state;
        if (!isObject(inputRequests) || Object.keys(inputRequests).length === 0) {
          throw new Error("An input_required task needs inputRequests.");
        }
        if (!this.registry.taskOf(tool.name)?.update) {
          throw new Error("A task that asks for input needs an update() for the answers.");
        }
        if (!supportsFormElicitation(capabilitiesOf(call).elicitation)) {
          throw new JsonRpcError(
            ErrorCode.MissingRequiredClientCapability,
            `The task of "${tool.name}" waits for the user, and this client cannot ask them (elicitation).`,
            { requiredCapabilities: { elicitation: { form: {} } } },
            400,
          );
        }
        const asked = Object.entries(inputRequests).map(([key, { message, requestedSchema }]) => {
          if (typeof message !== "string" || message === "" || !isObject(requestedSchema)) {
            throw new Error(`The question "${key}" needs a message and a requestedSchema.`);
          }
          return [key, { method: "elicitation/create", params: { mode: "form", message, requestedSchema } }];
        });
        return { ...fields, inputRequests: Object.fromEntries(asked) };
      }
      case "failed": {
        const message = state.message || `"${tool.name}" failed on the server.`;
        fail(message);
        return { ...fields, error: { code: ErrorCode.InternalError, message } };
      }
      case "completed": {
        let result: Record<string, unknown>;
        try {
          if ("error" in state) throw new McpToolError(state.error);
          const value = this.registry.taskResult(tool.name, state.result);
          result = this.toolAnswer(call, tool, value, { _meta: state._meta });
        } catch (error) {
          if (!(error instanceof McpToolError)) throw error;
          fail(error.message);
          result = { content: [{ type: "text", text: error.message }], isError: true };
        }
        audit.outcome ??= "ok";
        // Noted as the call's own answer would have been (#1528).
        audit.task = { id: ref.taskId, method: "tasks/get", status: "completed" };
        return { ...fields, result: await this.noted(call, tool.name, undefined, audit, result) };
      }
      default:
        throw new Error(`"${String((state as { status: unknown }).status)}" is not a task's status.`);
    }
  }

  // --- tools/list ------------------------------------------------------------

  /** The caller's tools as the client is sent them, once `onList` has been told of them (#1528). */
  private async listTools(call: Call, modern: boolean) {
    const asks = this.canAskForScope(call.principal);
    const tools = asks ? await this.registry.offered(call.caller) : await this.registry.available(call.caller);
    // Written before the hook runs, so what it does to its array stays out of the answer.
    const listed = tools.map((tool) =>
      toolJson(tool, modern, asks && tool.askForScope ? this.registry.scopesFor(tool.name) : undefined),
    );
    if (this.onList) {
      try {
        await this.onList({ ...this.eventCaller(call), tools, req: call.caller.req });
      } catch (error) {
        console.error("[gemi/mcp] route.mcp.remote.onList failed:", error);
      }
    }
    return listed;
  }

  // --- tools/call ------------------------------------------------------------

  private async callTool(call: Call): Promise<unknown> {
    const name = call.params.name;
    if (typeof name !== "string") {
      throw new JsonRpcError(ErrorCode.InvalidParams, "tools/call needs a tool name.");
    }
    const args = call.params.arguments ?? {};
    if (!this.onCall && !this.answerNote) return await this.runTool(call, name, args, { approved: false });

    const started = performance.now();
    const audit: CallAudit = { approved: false };
    try {
      const result = await this.runTool(call, name, args, audit);
      if (audit.pending) return result;
      // A started task has no content yet: its result is noted, by `tasks/get`.
      const answer = audit.task ? result : await this.noted(call, name, args, audit, result);
      await this.report(call, name, args, audit, started);
      return answer;
    } catch (error) {
      if (!audit.outcome) {
        audit.outcome = "error";
        audit.message = error instanceof JsonRpcError ? error.message : "Internal error.";
        if (!(error instanceof JsonRpcError)) audit.error = error;
      }
      await this.report(call, name, args, audit, started);
      throw error;
    }
  }

  /** The result with `answerNote`'s text after its own, when there is one (#1528). Its failure is logged, never answered. */
  private async noted(
    call: Call,
    tool: string,
    args: unknown,
    audit: CallAudit,
    result: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.answerNote) return result;
    try {
      const note: unknown = await this.answerNote(this.callEvent(call, tool, args, audit));
      if (note === null || note === undefined || note === "") return result;
      if (typeof note !== "string") throw new Error("It must answer a string, null or undefined.");
      return { ...result, content: [...(result.content as unknown[]), { type: "text", text: note }] };
    } catch (error) {
      console.error(`[gemi/mcp] route.mcp.remote.answerNote failed for "${tool}":`, error);
      return result;
    }
  }

  /** Tells `onCall` how a call ended. Its failure is logged, never answered. */
  private async report(call: Call, tool: string, args: unknown, audit: CallAudit, started: number) {
    if (!this.onCall) return;
    try {
      await this.onCall({
        ...this.callEvent(call, tool, args, audit),
        durationMs: Math.round((performance.now() - started) * 1000) / 1000,
      });
    } catch (error) {
      console.error(`[gemi/mcp] route.mcp.remote.onCall failed for "${tool}":`, error);
    }
  }

  /** Who called, as every hook is told. */
  private eventCaller({ principal, caller }: Call) {
    return {
      user: principal.user,
      via: principal.via,
      credentialId: principal.id,
      clientId: principal.clientId ?? null,
      scopes: principal.scopes,
      ...(caller.kind === "remote" && caller.client ? { client: caller.client } : {}),
    };
  }

  private callEvent(
    call: Call,
    tool: string,
    args: unknown,
    audit: CallAudit,
  ): Omit<McpCallEvent, "durationMs"> {
    return {
      ...this.eventCaller(call),
      tool,
      arguments: args,
      outcome: audit.outcome ?? "ok",
      ...(audit.reason !== undefined ? { reason: audit.reason } : {}),
      ...(audit.refusalReason !== undefined ? { refusalReason: audit.refusalReason } : {}),
      ...(audit.message !== undefined ? { message: audit.message } : {}),
      ...(audit.status !== undefined ? { status: audit.status } : {}),
      ...(audit.error !== undefined ? { error: audit.error } : {}),
      approved: audit.approved,
      approvalAsked: audit.asked === true,
      ...(audit.task ? { task: audit.task } : {}),
      req: call.caller.req,
    };
  }

  private async runTool(call: Call, name: string, args: unknown, audit: CallAudit): Promise<Record<string, unknown>> {
    const { caller, principal } = call;
    const deny = (reason: McpCallDenial, message: string) => {
      audit.outcome = "denied";
      audit.reason = reason;
      audit.message = message;
    };
    const fail = (message: string, status?: number, error?: unknown) => {
      audit.outcome = "error";
      audit.message = message;
      if (status !== undefined) audit.status = status;
      if (error !== undefined) audit.error = error;
    };
    const tool = (await this.registry.available(caller, { names: [name] }))[0];
    const asksForScope = this.canAskForScope(principal);
    if (!tool && asksForScope && (await this.registry.offered(caller, { names: [name] }))[0]) {
      const scope = this.registry.scopesFor(name)[0];
      const { description } = this.registry.scopes().find((declared) => declared.name === scope)!;
      const text = `"${name}" needs a permission this connection does not have: ${description}. Ask the user to allow it. It did not run.`;
      deny("insufficient-scope", text);
      throw this.scopeNeeded(call, scope, text);
    }
    if (!tool) {
      // A tool this credential cannot see, or one behind a feature that is
      // off (#885), is answered as one that does not exist, as the registry
      // would.
      deny("unknown-tool", `Unknown tool: ${name}`);
      throw new JsonRpcError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }

    let released = false;
    let approvalState: unknown;
    if (tool.requiresApproval) {
      // Checked before the user is asked: approving a call that cannot run
      // wastes their attention, and the model can fix its arguments first.
      const parsed = tool.inputSchema.safeParse(args);
      if (parsed.ok === false) {
        const text = `Invalid arguments for "${name}": ${parsed.errors.join(", ")}`;
        fail(text);
        return this.toolResult(call, { content: [{ type: "text", text }], isError: true });
      }
      // A native tool that decides per call (#944) is asked first, unless this
      // is a modern client's retry carrying the user's answer: they were
      // asked, and the answer stands. `false` runs it without a question;
      // `execute` asks the tool again, since nothing here approved it.
      const answering =
        call.era.modern && isObject(call.params.inputResponses) && call.params.requestState !== undefined;
      if (answering || (await this.registry.approvalRequired(caller, name, args, { signal: call.signal }))) {
        const decision = await this.approval(call, tool, args, deny, audit);
        if (decision.kind === "answer") return decision.result;
        // Skipped (#1515): nothing to ask, or the client cannot and the tool
        // runs anyway. It runs, but it was not approved, and `onCall` says so.
        if (decision.kind === "skipped") released = true;
        else {
          audit.approved = true;
          approvalState = decision.state;
        }
      }
    }

    const progress = progressSink(call);
    const images: McpImageContent[] = [];
    let started: McpTaskStarted | undefined;
    let value: unknown;
    try {
      value = await this.registry.execute(caller, name, args, undefined, {
        approved: audit.approved || released,
        ...(approvalState !== undefined ? { approvalState } : {}),
        signal: call.signal,
        images: (image) => images.push(image),
        ...(progress ? { progress } : {}),
        // Only a client that can follow a task is ever answered with one (#1533).
        ...(call.era.modern && takesTasks(capabilitiesOf(call))
          ? {
              task: (task: McpTaskStarted) => {
                started = task;
              },
            }
          : {}),
      });
    } catch (error) {
      if (error instanceof McpToolError) {
        if (
          error.scope !== undefined &&
          asksForScope &&
          tool.askForScope &&
          !principal.scopes.includes(error.scope) &&
          this.registry.scopes().some(({ name }) => name === error.scope)
        ) {
          deny("insufficient-scope", error.message);
          if (error.reason !== undefined) audit.refusalReason = error.reason;
          throw this.scopeNeeded(call, error.scope, error.message);
        }
        if (error.scope !== undefined && !this.registry.scopes().some(({ name }) => name === error.scope)) {
          console.error(`[gemi/mcp] "${name}" refused a call for the scope "${error.scope}", which the router does not declare.`);
        }
        if (isMcpRefusal(error)) {
          // The app's own refusal (#1486): its words reach the model, and
          // its reason the call log.
          deny("refused", error.message);
          if (error.reason !== undefined) audit.refusalReason = error.reason;
        } else if (error.status === 401 || error.status === 403) {
          deny("forbidden", error.message);
          audit.status = error.status;
        } else {
          fail(error.message, error.status);
        }
        return this.toolResult(call, { content: [{ type: "text", text: error.message }], isError: true });
      }
      if (error instanceof McpCallRefusedError) {
        const message = error.reason === "unknown-tool" ? `Unknown tool: ${name}` : error.message;
        deny(error.reason, message);
        throw new JsonRpcError(ErrorCode.InvalidParams, message);
      }
      console.error(`[gemi/mcp] "${name}" failed for ${principal.via}:${principal.id}:`, error);
      const text = `"${name}" failed on the server.`;
      fail(text, undefined, error);
      return this.toolResult(call, { content: [{ type: "text", text }], isError: true });
    }

    audit.outcome = "ok";
    if (started) {
      const { taskId, ttlMs = null, pollIntervalMs } = started;
      const ref: TaskRef = { tool: name, taskId, createdAt: Date.now(), ttlMs, pollIntervalMs };
      audit.task = { id: taskId, method: "tools/call", status: "working" };
      return this.complete(createTaskResult(taskIdFor(principalKey(principal), ref), ref, started));
    }
    return this.answered(call, tool, value, { images });
  }

  /** Whether the credential's resolver can send its client for another grant (#1540): OAuth can, an API key cannot. */
  private canAskForScope(principal: McpRemotePrincipal): boolean {
    return this.resolverOf(principal)?.challenge !== undefined;
  }

  private resolverOf(principal: McpRemotePrincipal): McpCallerResolver | undefined {
    return this.resolvers.find(({ name }) => name === principal.via);
  }

  /**
   * What a call the grant has no scope for is answered (#1540). The scopes
   * asked for are those the grant has and `scope`: a client may replace the
   * old grant by the new one.
   */
  private scopeNeeded(call: Call, scope: string, text: string): ScopeNeeded {
    const declared = new Set(this.registry.scopes().map(({ name }) => name));
    const scopes = [...new Set([...call.principal.scopes.filter((name) => declared.has(name)), scope])];
    // Scope names are ASCII without quotes; the app's own words may not be.
    const challenge = `${this.resolverOf(call.principal)!.challenge!(this.context, { scope: scopes })}, error="insufficient_scope", error_description="This tool needs the scope ${scope}"`;
    // Called for ChatGPT, which reads the challenge from the result and not
    // from the HTTP answer, and for a stream that has already begun.
    const result = this.toolResult(call, {
      content: [{ type: "text", text }],
      isError: true,
      _meta: { "mcp/www_authenticate": [challenge] },
    });
    const { caller } = call;
    return new ScopeNeeded(text, challenge, result, caller.kind === "remote" && caller.fileParams === "openai");
  }

  /** A tool's answer as the client is sent it: its text, and `structuredContent` when the tool has an output schema. */
  private answered(
    call: Call,
    tool: McpToolDescriptor,
    value: unknown,
    extra?: { images?: McpImageContent[]; _meta?: Record<string, unknown> },
  ) {
    return this.toolResult(call, this.toolAnswer(call, tool, value, extra));
  }

  /** The same answer before it is a response of its own: what a finished task carries (#1533). */
  private toolAnswer(
    call: Call,
    tool: McpToolDescriptor,
    value: unknown,
    { images = [], _meta }: { images?: McpImageContent[]; _meta?: Record<string, unknown> } = {},
  ): Record<string, unknown> {
    const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
    const structured =
      tool.outputSchema && (call.era.modern || isObject(value)) ? { structuredContent: value } : {};
    // The images a native tool showed follow its text (#1293). A tool that
    // answers nothing but images is answered with them alone.
    const content = [...(images.length > 0 && value === null ? [] : [{ type: "text", text }]), ...images];
    return { content, ...structured, isError: false, ...(_meta && Object.keys(_meta).length > 0 ? { _meta } : {}) };
  }

  private toolResult(call: Call, result: Record<string, unknown>) {
    return call.era.modern ? this.complete(result) : result;
  }

  /**
   * Asks the user whether a `requiresApproval` tool may run, and answers
   * either that it may (`approved`) or the result to send instead.
   *
   * Modern clients are asked statelessly: the call is answered
   * `input_required` with an elicitation and a signed `requestState` bound to
   * the credential, the tool, a digest of the arguments and ten minutes; the
   * retry carries the user's answer and the state back, and the state is
   * spent so the same approval cannot run the call twice. Legacy clients are
   * asked on the call's own stream and the call waits for the answer.
   *
   * A client that cannot ask is refused: the call does not run unapproved,
   * unless the tool says `approvalUnavailable: "run"` (#1515). That one runs
   * without its question being written (#1517), and a tool whose
   * `approvalUnavailable` is a function is decided by it, also before any
   * question is written (#1526). A refusing tool's is written first, because a
   * `null` message lets the call run on any client.
   */
  private async approval(
    call: Call,
    tool: McpToolDescriptor,
    args: unknown,
    deny: (reason: McpCallDenial, message: string) => void,
    audit: CallAudit,
  ): Promise<{ kind: "approved"; state?: unknown } | { kind: "skipped" } | { kind: "answer"; result: Record<string, unknown> }> {
    // The app's own code that decides or words the approval threw: the call
    // is refused, and only the log says why.
    const unprepared = (text: string, error: unknown) => {
      audit.outcome = "error";
      audit.message = text;
      audit.error = error;
      return {
        kind: "answer" as const,
        result: this.toolResult(call, { content: [{ type: "text", text }], isError: true }),
      };
    };
    const checkbox = this.registry.approvalCheckbox(tool.name);
    // The app's own question (#1509), written only when the user is about to
    // be asked it. One it could not write refuses the call: asking a question
    // the app did not write would not be the approval it asked for.
    const ask = async (): Promise<
      | { kind: "ask"; request: ReturnType<typeof approvalRequest>; state?: unknown }
      | { kind: "skip" }
      | { kind: "answer"; result: Record<string, unknown> }
    > => {
      try {
        const question = await this.registry.approvalMessage(call.caller, tool.name, args);
        // `null`: this call needs no question (#1515).
        if (question === null) return { kind: "skip" };
        return { kind: "ask", request: approvalRequest(tool, args, checkbox, question?.message), state: question?.state };
      } catch (error) {
        console.error(
          `[gemi/mcp] The approval message of "${tool.name}" could not be written:`,
          error,
        );
        return unprepared(
          `"${tool.name}" needs the user's approval, and the question could not be prepared. It did not run.`,
          error,
        );
      }
    };
    const declined = (why: string, reason: McpCallDenial) => {
      deny(reason, why);
      return {
        kind: "answer" as const,
        result: this.toolResult(call, { content: [{ type: "text", text: why }], isError: true }),
      };
    };
    // Anything but a yes: the model reads which no it was, so it can offer to
    // ask again where the user never made a choice (#1548).
    const notApproved = (reason: NotApproved) =>
      declined(
        `The user did not approve "${tool.name}", and it did not run.${NOT_APPROVED[reason]}`,
        reason,
      );
    const refuse = (reason: McpCallDenial, error: JsonRpcError) => {
      deny(reason, error.message);
      return error;
    };

    // The client cannot be asked: what the tool says happens then, or `null`
    // to refuse the call (once its message had a chance to say `null`).
    const unasked = async (): Promise<
      { kind: "skipped" } | { kind: "answer"; result: Record<string, unknown> } | null
    > => {
      const fallback = this.registry.approvalFallback(tool.name);
      if (fallback === "refuse") return null;
      if (fallback === "run") return { kind: "skipped" };
      try {
        const answer = await this.registry.answerUnasked(call.caller, tool.name, args);
        if (answer === "run") return { kind: "skipped" };
        // Built before the audit is written, so an answer that cannot be
        // serialised is refused like any other failure of the app's.
        const result = this.answered(call, tool, answer.result, { _meta: answer._meta });
        JSON.stringify(result);
        deny(
          "approval-required",
          `"${tool.name}" needs the user's approval. Its approvalUnavailable answered the call, and it did not run.`,
        );
        return { kind: "answer", result };
      } catch (error) {
        if (isMcpRefusal(error)) {
          const { message, reason } = error as McpToolError;
          if (reason !== undefined) audit.refusalReason = reason;
          return declined(message, "refused");
        }
        console.error(`[gemi/mcp] The approvalUnavailable of "${tool.name}" failed:`, error);
        return unprepared(
          `"${tool.name}" needs the user's approval, and this client cannot be asked for it. It did not run.`,
          error,
        );
      }
    };

    if (call.era.modern) {
      const capabilities = capabilitiesOf(call);
      const responses = isObject(call.params.inputResponses) ? call.params.inputResponses : null;
      const stateValue = call.params.requestState;
      const digest = argumentsDigest(args);
      if (responses && stateValue !== undefined) {
        const state = verify<RequestState>(REQUEST_STATE, "grs1", stateValue);
        if (!state || state.p !== principalKey(call.principal) || state.t !== tool.name || state.a !== digest) {
          throw refuse(
            "approval-invalid",
            new JsonRpcError(ErrorCode.InvalidParams, "requestState is not valid for this call."),
          );
        }
        if (!(await this.spendNonce(state.n, state.exp))) {
          throw refuse(
            "approval-replayed",
            new JsonRpcError(ErrorCode.InvalidParams, "requestState has already been used."),
          );
        }
        audit.asked = true;
        const verdict = verdictOf(responses[APPROVAL_KEY], checkbox);
        return verdict === "approved"
          ? { kind: "approved", state: state.s }
          : notApproved(verdict);
      }
      const canAsk = supportsFormElicitation(capabilities.elicitation);
      if (!canAsk) {
        const decision = await unasked();
        if (decision) return decision;
      }
      const asked = await ask();
      if (asked.kind === "answer") return asked;
      if (asked.kind === "skip") return { kind: "skipped" };
      const { request } = asked;
      if (!canAsk) {
        throw refuse(
          "approval-unavailable",
          new JsonRpcError(
            ErrorCode.MissingRequiredClientCapability,
            `"${tool.name}" needs the user's approval, and this client cannot ask for it (elicitation).`,
            { requiredCapabilities: { elicitation: { form: {} } } },
            400,
          ),
        );
      }
      const state: RequestState = {
        p: principalKey(call.principal),
        t: tool.name,
        a: digest,
        n: randomBytes(16).toString("base64url"),
        ...(asked.state !== undefined ? { s: asked.state } : {}),
        exp: Date.now() + APPROVAL_TTL,
      };
      audit.pending = true;
      return {
        kind: "answer",
        result: {
          resultType: "input_required",
          inputRequests: { [APPROVAL_KEY]: { method: "elicitation/create", params: { mode: "form", ...request } } },
          requestState: sign(REQUEST_STATE, "grs1", state),
          _meta: { [META_SERVER_INFO]: this.serverInfo },
        },
      };
    }

    const era = call.era as Extract<Call["era"], { modern: false }>;
    const canAsk = Boolean(era.session.e && call.stream);
    if (!canAsk) {
      const decision = await unasked();
      if (decision) return decision;
    }
    const asked = await ask();
    if (asked.kind === "answer") return asked;
    if (asked.kind === "skip") return { kind: "skipped" };
    if (!canAsk) {
      return declined(
        `"${tool.name}" needs the user's approval, and this client cannot ask for it (elicitation). It did not run.`,
        "approval-unavailable",
      );
    }
    const { request } = asked;
    audit.asked = true;
    const id = `gemi-approval-${randomBytes(12).toString("base64url")}`;
    const sessionId = era.sessionId;
    const answer = await new Promise<JsonRpcResponse | NotApproved>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve("approval-timeout");
      }, this.approvalTimeoutMs);
      const done = (message: JsonRpcResponse | NotApproved) => {
        clearTimeout(timer);
        resolve(message);
      };
      this.pending.set(id, { session: sessionId, resolve: done });
      call.signal.addEventListener("abort", () => {
        this.pending.delete(id);
        done("approval-cancelled");
      });
      call.stream!.send({
        jsonrpc: "2.0",
        id,
        method: "elicitation/create",
        params: era.session.v === "2025-11-25" ? { mode: "form", ...request } : request,
      });
    });
    if (typeof answer === "string") return notApproved(answer);
    const verdict = answer.error ? "approval-unavailable" : verdictOf(answer.result, checkbox);
    return verdict === "approved"
      ? { kind: "approved", state: asked.state }
      : notApproved(verdict);
  }

  private async spendNonce(nonce: string, expiresAt: number): Promise<boolean> {
    try {
      return await this.nonces.consume(nonce, expiresAt);
    } catch (error) {
      // A replay guard that lets an answer through when its store is down is
      // not a guard.
      console.error("[gemi/mcp] Spending an approval failed:", error);
      return false;
    }
  }

  // --- responding --------------------------------------------------------------

  /**
   * Runs `handler` and answers its result: as one JSON response, or — when
   * the client asked for progress, or a legacy approval has to be asked on
   * the way — as an SSE stream that ends with it. Closing the stream cancels
   * the call.
   *
   * A stream of a tool that may ask for a scope (`held`, #1540) is not answered
   * before its first message, its end or a second, whichever is first: the
   * HTTP status is what asks for the scope, and it goes out with the headers.
   */
  private async respond(
    message: JsonRpcRequest & { id: JsonRpcId },
    handler: (stream: Stream | null, signal: AbortSignal) => Promise<unknown>,
    streaming: boolean,
    signal: AbortSignal,
    finished?: () => void,
    held = false,
  ): Promise<Response> {
    if (!streaming) {
      try {
        const result = await handler(null, signal);
        return jsonResponse({ jsonrpc: "2.0", id: message.id, result }, 200);
      } catch (error) {
        if (!(error instanceof ScopeNeeded) || !error.inResult) throw error;
        return jsonResponse({ jsonrpc: "2.0", id: message.id, result: error.result }, 200);
      } finally {
        finished?.();
      }
    }
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal, signal]);
    const stream = new Stream(() => controller.abort());
    let answered = !held;
    let refused: ScopeNeeded | undefined;
    const running = (async () => {
      try {
        const result = await handler(stream, combined);
        stream.send({ jsonrpc: "2.0", id: message.id, result });
      } catch (error) {
        if (error instanceof ScopeNeeded) {
          if (!answered && !stream.began && !error.inResult) refused = error;
          else stream.send({ jsonrpc: "2.0", id: message.id, result: error.result });
        } else if (error instanceof JsonRpcError) {
          stream.send(errorResponse(message.id, error));
        } else {
          console.error("[gemi/mcp] The MCP endpoint failed:", error);
          stream.send(errorResponse(message.id, new JsonRpcError(ErrorCode.InternalError, "Internal error.")));
        }
      } finally {
        finished?.();
        stream.close();
      }
    })();
    if (held) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, HELD_STREAM_MS);
      });
      await Promise.race([running, stream.first, waited]);
      clearTimeout(timer);
      answered = true;
      if (refused) throw refused;
    }
    return new Response(stream.readable, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  }

  private unauthorized(description?: string): Response {
    const challenge =
      this.resolvers.map((resolver) => resolver.challenge?.(this.context)).find(Boolean) ?? 'Bearer realm="mcp"';
    const value = description
      ? `${challenge}, error="invalid_token", error_description="${description.replace(/["\\]/g, "")}"`
      : challenge;
    return jsonResponse(
      errorResponse(null, new JsonRpcError(ErrorCode.InvalidRequest, "Unauthorized.")),
      401,
      { "WWW-Authenticate": value },
    );
  }

  /**
   * Counts a credential that was refused, per client address: 30 a minute,
   * then 429. Keys are not guessable, but every guess is a store lookup, and
   * the budget keeps a flood of them from becoming one.
   */
  private async failedAttempt(req: Request): Promise<Response | null> {
    const address = clientAddress(new HttpRequest(req, {}, "api", this.endpoint.pathname));
    const retryAfter = await overBudget(`mcp-auth-failed:${address}`, FAILED_AUTH_BUDGET);
    return retryAfter === null ? null : tooManyRequests(retryAfter);
  }

  private async spend(principal: McpRemotePrincipal): Promise<Response | null> {
    if (!this.rateLimit) return null;
    const retryAfter = await overBudget(`mcp-endpoint:${principal.via}:${principal.id}`, this.rateLimit);
    return retryAfter === null ? null : tooManyRequests(retryAfter);
  }
}

/** How long a stream's headers wait for a call that may turn out to need a scope (#1540). */
const HELD_STREAM_MS = 1000;

/** A call the grant has no scope for (#1540): HTTP 403 with the challenge, or `result` where that is what reaches the client. */
class ScopeNeeded extends JsonRpcError {
  constructor(
    message: string,
    challenge: string,
    readonly result: Record<string, unknown>,
    readonly inResult: boolean,
  ) {
    super(ErrorCode.InvalidRequest, message, undefined, 403, { "WWW-Authenticate": challenge });
  }
}

/** An SSE response body, one JSON-RPC message per event. */
class Stream {
  readonly readable: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private closed = false;
  private readonly encoder = new TextEncoder();
  /** Whether a message was sent, and the moment the first one is. */
  began = false;
  private begin!: () => void;
  readonly first = new Promise<void>((resolve) => {
    this.begin = resolve;
  });

  constructor(onCancel: () => void) {
    this.readable = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
      cancel: () => {
        this.closed = true;
        onCancel();
      },
    });
  }

  send(message: unknown) {
    if (this.closed) return;
    this.began = true;
    this.begin();
    this.controller.enqueue(this.encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.controller.close();
  }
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

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function withHeaders(response: Response, headers: Record<string, string>): Response {
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  return response;
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
    Vary: "Origin",
  };
}

function canonicalEndpoint(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`route.mcp.remote.url: "${value}" is not a URL.`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("route.mcp.remote.url must be https (http only on localhost): tokens travel to it.");
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new Error("route.mcp.remote.url must have no query, fragment or credentials.");
  }
  if (url.pathname === "/" || url.pathname.endsWith("/")) {
    throw new Error('route.mcp.remote.url needs a path of its own, like "/mcp", without a trailing slash.');
  }
  return url;
}

function principalKey(principal: McpRemotePrincipal): string {
  return createHash("sha256").update(`${principal.via}\0${principal.id}\0${principal.user?.id}`).digest("base64url").slice(0, 32);
}

function argumentsDigest(args: unknown): string {
  return createHash("sha256").update(canonicalize(args ?? {})).digest("base64url");
}

/** Form-mode elicitation: `{}` (form only, for compatibility) or `{ form: … }`. */
/**
 * Whether the client is ChatGPT's (#1499), by the name it gives in
 * `clientInfo` or its `User-Agent` (`openai-mcp/1.0.0`). It only picks how a
 * file named in a tool's `openai/fileParams` is listed and read; it grants
 * nothing, so a client claiming it only gets a schema it may not fill.
 */
function isOpenAiClient(name: unknown, req: Request): boolean {
  const OPENAI = /^openai-mcp(\/|$)/i;
  return (typeof name === "string" && OPENAI.test(name)) || OPENAI.test(req.headers.get("user-agent") ?? "");
}

/** What a modern request's client declares it can do, as it sent it: `McpClientInfo`'s copy may be cut. */
function capabilitiesOf(call: Call): Record<string, unknown> {
  const meta = isObject(call.params._meta) ? call.params._meta : {};
  const capabilities = meta[META_CLIENT_CAPABILITIES];
  return isObject(capabilities) ? capabilities : {};
}

/** The well-formed answers of a `tasks/update` (#1533). Anything else in it is ignored, as the extension asks. */
function answersOf(responses: unknown): Record<string, McpTaskAnswer> {
  if (!isObject(responses)) return {};
  const answers: [string, McpTaskAnswer][] = [];
  for (const [key, response] of Object.entries(responses)) {
    if (!isObject(response)) continue;
    const { action, content } = response;
    if (action !== "accept" && action !== "decline" && action !== "cancel") continue;
    answers.push([key, { action, ...(action === "accept" && isObject(content) ? { content } : {}) }]);
  }
  return Object.fromEntries(answers);
}

function supportsFormElicitation(elicitation: unknown): boolean {
  if (!isObject(elicitation)) return false;
  if (Object.keys(elicitation).length === 0) return true;
  return "form" in elicitation;
}

function wantsStream(params: Record<string, unknown>): boolean {
  const meta = isObject(params._meta) ? params._meta : {};
  return typeof meta.progressToken === "string" || typeof meta.progressToken === "number";
}

/** Whether a legacy tools/call will ask for approval on its stream. */
function needsApproval(registry: McpRegistry, message: JsonRpcRequest, session: SessionState): boolean {
  if (message.method !== "tools/call" || !session.e) return false;
  const name = message.params?.name;
  return typeof name === "string" && registry.descriptors({ names: [name] })[0]?.requiresApproval === true;
}

/** Whether the message calls a tool that sets `askForScope` (#1540). */
function mayAskForScope(registry: McpRegistry, message: { method: string; params?: Record<string, unknown> }): boolean {
  const name = message.method === "tools/call" ? message.params?.name : undefined;
  return typeof name === "string" && registry.descriptors({ names: [name] })[0]?.askForScope === true;
}

function progressSink(call: Call): ((update: ProgressUpdate) => void) | undefined {
  const meta = isObject(call.params._meta) ? call.params._meta : {};
  const token = meta.progressToken;
  if (!call.stream || (typeof token !== "string" && typeof token !== "number")) return undefined;
  let last = -Infinity;
  return (update) => {
    if (typeof update?.progress !== "number" || !Number.isFinite(update.progress) || update.progress <= last) return;
    last = update.progress;
    call.stream!.send({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: {
        progressToken: token,
        progress: update.progress,
        ...(typeof update.total === "number" ? { total: update.total } : {}),
        ...(typeof update.message === "string" ? { message: update.message.slice(0, 1000) } : {}),
      },
    });
  };
}

/**
 * The form a user answers to let a tool run: the app's `message` for this
 * call when its tool writes one (#1509), else the tool's description and the
 * arguments. Accepting it is the yes, so it has no fields (#1548): a box beside
 * the client's own accept button is one a user who means yes can leave
 * unticked. A tool that wants that second step sets `approvalCheckbox`.
 */
function approvalRequest(
  tool: McpToolDescriptor,
  args: unknown,
  checkbox: boolean,
  message?: string,
) {
  // The user approves what they are shown, so a cut is said out loud: a
  // model that pads its arguments cannot push the part that matters out of
  // sight unnoticed.
  const shown = JSON.stringify(args ?? {}, null, 1);
  const summary =
    shown.length > APPROVAL_SHOWN
      ? `${shown.slice(0, APPROVAL_SHOWN)}… (${shown.length - APPROVAL_SHOWN} more characters not shown)`
      : shown;
  return {
    message:
      message !== undefined
        ? cut(message, APPROVAL_MESSAGE_SHOWN)
        : `Allow "${tool.title ?? tool.name}" to run? ${tool.description}\n\nArguments: ${summary}`,
    requestedSchema: checkbox
      ? {
          type: "object",
          properties: {
            approve: {
              type: "boolean",
              title: "Approve",
              description: `Run "${tool.title ?? tool.name}" with these arguments.`,
            },
          },
          required: ["approve"],
        }
      : { type: "object", properties: {} },
  };
}

function cut(text: string, most: number): string {
  return text.length > most ? `${text.slice(0, most)}…` : text;
}

/**
 * The client as a request or `initialize` described it (#1510), or
 * `undefined` when it said nothing. Bounded, since a legacy session carries it
 * in its id: see `McpClientInfo`.
 */
function clientOf(info: unknown, capabilities: unknown): McpClientInfo | undefined {
  const known = isObject(info) ? info : {};
  const name = typeof known.name === "string" ? cut(known.name, CLIENT_FIELD_SHOWN) : undefined;
  const version =
    typeof known.version === "string" ? cut(known.version, CLIENT_FIELD_SHOWN) : undefined;
  if (name === undefined && version === undefined && !isObject(capabilities)) return undefined;
  let declared: Record<string, unknown> =
    isObject(capabilities) && !Array.isArray(capabilities) ? capabilities : {};
  if (JSON.stringify(declared).length > CLIENT_CAPABILITIES_KEPT) {
    declared = Object.fromEntries(
      Object.keys(declared)
        .slice(0, 50)
        .map((key) => [cut(key, CLIENT_FIELD_SHOWN), {}]),
    );
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(version !== undefined ? { version } : {}),
    capabilities: declared,
  };
}

/** Why an approval that was asked for is not a yes, and what the model is told about it. */
const NOT_APPROVED = {
  "approval-declined": "",
  "approval-cancelled": " They closed the question without answering it.",
  "approval-unconfirmed": ' They accepted the question without ticking "Approve".',
  "approval-timeout": " They did not answer in time.",
  "approval-unavailable": " The client could not ask them.",
  "approval-invalid": " The client's answer could not be read.",
} as const satisfies Partial<Record<McpCallDenial, string>>;

type NotApproved = keyof typeof NOT_APPROVED;

/**
 * What an elicitation result says (#1548). Accepting is the yes; a tool with a
 * `checkbox` needs it ticked too. An `approve` that is there and not `true` is
 * never a yes, whichever form asked: a client may still be answering one sent
 * before a deploy.
 */
function verdictOf(result: unknown, checkbox: boolean): "approved" | NotApproved {
  const action = isObject(result) ? result.action : undefined;
  if (action === "decline") return "approval-declined";
  if (action === "cancel") return "approval-cancelled";
  if (action !== "accept") return "approval-invalid";
  const { content } = result as { content?: unknown };
  const approve = isObject(content) ? content.approve : undefined;
  return approve === true || (approve === undefined && !checkbox)
    ? "approved"
    : "approval-unconfirmed";
}

function tooManyRequests(retryAfter: number): Response {
  return jsonResponse(
    errorResponse(null, new JsonRpcError(ErrorCode.InvalidRequest, "Rate limit exceeded.")),
    429,
    { "Retry-After": String(retryAfter) },
  );
}

/** `route.mcp.remote.resources`, checked at boot (#1506). */
function checkedResources(resources: unknown): Record<string, McpRemoteResource> {
  if (resources === undefined) return {};
  if (!isObject(resources)) {
    throw new Error("route.mcp.remote.resources must be an object of resources, by URI.");
  }
  for (const [uri, resource] of Object.entries(resources)) {
    const at = `route.mcp.remote.resources: resource "${uri}"`;
    checkResourceFields(at, uri, resource);
    const read = (resource as { read?: unknown }).read;
    if (typeof read !== "string" && typeof read !== "function") {
      throw new Error(`${at} needs a read: its text, or a function of the caller and the request.`);
    }
  }
  return resources as Record<string, McpRemoteResource>;
}

/** A remote resource's `_meta` for this request: as written, or what its function answers. */
async function remoteMeta(
  resource: McpRemoteResource,
  principal: McpRemotePrincipal,
  req: HttpRequest<any, any>,
): Promise<McpResourceMeta | undefined> {
  const meta = resource._meta;
  if (typeof meta !== "function") return meta;
  return checkedMeta(await meta(principal, req));
}
