import type { AnyAgentTool, ToolApproval, ToolApprovalContext, ToolContext } from "../../ai/Agent";
import { generateWithin, type GenerateParams } from "../../ai/generate";
import { isJobHandle, toolJobs } from "../../ai/jobs/AgentJob";
import { noToolMemory } from "../../ai/memory/runMemory";
import type { Attachment, PutAttachmentParams, ToolAttachments } from "../../ai/store/Attachments";
import { openMeter } from "../../ai/usageMeter";
import type { User } from "../../auth/types";
import { userActedFor } from "./actingFor";
import type { ProgressSink, ProgressUpdate } from "../../http/modelOriginated";
import { safeFetch, type SafeFetchOptions } from "../../http/safeFetch";
import { ToolError, ToolRefusal } from "../../ai/redact";
import { featureOn } from "../features/gate";
import { s, type AnySchema, type JSONSchema, type Schema } from "../../ai/Schema";
import type { RouteSource } from "../../http/ApiRouter";
import type { HttpRequest } from "../../http/HttpRequest";
import type {
  McpBodyField,
  McpFileBinder,
  McpMethod,
  McpModelParam,
  McpNativeToolMetaRuntime,
  McpOptionalFile,
  McpParamBinder,
  McpResultProjection,
  McpRouteDeclaration,
  McpRouteMetaRuntime,
  McpRouter,
  McpToolDeclaration,
} from "../../http/McpRouter";
import type {
  ApiRouteDispatcher,
  DispatchAsOptions,
  DispatchCredentials,
} from "../router/ApiRouteDispatcher";

/**
 * Who a tool call runs as. Always an argument to the registry, never read from
 * ambient state by it.
 *
 * `local` is an agent running in this server, and `req` is the request that
 * started its run — read by `toAgentTools` at the moment the tool executes,
 * not when the tool was built, which is what lets one set of tools serve every
 * user's run.
 *
 * That producer *does* read ambient state, since a run no longer carries a
 * request (see `AgentContext`), and the boundary is what keeps that from
 * mattering here: the registry is handed a caller and dispatches as that
 * caller, so a second producer — a job, a test, the remote transport —
 * supplies one however it likes, and a run with no ambient request is refused
 * by `toAgentTools` before the registry is reached rather than dispatching as
 * nobody.
 * The call is dispatched with that request's credentials, so it runs as that
 * user, through that route's middleware.
 *
 * `remote` is an MCP client over HTTP (#762). `req` is its request to the MCP
 * endpoint, and `principal` is what a caller resolver made of the credential
 * it carried — an OAuth access token or an app API key — after verifying it.
 * Nothing of the request's own credentials is forwarded: the call is
 * dispatched as `principal.user`, set on the route's request context before
 * its middleware runs, so `auth`, policies and the route's own checks decide
 * exactly as they would for that user's direct request. See
 * `ApiRouteDispatcher.dispatchAs`'s `identity`.
 */
export type McpCaller =
  | { kind: "local"; req: HttpRequest<any, any> }
  | {
      kind: "remote";
      req: HttpRequest<any, any>;
      principal: McpRemotePrincipal;
      /**
       * How the client sends a file a route tool names in its
       * `_meta["openai/fileParams"]` (#1499). `"openai"`: as OpenAI's file
       * object (`download_url`, `file_id`, `mime_type`, `file_name`), which
       * ChatGPT sends and is listed for those fields. Set by the transport from
       * what the client says it is; it only picks a schema, never grants
       * anything. Unset, every file field is gemi's file object.
       */
      fileParams?: "openai";
      /**
       * The MCP client as it described itself (#1510). Absent when it said
       * nothing. See `McpClientInfo`.
       */
      client?: McpClientInfo;
    };

/**
 * An MCP client as it describes itself (#1510): its `clientInfo` name and
 * version, and the capabilities it declares (`elicitation`, `sampling`, an
 * extension such as MCP Apps' UI). A modern client sends them with every
 * request (`io.modelcontextprotocol/clientInfo` and `/clientCapabilities` in
 * `_meta`); a legacy one once, in `initialize`, and the session keeps them.
 *
 * Client-supplied and unauthenticated: any client can claim any name, version
 * or capability. Fine for logging, and for presenting an answer a client can
 * show; never for authorization (who the caller is, is the principal's).
 *
 * `name` and `version` are cut at 200 characters. Capabilities larger than
 * 4 KB as JSON keep only their keys, each with `{}`; a legacy session carries
 * them in its id, which the client sends back on every request.
 */
export type McpClientInfo = {
  name?: string;
  version?: string;
  capabilities: Record<string, unknown>;
};

/**
 * A remote caller, as a resolver verified it.
 *
 * Built only by a resolver, from a credential it checked — never from what a
 * client says about itself.
 */
export type McpRemotePrincipal = {
  /** The user every call runs as. */
  user: User;
  /** Which resolver vouched for the credential: `"oauth"`, `"api-key"`, or an app's own. */
  via: string;
  /**
   * A stable id for the credential: the OAuth grant, the API key. Not the
   * secret itself. Keys the rate-limit budget the caller's tool calls spend,
   * and is what a log line names.
   */
  id: string;
  /** The scopes the credential carries. Decides which tools the caller sees. */
  scopes: readonly string[];
  /** The OAuth client the token was issued to, when there is one. */
  clientId?: string;
  /**
   * The app's own context for the grant, when it has one: what the OAuth
   * consent page passed to `consent(request, user, { context })` (the tenant
   * the user picked, say), JSON. Signed into the consent form and kept with
   * the grant, so the client cannot set or change it. Also on
   * `req.mcpGrant().context`.
   */
  context?: unknown;
};

/**
 * One scope a remote credential can carry, as an `McpRouter` declares it: the
 * tools it reaches, by tag and by name, and the sentence a consent screen
 * shows for it.
 */
export type McpScope = {
  /** What a user is agreeing to, in their words: "Read and edit your site's pages". */
  description: string;
  /** Every tool carrying one of these tags. */
  tags?: readonly string[];
  /** These tools, by name. */
  names?: readonly string[];
};

/**
 * The scope a router without `scopes` gets: every tool it declares. A router
 * that wants a credential to reach only some of them declares its own.
 */
export const DEFAULT_MCP_SCOPE = "mcp";

/** RFC 6749's scope-token: printable ASCII, no space, `"` or `\`. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/** How a remote caller's file arguments are read. */
export type McpRemoteFileOptions = {
  /** The largest file accepted, in bytes, decoded. Default 10 MiB. */
  maxBytes?: number;
  /**
   * Lets a remote caller name a file by an `https` URL, fetched through
   * `safeFetch` — public addresses only, no credentials sent, bounded in size
   * and time. Off by default: a URL argument makes the server fetch whatever
   * the model was steered to name. `true` takes `safeFetch`'s defaults; an
   * object is passed to it (`allow` a list of hosts, say), with `maxSize`
   * capped at `maxBytes`.
   */
  fetchUrls?: boolean | SafeFetchOptions;
};

/** What `McpRegistry` takes beside the router and the dispatcher. */
export type McpRegistryOptions = {
  /** Remote callers' file arguments. See `McpRemoteFileOptions`. */
  files?: McpRemoteFileOptions;
  /**
   * Answers whether a tool's `feature` is on for the ambient request (#885).
   * Defaults to `Features.enabled` through the container; a test passes its
   * own.
   */
  featureOn?: (key: string) => boolean | Promise<boolean>;
};

/** What `execute` takes beside the call itself. */
export type McpExecuteOptions = {
  /**
   * That the user approved this call, for a tool with `requiresApproval`.
   * The remote transport sets it after an elicitation the user accepted; a
   * remote call to such a tool without it is refused, so a transport that
   * forgot to ask fails closed. Local calls are approved by the agent loop
   * before `execute` is reached, and ignore it.
   */
  approved?: boolean;
  /** The approved question's `state` (#1542): the call's `approvalState`. Read only with `approved`. */
  approvalState?: unknown;
  /** Aborts the dispatched route: its `req.signal`. The client went away, or cancelled. */
  signal?: AbortSignal;
  /** Receives the route's `req.reportProgress` reports. */
  progress?: ProgressSink;
  /**
   * Receives the images a remote call of a native tool showed the model
   * (#1293): each `ctx.attachments.put(blob, { showModel: true })` it made, as
   * MCP image content, in the order it asked, once the tool has succeeded.
   * The remote transport sends them after the result's text. Without it they
   * are dropped. Local calls show the model through the run, and ignore it.
   */
  images?: (image: McpImageContent) => void;
  /**
   * Set by the remote transport when the client can follow a task (#1533):
   * a route tool whose meta has a `task` then has its `task.start` asked, once
   * the route has answered. When that answers a task, this receives it and
   * `execute` answers `null`; when it answers `null`, or this is not set, the
   * call is answered as any other.
   */
  task?: (started: McpTaskStarted) => void;
};

/** MCP's image content: base64 `data` and its `mimeType`, as a tool result carries it. */
export type McpImageContent = { type: "image"; data: string; mimeType: string };

/**
 * One tool call, as the app's hooks see it: who is calling, the request their
 * identity comes from, which tool, its parsed arguments, and — for a call an
 * agent run makes — the run's tool context.
 *
 * `req` is `caller.req`, repeated so a hook that only wants the request does
 * not have to narrow the caller. For a remote caller it is the request to the
 * MCP endpoint, run inside a request context whose user is
 * `caller.principal.user`, so `req.ctx().user` names the same user for both
 * callers. `ctx` is absent for a remote caller, and when `McpRegistry.execute`
 * is called without one (a test, a script dispatching a tool directly).
 */
export type McpCallContext = {
  caller: McpCaller;
  req: HttpRequest<any, any>;
  tool: McpToolDescriptor;
  input: Record<string, unknown>;
  ctx?: ToolContext;
  /**
   * The `state` the tool's `approvalMessage` answered beside its question
   * (#1542), on a remote call the user approved: what was looked up to write
   * the question, as they saw it. Absent when they were not asked, or the
   * question had none. JSON of this server's own making; the client can read
   * it, and cannot change it.
   */
  approvalState?: unknown;
};

/**
 * What `McpRouter.credentials` answers for a call: the app's own headers and
 * cookies, sent beside gemi's access token. See `DispatchCredentials`.
 */
export type McpCredentials = DispatchCredentials;

/**
 * MCP's tool annotations. They drive confirmation prompts in remote clients,
 * which is why they are set from v1 on rather than when the remote caller
 * lands: every app would otherwise have to revisit its MCP file to get them.
 *
 * The verb sets the defaults, and only what it says: GET is read-only, DELETE
 * destructive, PUT idempotent. POST and PATCH carry nothing, and MCP's
 * defaults for an unannotated tool — not read-only, possibly destructive — are
 * the honest answer for them. A route meta's `annotations` overrides them hint
 * by hint (#760), `false` included.
 *
 * `destructiveHint` and `idempotentHint` only mean something for a tool that
 * is not read-only, so a tool left read-only with either set is refused at
 * boot: one of the two is a mistake, and a client would read the wrong one.
 */
export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  /** Whether the tool reaches beyond the app's own data — a third-party API, the web. */
  openWorldHint?: boolean;
};

/**
 * One tool, described without committing to who consumes it.
 *
 * The registry's native output. An in-process agent projects it to an
 * `AgentTool` (`toAgentTools`); v2's `tools/list` projects it to JSON.
 * Emitting `AgentTool`s here instead would leave v2 reversing JSON Schema back
 * out of them.
 *
 * Two kinds (#759), told apart by `kind`: a route the app exposed with
 * `fromApiRoute`, and a native tool it registered with `fromTool`. Only a
 * route has a `method` and a `url`.
 */
export type McpToolDescriptor = McpRouteToolDescriptor | McpNativeToolDescriptor;

/** What every tool has, whatever it runs. */
interface McpToolDescriptorBase {
  /** The `routes` key, verbatim. See `McpRouter`. */
  readonly name: string;
  readonly description: string;
  /**
   * What the model fills in. For a route: the declared `input`, plus a string
   * for every `"input"` path param and every `"input"` file field, and the
   * model-facing field of every `this.param(...)` (#767), under its own name
   * and schema. Bound params and bound files are not in it at all, and neither
   * is the raw name of a param the model names in its own terms. For a native
   * tool: the tool's own `inputSchema`.
   */
  readonly inputSchema: Schema<Record<string, unknown>>;
  /**
   * The shape of what the tool answers: a route meta's `output` (after
   * `result`), a native tool's `outputSchema`. Absent when there is none. v2's
   * `tools/list` emits it as `outputSchema`.
   */
  readonly outputSchema?: AnySchema;
  /** The meta's `title`: a name for a client to show. Absent when it declares none. */
  readonly title?: string;
  readonly annotations: Readonly<McpToolAnnotations>;
  /**
   * The meta's `_meta` (#1490), listed as written in the remote `tools/list`
   * entry. Absent when it declares none.
   */
  readonly _meta?: Readonly<Record<string, unknown>>;
  readonly tags: readonly string[];
  readonly requiresApproval: boolean;
  /** The meta's `askForScope` (#1540). Absent unless it is `true`. */
  readonly askForScope?: true;
  /**
   * The meta's `feature`: the `app/features` key the tool is offered behind
   * (#885). Absent when it has none. `available` and `execute` apply it;
   * `list` and `descriptors` do not.
   */
  readonly feature?: string;
}

/** A route exposed with `fromApiRoute`. */
export interface McpRouteToolDescriptor extends McpToolDescriptorBase {
  readonly kind: "route";
  readonly method: McpMethod;
  /** The route's path as declared, params unfilled. */
  readonly url: string;
  /** The controller method mounted at the route, when there is one (#502). */
  readonly source?: RouteSource;
}

/** An `AgentTool` registered with `fromTool` (#759). */
export interface McpNativeToolDescriptor extends McpToolDescriptorBase {
  readonly kind: "tool";
  readonly method?: undefined;
  readonly url?: undefined;
  readonly source?: undefined;
}

/**
 * Narrows `list`. Data rather than a predicate, because v2's per-token
 * visibility will come from a token's grants, which are data. Both fields
 * narrow: `names` keeps only those tools, `tags` keeps tools carrying at least
 * one of them.
 */
export type McpToolFilter = {
  names?: readonly string[];
  tags?: readonly string[];
};

/** What an `McpToolError` carries besides its message. */
export type McpToolErrorOptions = {
  /** The HTTP status the failure stands for, if any. */
  status?: number;
  /**
   * The app's own reason, for its call log rather than the model: reported to
   * `route.mcp.remote.onCall` as `refusalReason` when the error is a refusal
   * (#1486). Never shown to the model.
   */
  reason?: string;
  /**
   * The router scope the call needs and the grant lacks (#1540), for a check
   * of the app's own in a param binder or a native tool. On a tool that sets
   * `askForScope`, the client is asked to sign in again for it instead of
   * being told the message. Anywhere else, and for a scope the router does not
   * declare or the grant already has, it is an ordinary refusal.
   */
  scope?: string;
  cause?: unknown;
};

/**
 * A failure the model is meant to read: a 4xx from the route, a missing file,
 * a bad argument. v2 turns it into `isError: true` rather than a protocol
 * error. Anything else thrown from `execute` is the caller's mistake or the
 * server's, not the model's.
 *
 * A param binder may throw one to refuse the call (#1486): the message is the
 * app's, and the model reads it as written.
 *
 * ```ts
 * throw new McpToolError("This connection can no longer read this workspace. Reconnect it.", {
 *   reason: "not-allowed",
 * });
 * ```
 */
export class McpToolError extends ToolError {
  readonly status?: number;
  /** The app's own reason (#1486), from `options.reason`. */
  declare readonly reason?: string;
  /** The scope the grant lacks (#1540), from `options.scope`. */
  declare readonly scope?: string;

  constructor(message: string, statusOrOptions?: number | McpToolErrorOptions) {
    const options: McpToolErrorOptions =
      typeof statusOrOptions === "number" ? { status: statusOrOptions } : (statusOrOptions ?? {});
    super(message, options.cause !== undefined ? { cause: options.cause } : {});
    this.name = "McpToolError";
    if (options.status !== undefined) this.status = options.status;
    if (options.reason !== undefined) this.reason = options.reason;
    if (options.scope !== undefined) this.scope = options.scope;
  }
}

/**
 * The refusals `execute` passes on as the app's (#1486): an `McpToolError` a
 * plain param binder threw, and a native tool's `ToolRefusal`. Kept here
 * rather than on the error, so an app cannot mark its own error as one.
 */
const refusals = new WeakSet<McpToolError>();

/** Marks `error` as the app refusing the call, and returns it. */
function asRefusal(error: McpToolError): McpToolError {
  refusals.add(error);
  return error;
}

/**
 * Whether `error` is the app refusing the call (#1486) rather than a failure:
 * what `route.mcp.remote.onCall` reports as `denied` for `"refused"`.
 * @internal
 */
export function isMcpRefusal(error: unknown): boolean {
  return error instanceof McpToolError && refusals.has(error);
}

/** A `ToolRefusal` as the remote model reads it: its message, with its code as the reason. */
function refusalOf(refusal: ToolRefusal): McpToolError {
  return asRefusal(new McpToolError(refusal.message, { reason: refusal.code, cause: refusal }));
}

/**
 * A remote call the transport must not run as asked: a tool the caller cannot
 * see, or one that needs the user's approval and does not have it. Not a
 * `ToolError` — it is the transport's to handle, not the model's to read.
 */
export class McpCallRefusedError extends Error {
  constructor(
    message: string,
    readonly reason: "unknown-tool" | "approval-required",
  ) {
    super(message);
    this.name = "McpCallRefusedError";
  }
}

/** Tool names as OpenAI's function tools and MCP clients both accept them. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** `:name`, with URLPattern's modifiers. */
const PATH_PARAM = /:([A-Za-z_][A-Za-z0-9_]*)([?*+]?)/g;

/**
 * A 4xx body goes to the model verbatim, so a validation error can be fixed on
 * the next step — but a route that answers a 4xx with a page of HTML should not
 * be able to fill the context window with it.
 */
const MAX_ERROR_BODY = 4000;

/**
 * The same limit for a success, set higher: a list route answering every row,
 * or a route serving a large text file, would otherwise land in the context
 * window whole. Past it the model gets the text cut short and told so, rather
 * than an error — the route has already done what it does, and a model told it
 * failed would do it again.
 */
const MAX_RESULT_BODY = 100_000;

/** A body a model can read. A missing content-type is read as text. */
const READABLE = /^(text\/|application\/([\w.+-]*\+)?(json|xml))/i;

type PathParam = { name: string; modifier: string };

/** One file field: who picks the file, and whether the route can go without one (#1491). */
type FileField = { name: string; binder: McpFileBinder | "input"; optional: boolean };

type Plan = {
  kind: "route";
  descriptor: McpRouteToolDescriptor;
  /**
   * The same tool as a remote caller sees it: its `"input"` files are a file
   * object (`name`, `mimeType`, and base64 `data` or a `url`) rather than an
   * attachment id, since a remote client has no attachment store. `null` when
   * the tool cannot be called remotely at all — it has a required bound
   * file, whose binder needs the run's tool context. An optional bound file
   * (`McpOptionalFile`) is left out of it, and never sent remotely.
   */
  remote: McpRouteToolDescriptor | null;
  /**
   * `remote` as a client whose files arrive as OpenAI's file object sees it
   * (#1499): the `"input"` files the tool's `_meta["openai/fileParams"]`
   * names take that object instead. The same descriptor as `remote` when the
   * tool names none.
   */
  remoteOpenAi: McpRouteToolDescriptor | null;
  params: PathParam[];
  paramBinders: Map<string, McpParamBinder>;
  /** Params the model names in its own terms: the input key, and the resolver. */
  modelParams: Map<string, { key: string; param: McpModelParam<any, any> }>;
  fileFields: FileField[];
  jsonKeys: string[];
  /** Body fields the server fills, beside the model's input fields (#1492). */
  body?: Record<string, McpBodyField>;
  result?: McpResultProjection;
  /** The meta's `approvalMessage` (#1509). */
  approvalMessage?: McpApprovalMessage;
  /** The meta's `approvalUnavailable` (#1515, #1526). */
  approvalUnavailable?: McpApprovalUnavailable;
  /** The meta's `approvalCheckbox` (#1548). Absent unless it is `true`. */
  approvalCheckbox?: true;
  /** The meta's `task` (#1533). */
  task?: McpToolTask;
};

/** A native tool (#759): the `AgentTool` itself, and how a remote caller runs it. */
type NativePlan = {
  kind: "tool";
  descriptor: McpNativeToolDescriptor;
  /** The same descriptor when the meta has `remote`, else `null`: local only. */
  remote: McpNativeToolDescriptor | null;
  tool: AnyAgentTool;
  meta: McpNativeToolMetaRuntime;
};

/**
 * The call a native tool is running for, by the `ToolContext` it was handed.
 * Each call gets its own context object (see `startNative`), so a composite
 * tool that runs another native tool does not lose its own entry.
 */
const nativeCalls = new WeakMap<ToolContext, McpCallContext>();

/**
 * The call a native tool is running for (#759): who is calling, the request
 * their identity comes from, the tool and its parsed arguments. `undefined`
 * when the tool was not called through the registry — an agent holding the
 * `AgentTool` directly, or a run with no request to act as.
 *
 * What lets a composite tool run the routes it composes as its own caller:
 *
 * ```ts
 * const call = mcpCallOf(ctx);
 * if (!call) throw new ToolError("…");
 * const pages = await registry.execute(call.caller, "list-pages", {}, ctx);
 * ```
 *
 * A remote caller is held there to the tools its scopes reach, as anywhere.
 */
export function mcpCallOf(ctx: ToolContext): McpCallContext | undefined {
  return nativeCalls.get(ctx);
}

/**
 * The tools an app's `McpRouter` declares, resolved against the api route
 * table, and the one place a call to them is dispatched.
 *
 * Built once, at boot, from the dispatcher's flat route table — so a route
 * that was renamed or unmounted fails the boot here, and at compile time
 * before that, rather than the first model that calls it.
 *
 * THE INVARIANT: a tool call can do nothing its caller could not do with a
 * direct HTTP request. `execute` builds a request and hands it to
 * `ApiRouteDispatcher.dispatchAs`, which runs the route's middleware, auth and
 * policies exactly as for a client. It never reaches for a flat entry's
 * `exec`, which is the handler alone — no auth, no policies, no rate limit —
 * and is the shorter path for exactly that reason.
 */
export class McpRegistry<R extends McpRouter<any> = McpRouter<any>> {
  static token = "router.mcp";

  /**
   * Types only, never set: the app's router, which a typed `toAgentTools`
   * reads its tools' names, inputs and outputs from (#771). The container
   * answers an untyped registry; name the router where the tools are built:
   * `app(McpRegistry) as McpRegistry<SiteMcpRouter>`.
   */
  declare readonly __router?: R;

  private readonly plans = new Map<string, Plan | NativePlan>();
  /** Each scope, resolved to the names of the tools it reaches. */
  private readonly scopeTools = new Map<string, { description: string; tools: Set<string> }>();
  private readonly files: { maxBytes: number; fetch: SafeFetchOptions | null };
  private readonly featureOn: (key: string) => boolean | Promise<boolean>;

  constructor(
    private readonly router: McpRouter<any>,
    private readonly dispatcher: Pick<
      ApiRouteDispatcher,
      "flatRoutes" | "dispatchAs" | "getRouteHandlerAndParams"
    >,
    options: McpRegistryOptions = {},
  ) {
    this.files = remoteFileOptions(options.files);
    this.featureOn = options.featureOn ?? featureOn;
    for (const [name, declaration] of Object.entries(router.routes ?? {})) {
      this.plans.set(
        name,
        isNativeDeclaration(declaration)
          ? this.planNative(name, declaration)
          : this.plan(name, declaration as McpRouteDeclaration),
      );
    }
    this.resolveScopes();
  }

  /**
   * The tools `caller` may see, narrowed by `filter`.
   *
   * A local caller sees every declared tool. A remote one sees the tools a
   * scope it carries reaches, as it can call them (see `Plan.remote`): a
   * credential that carries no scope sees nothing, and a tool no scope reaches
   * is never listed remotely. Visibility is checked again by `execute`, so a
   * client naming a tool it was not shown gets what it would for a tool that
   * does not exist.
   */
  list(caller: McpCaller, filter?: McpToolFilter): McpToolDescriptor[] {
    assertCaller(caller);
    if (caller.kind === "local") return this.descriptors(filter);
    const out: McpToolDescriptor[] = [];
    for (const [name, plan] of this.plans) {
      const remote = remoteFor(plan, caller);
      if (!remote || !this.grants(caller.principal, name)) continue;
      if (passes(remote, filter)) out.push(remote);
    }
    return out;
  }

  /**
   * `list`, narrowed to the tools whose `feature` is on for the ambient
   * request (#885): what the remote endpoint's `tools/list` answers. A tool
   * with no `feature` is always in it. Evaluated in the caller's request
   * context, so a feature's `when` sees the signed-in user.
   */
  async available(caller: McpCaller, filter?: McpToolFilter): Promise<McpToolDescriptor[]> {
    const out: McpToolDescriptor[] = [];
    for (const descriptor of this.list(caller, filter)) {
      if (await this.isOn(descriptor)) out.push(descriptor);
    }
    return out;
  }

  /**
   * `available`, with the tools a remote caller's scopes do not reach but that
   * ask for one (`askForScope`, #1540) in their declared place. The caller can
   * see those, and cannot call them: `execute` refuses them as ever. Only for
   * a transport that can ask the client for a scope.
   */
  async offered(caller: McpCaller, filter?: McpToolFilter): Promise<McpToolDescriptor[]> {
    assertCaller(caller);
    if (caller.kind === "local") return await this.available(caller, filter);
    const out: McpToolDescriptor[] = [];
    for (const [name, plan] of this.plans) {
      const remote = remoteFor(plan, caller);
      if (!remote || !passes(remote, filter)) continue;
      const asks = remote.askForScope === true && this.scopesFor(name).length > 0;
      if (!asks && !this.grants(caller.principal, name)) continue;
      if (await this.isOn(remote)) out.push(remote);
    }
    return out;
  }

  /**
   * The same listing without a caller, for a projection built once before any
   * caller exists — `toAgentTools`. It is not per-caller visibility, and a
   * remote listing must go through `list`.
   */
  descriptors(filter?: McpToolFilter): McpToolDescriptor[] {
    const out: McpToolDescriptor[] = [];
    for (const { descriptor } of this.plans.values()) {
      if (passes(descriptor, filter)) out.push(descriptor);
    }
    return out;
  }

  /** The largest file a remote caller may send, in bytes. */
  get maxFileBytes(): number {
    return this.files.maxBytes;
  }

  /**
   * The scopes a remote credential can carry, with what each one is for —
   * what a consent screen lists and the authorization server advertises. The
   * router's `scopes`, or `DEFAULT_MCP_SCOPE` reaching every tool when it
   * declares none.
   */
  scopes(): { name: string; description: string }[] {
    return [...this.scopeTools].map(([name, { description }]) => ({ name, description }));
  }

  /**
   * The scopes that reach the tool `name`: what a client missing all of them
   * has to ask for. Empty for a tool no scope reaches, or none by that name.
   */
  scopesFor(name: string): string[] {
    return [...this.scopeTools].filter(([, { tools }]) => tools.has(name)).map(([scope]) => scope);
  }

  /**
   * Calls the tool `name` as `caller`, and answers the route's JSON.
   *
   * Before dispatching, the router's `credentials` hook, when it has one, is
   * asked for the app's own headers and cookies for this call; they ride
   * beside the access token (see `McpRouter.credentials`). A throw from it is a
   * server failure, logged for the app, like a binder's.
   *
   * `ctx` is the tool context of the agent call, and only files need it:
   * `"input"` files resolve through `ctx.attachments`, the handle already
   * scoped to the caller, and bound files are chosen by a binder given `ctx`.
   * Nothing here reads an attachment any other way — the store has no
   * unscoped lookup, and this must not become one.
   *
   * A remote caller has neither a tool context nor attachments. It is held to
   * the tools its scopes reach, and to `requiresApproval` (see
   * `McpExecuteOptions.approved`): either refusal is an
   * `McpCallRefusedError`, for the transport. Its files arrive in the
   * arguments, as base64 or — when the app allows it — an `https` URL.
   *
   * A 2xx answers its JSON, or its text, cut at `MAX_RESULT_BODY`; a body
   * that is neither — a file a route serves — is described, not shown. A tool
   * whose meta has a `result` or an `output` answers its JSON put through
   * them instead, and is cut after that, not before (see `project`).
   * A 4xx throws an `McpToolError` carrying the route's body, so a validation
   * error reaches the model word for word. Anything else, or a route that
   * throws, throws an `McpToolError` that says only that the server failed.
   * The app gets the reason in its log, and a stack trace or a database
   * message is not something to hand a model that may be steered by whoever
   * wrote the document it is reading.
   */
  async execute(
    caller: McpCaller,
    name: string,
    args: unknown,
    ctx?: ToolContext,
    options: McpExecuteOptions = {},
  ): Promise<unknown> {
    assertCaller(caller);
    const found = this.plans.get(name);
    // Behind a feature that is off for this request (#885). Worded like a tool
    // that does not exist, for a remote caller as its listing leaves it out; a
    // local agent built its tool list once, so its model reads the same
    // sentence as an error it can act on.
    if (found && !(await this.isOn(found.descriptor))) {
      if (caller.kind === "remote") {
        throw new McpCallRefusedError(`There is no tool named "${name}".`, "unknown-tool");
      }
      throw new McpToolError(`There is no tool named "${name}".`, 404);
    }
    if (caller.kind === "remote") {
      // Worded like a tool that does not exist, so a client cannot tell a
      // tool it may not see from one there is none of.
      if (!found?.remote || !this.grants(caller.principal, name)) {
        throw new McpCallRefusedError(`There is no tool named "${name}".`, "unknown-tool");
      }
      // A native tool that decides per call (#944) is held to its own answer
      // in `executeNative`, once the remote context it is asked with exists.
      if (
        found.descriptor.requiresApproval &&
        options.approved !== true &&
        !conditionalApproval(found)
      ) {
        throw new McpCallRefusedError(
          `"${name}" needs the user's approval, and this call does not have it.`,
          "approval-required",
        );
      }
      // Never handed to a remote call, even if a transport passed one: its
      // attachments are scoped to somebody's run, not to this caller.
      ctx = undefined;
    }
    if (!found) {
      throw new Error(`McpRegistry: there is no tool named "${name}".`);
    }
    if (found.kind === "tool") {
      return await this.executeNative(found, caller, args, ctx, options);
    }
    const plan = found;
    const descriptor = caller.kind === "remote" ? remoteFor(plan, caller)! : plan.descriptor;

    const parsed = descriptor.inputSchema.safeParse(args);
    if (parsed.ok === false) {
      throw new McpToolError(`Invalid arguments for "${name}": ${parsed.errors.join(", ")}`);
    }
    const input = parsed.value;

    const call: McpCallContext = {
      caller,
      req: caller.req,
      tool: descriptor,
      input,
      ctx,
      ...approvalStateOf(caller, options),
    };
    const path = await this.fillPath(plan, call);

    // The dispatcher routes `path` afresh and takes the first route that
    // matches it, so a model's "archive-all" for `/products/:id` would reach a
    // `/products/archive-all` declared above it — a route the app never
    // exposed, behind none of this tool's approval or annotations.
    const { path: matched } = this.dispatcher.getRouteHandlerAndParams(
      new Request(`http://gemi.internal/api${path}`),
    );
    if (matched !== descriptor.url) {
      throw new McpToolError(`"${name}" has nothing at ${path}.`, 404);
    }

    let json: Record<string, unknown> = {};
    for (const key of plan.jsonKeys) {
      if (input[key] !== undefined) json[key] = input[key];
    }
    if (plan.body) json = await this.buildBody(plan, json, call);

    let body: FormData | Record<string, unknown> | undefined;
    let query = "";
    if (plan.fileFields.length > 0) {
      body = await this.formData(plan, json, call);
    } else if (descriptor.method === "GET") {
      query = toQuery(json);
    } else if (plan.jsonKeys.length > 0 || plan.body) {
      body = json;
    }

    const credentials = this.router.credentials
      ? await this.bind(plan, "the credentials", () => this.router.credentials!(call))
      : undefined;

    // A remote caller is dispatched as the user its resolver verified, and
    // nothing of its own request's credentials crosses over: its bearer token
    // is for this server's MCP endpoint, and passing it on would be the token
    // passthrough the MCP authorization spec forbids.
    const dispatchOptions: DispatchAsOptions = {
      ...(credentials ? { credentials } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.progress ? { progress: options.progress } : {}),
      // A local call in a turn the server started acts for its user (#1075).
      ...(caller.kind === "local" && userActedFor(caller.req)
        ? { identity: { user: userActedFor(caller.req)! } }
        : {}),
      ...(caller.kind === "remote"
        ? {
            identity: {
              user: caller.principal.user,
              grant: {
                via: caller.principal.via,
                id: caller.principal.id,
                scopes: caller.principal.scopes,
                ...(caller.principal.clientId ? { clientId: caller.principal.clientId } : {}),
                ...(caller.principal.context != null ? { context: caller.principal.context } : {}),
              },
            },
          }
        : {}),
    };

    let response: Response;
    try {
      const target = query ? `${path}?${query}` : path;
      response =
        Object.keys(dispatchOptions).length > 0
          ? await this.dispatcher.dispatchAs(
              caller.req,
              descriptor.method,
              target,
              body,
              dispatchOptions,
            )
          : await this.dispatcher.dispatchAs(caller.req, descriptor.method, target, body);
    } catch (error) {
      // What a client would get as a 500. A handler's throw is logged by the
      // dispatcher too, but dispatchAs's own refusal of the path is not.
      console.error(`[gemi/mcp] Dispatching "${name}" failed:`, error);
      throw new McpToolError(`"${name}" failed on the server.`, 500);
    }
    if (options.task && plan.task && response.ok) {
      // A copy, since the answer is still to be read when there is no task.
      const started = await this.startTask(name, plan.task, call, response.clone());
      if (started) {
        options.task(started);
        return null;
      }
    }
    if (!plan.result && !descriptor.outputSchema) {
      return await readResponse(name, response);
    }
    return await this.project(plan, call, response);
  }

  /**
   * Asks a tool's `task.start` about the call its route has just answered
   * (#1533). Its failures are the app's, like a `result`'s: logged, and the
   * model is told only that the tool failed.
   */
  private async startTask(
    name: string,
    task: McpToolTask,
    call: McpCallContext,
    response: Response,
  ): Promise<McpTaskStarted | null> {
    try {
      const text = await response.text();
      const started: unknown = await task.start(text === "" ? null : JSON.parse(text), call);
      return started === null || started === undefined ? null : checkedStart(started);
    } catch (error) {
      console.error(`[gemi/mcp] "${name}" failed to start its task:`, error);
      throw new McpToolError(`"${name}" failed on the server.`, 500);
    }
  }

  /** Whether any tool may be answered with a task (#1533). */
  get hasTasks(): boolean {
    return [...this.plans.values()].some((plan) => plan.kind === "route" && plan.task !== undefined);
  }

  /** The `task` of the route tool `name`, when it has one (#1533). */
  taskOf(name: string): McpToolTask | undefined {
    const plan = this.plans.get(name);
    return plan?.kind === "route" ? plan.task : undefined;
  }

  /**
   * A finished task's `result`, held to what the tool's own answer is (#1533):
   * its `output` schema, when it has one, and `MAX_RESULT_BODY`. Throws what
   * the model is told when the schema refuses it.
   */
  taskResult(name: string, value: unknown): unknown {
    const schema = this.plans.get(name)?.descriptor.outputSchema;
    if (schema) {
      const parsed = schema.safeParse(value);
      if (parsed.ok === false) {
        console.error(
          `[gemi/mcp] The task of "${name}" finished with what its output schema refuses: ${parsed.errors.join(", ")}`,
        );
        throw new McpToolError(`"${name}" failed on the server.`, 500);
      }
      value = parsed.value;
    }
    return heldToLimit(value);
  }

  private async isOn(descriptor: McpToolDescriptor): Promise<boolean> {
    return descriptor.feature === undefined || (await this.featureOn(descriptor.feature)) === true;
  }

  // --- building ------------------------------------------------------------

  private plan(name: string, declaration: McpRouteDeclaration): Plan {
    if (!TOOL_NAME.test(name)) {
      throw new Error(
        `McpRouter: "${name}" is not a valid tool name. A routes key is the tool's name as a model and an MCP client see it, used verbatim — letters, digits, "_" and "-", at most 64.`,
      );
    }
    const where = `McpRouter: "${name}" (${declaration?.method} ${declaration?.url})`;
    if (!(declaration instanceof Object) || declaration.__internal_brand !== "McpRoute") {
      throw new Error(
        `McpRouter: "${name}" is not a route or a tool. Declare it with this.fromApiRoute(...) or this.fromTool(...).`,
      );
    }
    const { method, url, meta } = declaration;
    if (meta.feature !== undefined && (typeof meta.feature !== "string" || meta.feature === "")) {
      throw new Error(`${where}: feature must be a feature key from app/features.`);
    }
    checkApprovalMessage(where, meta.approvalMessage, meta.requiresApproval === true);
    checkApprovalUnavailable(where, meta.approvalUnavailable, meta.requiresApproval === true);
    checkApprovalCheckbox(where, meta.approvalCheckbox, meta.requiresApproval === true);
    checkTask(where, meta.task);
    checkAskForScope(where, meta.askForScope);
    if (url.startsWith("/__gemi__")) {
      throw new Error(`${where} is a framework route, not an app route.`);
    }

    const entry = this.dispatcher.flatRoutes[url]?.[method];
    if (!entry) {
      throw new Error(
        `${where} names no route of this app. Expose a route by the path and verb it is mounted at.`,
      );
    }

    // Mirrors the compile-time check, for a router written in JavaScript or
    // behind a cast: a param left undeclared would otherwise be the model's.
    const params: PathParam[] = [...url.matchAll(PATH_PARAM)].map(([, param, modifier]) => ({
      name: param,
      modifier,
    }));
    const declared = meta.params ?? {};
    for (const param of params) {
      if (!(param.name in declared)) {
        throw new Error(
          `${where}: the path param "${param.name}" must be bound or declared "input".`,
        );
      }
    }
    for (const [key, binder] of Object.entries(declared)) {
      if (!params.some((param) => param.name === key)) {
        throw new Error(`${where}: "${key}" in params is not a param of the url.`);
      }
      if (isModelParam(binder)) {
        assertModelParam(where, `params.${key}`, binder);
      } else {
        assertBinder(where, `params.${key}`, binder);
      }
    }

    let jsonKeys: string[] = [];
    let base: JSONSchema | undefined;
    if (meta.input) {
      base = meta.input.toJSONSchema();
      if (base.type !== "object" || !base.properties) {
        throw new Error(
          `${where}: input must be an s.object(...), the fields of the request body.`,
        );
      }
      jsonKeys = Object.keys(base.properties);
    }

    // Fields only the tool reads (#1501): in the input schema, never sent.
    let toolBase: JSONSchema | undefined;
    let toolKeys: string[] = [];
    if (meta.toolInput !== undefined) {
      if (typeof meta.toolInput?.toJSONSchema !== "function") {
        throw new Error(`${where}: toolInput must be an s.object(...), the fields only the tool reads.`);
      }
      toolBase = meta.toolInput.toJSONSchema();
      if (toolBase.type !== "object" || !toolBase.properties) {
        throw new Error(`${where}: toolInput must be an s.object(...), the fields only the tool reads.`);
      }
      toolKeys = Object.keys(toolBase.properties);
    }

    const fileFields: FileField[] = Object.entries(meta.files ?? {}).map(([field, binder]) => {
      const optional = isOptionalFile(binder);
      const declared = optional ? binder.binder : binder;
      assertBinder(where, optional ? `files.${field}'s optionalFile` : `files.${field}`, declared);
      return { name: field, binder: declared, optional };
    });
    if (meta.result !== undefined && typeof meta.result !== "function") {
      throw new Error(`${where}: result must be a function.`);
    }
    if (
      meta.body !== undefined &&
      (typeof meta.body !== "object" || meta.body === null || Array.isArray(meta.body))
    ) {
      throw new Error(
        `${where}: body must be an object of the fields the server fills, each a value or a function.`,
      );
    }
    const bodyKeys = meta.body === undefined ? [] : Object.keys(meta.body);
    if (meta.output !== undefined && typeof meta.output?.safeParse !== "function") {
      throw new Error(`${where}: output must be a schema, built with s.`);
    }
    if (meta.title !== undefined && (typeof meta.title !== "string" || meta.title === "")) {
      throw new Error(`${where}: title must be a non-empty string.`);
    }
    const annotations = annotationsFor(where, method, meta.annotations);
    const _meta = toolMetaFor(where, meta._meta);
    if (fileFields.length > 0 && method === "GET") {
      throw new Error(`${where}: a GET has no body to carry a file.`);
    }

    const extras: Record<string, AnySchema> = {};
    // Two params, or a param and a file, can name the same input key only by
    // a `this.param` `as`; the model could send one value for both.
    const addExtra = (key: string, schema: AnySchema) => {
      if (key in extras) {
        throw new Error(
          `${where}: "${key}" is the input key of two params or files, and the model can only send one.`,
        );
      }
      extras[key] = schema;
    };
    const paramBinders = new Map<string, McpParamBinder>();
    const modelParams = new Map<string, { key: string; param: McpModelParam<any, any> }>();
    for (const param of params) {
      const binder = declared[param.name];
      if (binder === "input") {
        const field = s.string().describe(`The ":${param.name}" segment of the url.`);
        addExtra(
          param.name,
          param.modifier === "?" || param.modifier === "*" ? field.optional() : field,
        );
      } else if (isModelParam(binder)) {
        const key = binder.as ?? param.name;
        addExtra(key, binder.input);
        modelParams.set(param.name, { key, param: binder });
      } else {
        paramBinders.set(param.name, binder);
      }
    }
    // A remote caller sends what a local one sends, except for its files: it
    // has no attachments to name, so it sends the file itself.
    const remoteFiles: Record<string, AnySchema> = {};
    for (const file of fileFields) {
      if (file.binder === "input") {
        const id = s.string();
        addExtra(
          file.name,
          (file.optional ? id.optional() : id).describe(
            file.optional
              ? "The id of an attachment the user uploaded or a tool produced (gemi_att_…), whose file is sent as this field, or null to send none."
              : "The id of an attachment the user uploaded or a tool produced (gemi_att_…), whose file is sent as this field.",
          ),
        );
        remoteFiles[file.name] = this.remoteFileSchema(file.optional);
      }
    }
    // A bound file is not the model's, but it shares the form with the input,
    // so it collides all the same.
    const formKeys = [...Object.keys(extras), ...fileFields.map((file) => file.name)];
    for (const key of new Set(formKeys)) {
      if (jsonKeys.includes(key)) {
        throw new Error(
          `${where}: "${key}" is both an input field and a param or file, and the model can only send one.`,
        );
      }
    }
    // A tool-only field is neither the route's nor a param's: one key, one owner.
    for (const key of toolKeys) {
      if (jsonKeys.includes(key)) {
        throw new Error(`${where}: "${key}" is both a toolInput field and one of input's, and the model can only send one.`);
      }
      if (key in extras || fileFields.some((file) => file.name === key)) {
        throw new Error(`${where}: "${key}" is both a toolInput field and a param or file, and the model can only send one.`);
      }
      if (bodyKeys.includes(key)) {
        throw new Error(`${where}: "${key}" is both a toolInput field and a body field the server fills.`);
      }
    }
    // A field the server fills is not the model's: it may not also be asked
    // for, or share a name with a file the form carries.
    for (const key of bodyKeys) {
      if (jsonKeys.includes(key)) {
        throw new Error(
          `${where}: "${key}" is both a body field the server fills and one of the model's input fields.`,
        );
      }
      if (fileFields.some((file) => file.name === key)) {
        throw new Error(`${where}: "${key}" is a file field, set through files, not body.`);
      }
    }

    const descriptor: McpRouteToolDescriptor = Object.freeze({
      kind: "route" as const,
      name,
      description: meta.description,
      method,
      url,
      inputSchema: combineSchemas(inputsOf(meta, base, toolBase), s.object(extras)),
      ...(meta.output ? { outputSchema: meta.output } : {}),
      ...(meta.title ? { title: meta.title } : {}),
      annotations,
      ...(_meta ? { _meta } : {}),
      tags: Object.freeze([...(meta.tags ?? [])]),
      requiresApproval: meta.requiresApproval === true,
      ...(meta.askForScope ? { askForScope: true as const } : {}),
      ...(meta.feature !== undefined ? { feature: meta.feature } : {}),
      ...(entry.source ? { source: entry.source } : {}),
    });
    // A bound file needs the run's tool context, which a remote call has not
    // got. An optional one is simply not sent; a required one keeps the tool
    // local.
    const remotelyCallable = fileFields.every((file) => file.binder === "input" || file.optional);
    const optionalFiles = new Set(fileFields.filter((file) => file.optional).map((file) => file.name));
    const remoteWith = (files: Record<string, AnySchema>) =>
      Object.freeze({
        ...descriptor,
        inputSchema: combineSchemas(
          inputsOf(meta, base, toolBase),
          s.object(withoutKeys(extras, Object.keys(files))),
          files,
          optionalFiles,
        ),
      });
    const remote = !remotelyCallable ? null : fileFields.length === 0 ? descriptor : remoteWith(remoteFiles);
    // The "input" files a ChatGPT client sends as its own file object (#1499).
    const openAiFields = openAiFileParams(_meta).filter((field) => field in remoteFiles);
    const remoteOpenAi =
      remote === null || openAiFields.length === 0
        ? remote
        : remoteWith(
            Object.fromEntries(
              Object.entries(remoteFiles).map(([field, schema]) => [
                field,
                openAiFields.includes(field) ? openAiFileSchema(optionalFiles.has(field), schema) : schema,
              ]),
            ),
          );

    return {
      kind: "route",
      descriptor,
      remote,
      remoteOpenAi,
      params,
      paramBinders,
      modelParams,
      fileFields,
      jsonKeys,
      ...(bodyKeys.length > 0 ? { body: meta.body } : {}),
      ...(meta.result ? { result: meta.result } : {}),
      ...(meta.approvalMessage ? { approvalMessage: meta.approvalMessage } : {}),
      ...(meta.approvalUnavailable ? { approvalUnavailable: meta.approvalUnavailable } : {}),
      ...(meta.approvalCheckbox ? { approvalCheckbox: true as const } : {}),
      ...(meta.task ? { task: meta.task } : {}),
    };
  }

  /**
   * What a remote caller sends for a file field: `{ name, mimeType, data }`,
   * or `{ name, mimeType, url }` when the app fetches URLs.
   *
   * Built by hand, as `combineSchemas` is, rather than with `s`: `s` writes
   * the strict structured-output form, where an optional field is a required
   * one that may be `null`, and an MCP client validating its arguments
   * against that would demand `data` and `url` both. Exactly one of the two is
   * checked when the file is read (`remoteFile`), where the refusal can say
   * so.
   *
   * An optional field (#1491) also takes `null`, which sends no file; it is
   * left out of the tool's `required` by `combineSchemas`.
   */
  private remoteFileSchema(optional = false): AnySchema {
    const { maxBytes, fetch } = this.files;
    // `contentEncoding` and `format` are JSON Schema 2020-12 keywords the
    // builder's own type does not name; they are hints for the client.
    const properties: Record<string, JSONSchema & Record<string, unknown>> = {
      name: { type: "string", description: "The file's name, like report.pdf." },
      mimeType: { type: "string", description: "The file's media type, like application/pdf." },
      data: {
        type: "string",
        contentEncoding: "base64",
        description: `The file's bytes, base64-encoded (RFC 4648, standard alphabet). At most ${maxBytes} bytes decoded.`,
      },
    };
    if (fetch) {
      properties.url = {
        type: "string",
        format: "uri",
        description: "An https URL the server downloads the file from, instead of data.",
      };
    }
    const described = fetch
      ? "A file, sent as base64 in data or fetched from url: exactly one of the two."
      : "A file, sent as base64 in data.";
    const json: JSONSchema = {
      // `required` and `additionalProperties` constrain only an object, so a
      // `null` passes them.
      type: (optional ? ["object", "null"] : "object") as JSONSchema["type"],
      description: optional ? `${described} Optional: null or left out sends none.` : described,
      properties,
      required: ["name", "mimeType"],
      additionalProperties: false,
    };
    const keys = Object.keys(properties);
    const safeParse = (value: unknown) => {
      if (optional && (value === null || value === undefined)) {
        return { ok: true as const, value: undefined };
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return { ok: false as const, errors: ["a file must be an object"] };
      }
      const errors: string[] = [];
      const out: Record<string, string> = {};
      for (const key of Object.keys(value)) {
        if (!keys.includes(key)) errors.push(`a file has no field "${key}"`);
      }
      for (const key of keys) {
        const field = (value as Record<string, unknown>)[key];
        if (field === undefined || field === null) {
          if (key === "name" || key === "mimeType") errors.push(`a file needs "${key}"`);
          continue;
        }
        if (typeof field !== "string") errors.push(`a file's "${key}" must be a string`);
        else out[key] = field;
      }
      return errors.length > 0 ? { ok: false as const, errors } : { ok: true as const, value: out };
    };
    return {
      toJSONSchema: () => json,
      safeParse,
      parse(value: unknown) {
        const result = safeParse(value);
        if (result.ok === false) throw new Error(result.errors.join(", "));
        return result.value;
      },
    } as unknown as AnySchema;
  }

  /**
   * A native tool (#759), checked as a route is: at boot, with a sentence
   * naming the tool, so a tool the registry cannot list or run fails here
   * rather than on the first call.
   */
  private planNative(name: string, declaration: McpToolDeclaration<any, any, any, any>): NativePlan {
    if (!TOOL_NAME.test(name)) {
      throw new Error(
        `McpRouter: "${name}" is not a valid tool name. A routes key is the tool's name as a model and an MCP client see it, used verbatim — letters, digits, "_" and "-", at most 64.`,
      );
    }
    const where = `McpRouter: "${name}" (a native tool)`;
    const { tool, meta = {} } = declaration;
    if (!(tool instanceof Object) || typeof tool.name !== "string") {
      throw new Error(`${where} is not an AgentTool. Pass one built with AgentTool.create(...).`);
    }
    if (tool.answeredBy === "client" || typeof tool.execute !== "function") {
      throw new Error(
        `${where}: "${tool.name}" is answered by the client, and only a tool the server runs can be called through the registry.`,
      );
    }
    if (typeof tool.inputSchema === "function") {
      throw new Error(
        `${where}: "${tool.name}" resolves its input schema per run, and the registry lists one schema to every caller. Give it a fixed inputSchema.`,
      );
    }
    if (typeof tool.inputSchema?.safeParse !== "function") {
      throw new Error(`${where}: its inputSchema must be a schema, built with s.`);
    }
    if (typeof meta !== "object" || meta === null) {
      throw new Error(`${where}: the meta must be an object.`);
    }
    if (
      meta.description !== undefined &&
      (typeof meta.description !== "string" || meta.description.trim() === "")
    ) {
      throw new Error(`${where}: description must be a non-empty string.`);
    }
    if (meta.title !== undefined && (typeof meta.title !== "string" || meta.title === "")) {
      throw new Error(`${where}: title must be a non-empty string.`);
    }
    if (meta.tags !== undefined && (!Array.isArray(meta.tags) || meta.tags.some((tag) => typeof tag !== "string"))) {
      throw new Error(`${where}: tags must be an array of strings.`);
    }
    if (meta.requiresApproval === false && tool.requiresApproval) {
      throw new Error(
        `${where}: "${tool.name}" requires approval, and requiresApproval: false would run it without asking. Leave it out, or register a tool that does not ask.`,
      );
    }
    checkApprovalMessage(
      where,
      meta.approvalMessage,
      tool.requiresApproval || meta.requiresApproval === true,
    );
    checkApprovalUnavailable(
      where,
      meta.approvalUnavailable,
      tool.requiresApproval || meta.requiresApproval === true,
    );
    checkApprovalCheckbox(
      where,
      meta.approvalCheckbox,
      tool.requiresApproval || meta.requiresApproval === true,
    );
    checkAskForScope(where, meta.askForScope);
    const remote = meta.remote;
    if (remote !== undefined) {
      if (typeof remote !== "object" || remote === null || typeof remote.context !== "function") {
        throw new Error(
          `${where}: remote must be { context(call) }, building the AgentContext a remote call runs with.`,
        );
      }
      if (remote.progress !== undefined && typeof remote.progress !== "function") {
        throw new Error(`${where}: remote.progress must be a function.`);
      }
    }
    const _meta = toolMetaFor(where, meta._meta);
    const description = meta.description ?? tool.description;
    if (typeof description !== "string" || description.trim() === "") {
      throw new Error(`${where} needs a description: the tool's own, or the meta's.`);
    }

    const descriptor: McpNativeToolDescriptor = Object.freeze({
      kind: "tool" as const,
      name,
      description,
      inputSchema: tool.inputSchema as Schema<Record<string, unknown>>,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema as AnySchema } : {}),
      ...(meta.title ? { title: meta.title } : {}),
      annotations: annotationsFor(where, undefined, meta.annotations),
      ...(_meta ? { _meta } : {}),
      tags: Object.freeze([...(meta.tags ?? [])]),
      requiresApproval: tool.requiresApproval || meta.requiresApproval === true,
      ...(meta.askForScope ? { askForScope: true as const } : {}),
    });
    return { kind: "tool", descriptor, remote: remote ? descriptor : null, tool, meta };
  }

  /**
   * Whether a remote caller's call of `name` with `args` must ask the user
   * first (#944): the descriptor's `requiresApproval`, unless the tool is a
   * native one whose `requiresApproval` is a function, which is then asked
   * with the call's parsed input and a context built by the meta's
   * `remote.context`, as `execute` would build it. Fails closed: invalid
   * arguments, a context that cannot be built and a function that throws all
   * answer `true`.
   *
   * The transport asks this before eliciting, and `execute` asks the function
   * again unless the call is `approved`, so a transport that skipped this
   * cannot run a call the function would have asked about.
   */
  async approvalRequired(
    caller: McpCaller,
    name: string,
    args: unknown,
    options: { signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const found = this.plans.get(name);
    if (!found) return true;
    if (!conditionalApproval(found)) return found.descriptor.requiresApproval;
    const plan = found as NativePlan;
    if (caller.kind !== "remote" || !plan.meta.remote) return true;
    const parsed = plan.descriptor.inputSchema.safeParse(args);
    if (parsed.ok === false) return true;
    const call: McpCallContext = { caller, req: caller.req, tool: plan.descriptor, input: parsed.value };
    let context: ToolContext["context"];
    try {
      context = await this.bind(plan, "the remote context", () => plan.meta.remote!.context(call));
    } catch {
      return true;
    }
    if (typeof context !== "object" || context === null) return true;
    const signal = options.signal ?? new AbortController().signal;
    return asksApproval(plan, parsed.value, approvalContext(remoteToolContext(plan, context, signal, [])));
  }

  /**
   * The question a remote caller's user is asked before `name` runs with
   * `args` (#1509): what the meta's `approvalMessage` answers for the call,
   * or `undefined` when the tool has none (the transport then writes its own).
   * Its `state` (#1542), when it has one, is a JSON copy.
   *
   * Throws an `McpApprovalMessageError` when it cannot be answered: the
   * arguments do not parse, the function throws, it answers something other
   * than a non-empty string, or its `state` is not JSON of at most 1 KB. The
   * transport then refuses the call rather than ask a question the app did not
   * write.
   */
  async approvalMessage(
    caller: McpCaller,
    name: string,
    args: unknown,
  ): Promise<{ message: string; state?: unknown } | null | undefined> {
    const found = this.plans.get(name);
    const write = found?.kind === "route" ? found.approvalMessage : found?.meta.approvalMessage;
    if (!found || !write) return undefined;
    // As this caller is listed the tool: a remote file is an object, not an attachment id.
    const tool = remoteFor(found, caller) ?? found.descriptor;
    const parsed = tool.inputSchema.safeParse(args);
    if (parsed.ok === false) throw new McpApprovalMessageError(name, parsed.errors.join(", "));
    const call: McpCallContext = { caller, req: caller.req, tool, input: parsed.value };
    let question: unknown;
    try {
      question = await write(parsed.value, call);
    } catch (error) {
      throw new McpApprovalMessageError(name, error);
    }
    // `null`: this call needs no question (#1515).
    if (question === null) return null;
    const { message, state }: { message?: unknown; state?: unknown } = isObject(question)
      ? question
      : { message: question };
    if (typeof message !== "string" || message.trim() === "") {
      throw new McpApprovalMessageError(
        name,
        `it answered ${JSON.stringify(message)}, not a non-empty string or null`,
      );
    }
    if (state === undefined) return { message };
    let json: string | undefined;
    try {
      json = JSON.stringify(state);
    } catch (error) {
      throw new McpApprovalMessageError(name, error);
    }
    if (json === undefined) throw new McpApprovalMessageError(name, "its state is not JSON");
    const size = Buffer.byteLength(json);
    if (size > MAX_APPROVAL_STATE) {
      throw new McpApprovalMessageError(
        name,
        `its state is ${size} bytes of JSON, and the most is ${MAX_APPROVAL_STATE}`,
      );
    }
    // A copy, so a call reads the same value whichever way the client was asked.
    return { message, state: JSON.parse(json) };
  }

  /**
   * What a remote call does when its client cannot be asked to approve it
   * (#1515): the meta's `approvalUnavailable`. `"refuse"` is the default;
   * `"run"` runs the call without a question; `"ask-app"` is a function, which
   * `answerUnasked` calls to decide (#1526).
   */
  approvalFallback(name: string): "refuse" | "run" | "ask-app" {
    const value = approvalUnavailableOf(this.plans.get(name));
    if (typeof value === "function") return "ask-app";
    return value === "run" ? "run" : "refuse";
  }

  /** Whether a remote approval of `name` also needs a box ticked (#1548): the meta's `approvalCheckbox`. */
  approvalCheckbox(name: string): boolean {
    const plan = this.plans.get(name);
    return (plan?.kind === "route" ? plan.approvalCheckbox : plan?.meta.approvalCheckbox) === true;
  }

  /**
   * What the meta's `approvalUnavailable` function decides for a call whose
   * client cannot be asked (#1526): `"run"`, or the answer to send in the
   * route's place. The answer's `result` is held to what a route's is: parsed
   * by the output schema when there is one, and cut at `MAX_RESULT_BODY`.
   *
   * An `McpToolError` or a `ToolRefusal` the function throws is the app
   * refusing the call, and is thrown as one (see `isMcpRefusal`). Any other
   * failure, an answer that is neither form included, is an
   * `McpApprovalUnavailableError`: the call must not run.
   */
  async answerUnasked(caller: McpCaller, name: string, args: unknown): Promise<McpUnaskedAnswer> {
    const found = this.plans.get(name);
    const decide = approvalUnavailableOf(found);
    if (!found || typeof decide !== "function") {
      throw new Error(`McpRegistry: "${name}" has no approvalUnavailable function.`);
    }
    const failed = (cause: unknown) => new McpApprovalUnavailableError(name, cause);
    const tool = remoteFor(found, caller) ?? found.descriptor;
    const parsed = tool.inputSchema.safeParse(args);
    if (parsed.ok === false) throw failed(parsed.errors.join(", "));
    const call: McpUnaskedCall = {
      caller,
      req: caller.req,
      tool,
      input: parsed.value,
      ...(caller.kind === "remote" && caller.client ? { client: caller.client } : {}),
    };
    let answer: unknown;
    try {
      answer = await decide(parsed.value, call);
    } catch (error) {
      if (error instanceof ToolRefusal) throw refusalOf(error);
      if (error instanceof McpToolError) throw asRefusal(error);
      throw failed(error);
    }
    if (answer === "run") return "run";
    if (!isObject(answer) || !("result" in answer)) {
      throw failed('it answered neither "run" nor { result }');
    }
    const _meta = answer._meta ?? {};
    if (!isObject(_meta)) throw failed("its _meta is not an object");
    let result = answer.result;
    if (tool.outputSchema) {
      const checked = tool.outputSchema.safeParse(result);
      if (checked.ok === false) {
        throw failed(`its result is not what the output schema describes: ${checked.errors.join(", ")}`);
      }
      result = checked.value;
    }
    return { result: heldToLimit(result), _meta };
  }

  /**
   * The native tool `name`'s approval as an in-process agent sees it: the
   * meta's `requiresApproval: true` asks always, else the tool's own,
   * function form included (#944).
   *
   * @internal For `toAgentTools`.
   */
  nativeApproval(name: string): ToolApproval<any> {
    const plan = this.plans.get(name);
    if (plan?.kind !== "tool") {
      throw new Error(`McpRegistry: there is no native tool named "${name}".`);
    }
    return conditionalApproval(plan) ?? plan.descriptor.requiresApproval;
  }

  /**
   * The `AgentTool` registered as the native tool `name`.
   *
   * @internal For `toAgentTools`, which carries its `timeoutMs` and `async`.
   */
  nativeTool(name: string): AnyAgentTool {
    const plan = this.plans.get(name);
    if (plan?.kind !== "tool") {
      throw new Error(`McpRegistry: there is no native tool named "${name}".`);
    }
    return plan.tool;
  }

  /**
   * Starts a native tool for a local caller, and answers what its `execute`
   * returns — a promise or a generator, untouched — so `toAgentTools` hands
   * the agent loop exactly what the tool would have, its yields and its job
   * handle included.
   *
   * Without a caller — a run that was not started inside a request — the tool
   * runs as the agent would run it directly, and `mcpCallOf` answers
   * `undefined` inside it.
   *
   * @internal For `toAgentTools`. App code calls `execute`.
   */
  startNative(
    caller: McpCaller | undefined,
    name: string,
    args: unknown,
    ctx: ToolContext,
  ): ReturnType<NonNullable<AnyAgentTool["execute"]>> {
    const plan = this.plans.get(name);
    if (plan?.kind !== "tool") {
      throw new Error(`McpRegistry: there is no native tool named "${name}".`);
    }
    if (caller === undefined) return plan.tool.execute!(args, ctx);
    assertCaller(caller);
    if (caller.kind !== "local") {
      throw new Error("McpRegistry: startNative is for a local caller. A remote call goes through execute().");
    }
    const parsed = plan.descriptor.inputSchema.safeParse(args);
    if (parsed.ok === false) {
      throw new McpToolError(`Invalid arguments for "${name}": ${parsed.errors.join(", ")}`);
    }
    return this.runNative(plan, { caller, req: caller.req, tool: plan.descriptor, input: parsed.value }, ctx);
  }

  /** Hands the tool a context of its own, keyed to the call, and starts it. */
  private runNative(plan: NativePlan, call: McpCallContext, ctx: ToolContext) {
    // A copy, so the entry is this call's even when a composite tool runs
    // another native tool with the same `ctx`. Every member is a value or a
    // closure, so the copy behaves as the original.
    const own: ToolContext = { ...ctx };
    nativeCalls.set(own, { ...call, ctx: own });
    return plan.tool.execute!(call.input, own);
  }

  /**
   * `execute` for a native tool. Local: run with the caller's `ctx`, its
   * yields reported to `options.progress`. Remote: the meta's `remote` builds
   * the context, and the answer is held to what a route's is — parsed by the
   * output schema when there is one, cut at `MAX_RESULT_BODY` — and every
   * failure but a `ToolError` is the server's, logged.
   */
  private async executeNative(
    plan: NativePlan,
    caller: McpCaller,
    args: unknown,
    ctx: ToolContext | undefined,
    options: McpExecuteOptions,
  ): Promise<unknown> {
    const { name } = plan.descriptor;
    const parsed = plan.descriptor.inputSchema.safeParse(args);
    if (parsed.ok === false) {
      throw new McpToolError(`Invalid arguments for "${name}": ${parsed.errors.join(", ")}`);
    }
    const call: McpCallContext = {
      caller,
      req: caller.req,
      tool: plan.descriptor,
      input: parsed.value,
      ...approvalStateOf(caller, options),
    };
    const report = (value: unknown, n: number) => {
      if (!options.progress) return;
      let update: ProgressUpdate | undefined;
      try {
        update = plan.meta.remote?.progress
          ? plan.meta.remote.progress(value, n)
          : progressOf(value, n);
      } catch (error) {
        console.error(`[gemi/mcp] The progress mapping of "${name}" failed:`, error);
        return;
      }
      if (update) options.progress(update);
    };

    if (caller.kind === "local") {
      if (!ctx) {
        throw new Error(
          `McpRegistry: "${name}" is a native tool, which runs with the tool context of an agent call, and none was passed to execute().`,
        );
      }
      const output = await drain(this.runNative(plan, { ...call, ctx }, ctx), report);
      // A returned refusal (#1474) is not an answer: thrown, so a caller that
      // is an agent's tool records it as the refusal it is, and any other
      // caller gets an error rather than a value that reads as success.
      if (output instanceof ToolRefusal) throw output;
      return output;
    }

    const remote = plan.meta.remote!;
    const context = await this.bind(plan, "the remote context", () => remote.context(call));
    if (typeof context !== "object" || context === null) {
      console.error(`[gemi/mcp] The remote context of "${name}" is not an object:`, context);
      throw new McpToolError(`"${name}" failed on the server.`, 500);
    }
    const timeoutMs = plan.tool.timeoutMs;
    const signals = [
      ...(options.signal ? [options.signal] : []),
      ...(timeoutMs !== undefined ? [AbortSignal.timeout(timeoutMs)] : []),
    ];
    const signal =
      signals.length === 0
        ? new AbortController().signal
        : signals.length === 1
          ? signals[0]
          : AbortSignal.any(signals);
    const shown: Promise<McpImageContent>[] = [];
    const remoteCtx = remoteToolContext(plan, context, signal, shown);
    if (
      !options.approved &&
      conditionalApproval(plan) &&
      (await asksApproval(plan, call.input, approvalContext(remoteCtx)))
    ) {
      throw new McpCallRefusedError(
        `"${name}" needs the user's approval, and this call does not have it.`,
        "approval-required",
      );
    }

    let output: unknown;
    try {
      output = await drain(this.runNative(plan, { ...call, ctx: remoteCtx }, remoteCtx), report, signal);
    } catch (error) {
      if (signal.aborted && error === signal.reason) {
        if (options.signal?.aborted) {
          throw new McpToolError(`"${name}" was cancelled.`, 499);
        }
        throw new McpToolError(`"${name}" did not finish within ${timeoutMs} ms.`, 504);
      }
      if (error instanceof McpToolError) throw error;
      if (error instanceof ToolRefusal) throw refusalOf(error);
      if (error instanceof ToolError || error instanceof McpCallRefusedError) {
        // The tool's own refusal, for the model to read and correct — or a
        // route it composes that this caller cannot reach.
        throw new McpToolError(error.message);
      }
      console.error(`[gemi/mcp] "${name}" failed for a remote caller:`, error);
      throw new McpToolError(`"${name}" failed on the server.`, 500);
    }

    // A returned refusal (#1474) reaches the remote model as the tool's
    // error, as a thrown one does, never as a result: its message is not
    // enumerable, so serialised it would read as an empty success. Its code
    // is the refusal's reason for `onCall` (#1486).
    if (output instanceof ToolRefusal) throw refusalOf(output);

    const failed = (why: string) => {
      console.error(`[gemi/mcp] "${name}" ${why}`);
      return new McpToolError(`"${name}" failed on the server.`, 500);
    };
    if (isJobHandle(output)) {
      throw failed("answered a job handle, and a remote call has no background jobs.");
    }
    let images: McpImageContent[];
    try {
      images = await Promise.all(shown);
    } catch (error) {
      throw failed(`could not read an image it showed: ${error}`);
    }
    let value = output;
    if (plan.descriptor.outputSchema) {
      const checked = plan.descriptor.outputSchema.safeParse(value);
      if (checked.ok === false) {
        throw failed(`answered what its output schema refuses: ${checked.errors.join(", ")}`);
      }
      value = checked.value;
    }
    for (const image of images) options.images?.(image);
    return heldToLimit(value);
  }

  // --- calling -------------------------------------------------------------

  private async fillPath(plan: Plan, call: McpCallContext): Promise<string> {
    const { input, req } = call;
    let path = plan.descriptor.url;
    for (const param of plan.params) {
      const binder = plan.paramBinders.get(param.name);
      const modelParam = plan.modelParams.get(param.name);
      let value: unknown;
      if (binder || modelParam) {
        value = modelParam
          ? await this.bind(
              plan,
              `the param "${param.name}"`,
              () => modelParam.param.bind(input[modelParam.key], req, call),
              { refusals: true },
            )
          : await this.bind(plan, `the param "${param.name}"`, () => binder!(req, call), {
              appRefusals: true,
            });
        if (value === undefined || value === null || value === "") {
          console.error(
            `[gemi/mcp] The ${modelParam ? "resolver" : "binder"} for "${param.name}" of "${plan.descriptor.name}" returned ${JSON.stringify(value)}.`,
          );
          throw new McpToolError(`"${plan.descriptor.name}" failed on the server.`, 500);
        }
      } else {
        value = input[param.name];
      }

      const token = `:${param.name}${param.modifier}`;
      if (value === undefined || value === null || value === "") {
        if (param.modifier !== "?" && param.modifier !== "*") {
          throw new McpToolError(`"${param.name}" of "${plan.descriptor.name}" must not be empty.`);
        }
        path = path.replace(`/${token}`, "");
        continue;
      }
      path = path.replace(token, encodeSegment(plan.descriptor.name, param, String(value)));
    }
    return path;
  }

  private async formData(
    plan: Plan,
    json: Record<string, unknown>,
    call: McpCallContext,
  ): Promise<FormData> {
    const { input, ctx } = call;
    const name = plan.descriptor.name;
    if (call.caller.kind === "remote") {
      const form = new FormData();
      for (const [key, value] of Object.entries(json)) {
        appendField(form, key, value);
      }
      for (const field of plan.fileFields) {
        // An optional bound file has no binder to run remotely: never sent.
        if (field.binder !== "input") continue;
        const value = input[field.name];
        if (field.optional && (value === undefined || value === null)) continue;
        form.append(field.name, await this.remoteFile(name, field.name, value));
      }
      return form;
    }
    if (!ctx) {
      throw new Error(
        `McpRegistry: "${name}" sends a file, which is resolved through the tool context's attachments, and none was passed to execute().`,
      );
    }
    const form = new FormData();
    for (const [key, value] of Object.entries(json)) {
      appendField(form, key, value);
    }
    for (const field of plan.fileFields) {
      const id =
        field.binder === "input"
          ? (input[field.name] as string)
          : await this.bind(plan, `the file "${field.name}"`, () =>
              (field.binder as McpFileBinder)(ctx, call),
            );
      // The route goes without it: nothing named, nothing sent.
      if (field.optional && (id === undefined || id === null)) continue;
      if (typeof id !== "string" || id === "") {
        throw new McpToolError(
          `"${name}" needs a file for "${field.name}", and this turn has none. Ask the user to attach one.`,
        );
      }
      // Scoped to the caller: someone else's id is a not-found, worded like an
      // invented one, and that error is what the model reads.
      form.append(field.name, await ctx.attachments.file(id));
    }
    return form;
  }

  /**
   * A remote caller's file argument, as a `File`: its base64 `data` decoded,
   * or its `url` fetched through `safeFetch` when the app allows that. Every
   * refusal is the model's to read and correct — a file too large, data that
   * is not base64, a URL that is not `https` or not reachable — since it is
   * about what the model sent, not about the server.
   */
  private async remoteFile(tool: string, field: string, value: unknown): Promise<File> {
    const refuse = (why: string) =>
      new McpToolError(`"${field}" of "${tool}" ${why}`, 400);
    if (isObject(value) && typeof value.download_url === "string") {
      return await this.openAiFile(value as OpenAiFile, refuse);
    }
    const file = value as { name: string; mimeType: string; data?: string; url?: string };
    const { maxBytes, fetch: fetchOptions } = this.files;
    if (!isSafeFileName(file.name)) {
      throw refuse("needs a name of 1 to 255 characters, without control characters or slashes.");
    }
    if (!MEDIA_TYPE.test(file.mimeType)) {
      throw refuse(`has a mimeType that is not a media type: "${file.mimeType.slice(0, 100)}".`);
    }
    const hasData = typeof file.data === "string";
    const hasUrl = typeof file.url === "string";
    if (hasData === hasUrl) {
      throw refuse(
        fetchOptions ? "needs exactly one of data or url." : "needs its bytes, base64, in data.",
      );
    }
    if (hasData) {
      const data = file.data!.replace(/\s+/g, "");
      // Checked before decoding, so an oversized argument is never turned
      // into a buffer. `Buffer.from(…, "base64")` skips what it cannot read
      // rather than failing, so the alphabet is checked first too.
      if (Math.floor((data.length * 3) / 4) - padding(data) > maxBytes) {
        throw refuse(`is larger than the ${maxBytes} bytes a file may be.`);
      }
      if (data.length % 4 !== 0 || !BASE64.test(data)) {
        throw refuse("has data that is not base64 (RFC 4648, standard alphabet, padded).");
      }
      return new File([Buffer.from(data, "base64")], file.name, { type: file.mimeType });
    }
    if (!fetchOptions) {
      throw refuse("cannot be fetched from a URL here. Send its bytes, base64, in data.");
    }
    let url: URL;
    try {
      url = new URL(file.url!);
    } catch {
      throw refuse("has a url that is not a URL.");
    }
    if (url.protocol !== "https:") {
      throw refuse("can only be fetched from an https URL.");
    }
    try {
      const response = await safeFetch(url.href, {
        ...fetchOptions,
        maxSize: Math.min(fetchOptions.maxSize ?? maxBytes, maxBytes),
        redirect: "follow",
      });
      if (!response.ok) {
        throw refuse(`could not be fetched: ${url.host} answered ${response.status}.`);
      }
      const bytes = await response.arrayBuffer();
      return new File([bytes], file.name, { type: file.mimeType });
    } catch (error) {
      if (error instanceof McpToolError) throw error;
      // safeFetch's errors say what was refused (a private address, too large,
      // a timeout) without anything the model should not see.
      throw refuse(
        `could not be fetched from ${url.host}: ${error instanceof Error ? error.message : "failed"}.`,
      );
    }
  }

  /**
   * A file ChatGPT sends for a field the tool names in `openai/fileParams`
   * (#1499): its `download_url` fetched through `safeFetch`, as a `url` is,
   * with `files.fetchUrls`' options when the app set them and `safeFetch`'s
   * defaults otherwise — naming the field in `openai/fileParams` is the app's
   * consent to fetch it, as `fetchUrls` is for `url`. The type is
   * `mime_type`, else the response's, else `application/octet-stream`; the
   * name is `file_name`, else the URL's last segment, else the `file_id`.
   */
  private async openAiFile(file: OpenAiFile, refuse: (why: string) => McpToolError): Promise<File> {
    const { maxBytes, fetch: fetchOptions } = this.files;
    if (file.mime_type !== undefined && !MEDIA_TYPE.test(file.mime_type)) {
      throw refuse(`has a mime_type that is not a media type: "${file.mime_type.slice(0, 100)}".`);
    }
    if (file.file_name !== undefined && !isSafeFileName(file.file_name)) {
      throw refuse("needs a file_name of 1 to 255 characters, without control characters or slashes.");
    }
    let url: URL;
    try {
      url = new URL(file.download_url);
    } catch {
      throw refuse("has a download_url that is not a URL.");
    }
    if (url.protocol !== "https:") {
      throw refuse("can only be fetched from an https download_url.");
    }
    let response: Response;
    let bytes: ArrayBuffer;
    try {
      response = await safeFetch(url.href, {
        ...(fetchOptions ?? {}),
        maxSize: Math.min(fetchOptions?.maxSize ?? maxBytes, maxBytes),
        redirect: "follow",
      });
      if (!response.ok) {
        throw refuse(`could not be fetched: ${url.host} answered ${response.status}.`);
      }
      bytes = await response.arrayBuffer();
    } catch (error) {
      if (error instanceof McpToolError) throw error;
      throw refuse(
        `could not be fetched from ${url.host}: ${error instanceof Error ? error.message : "failed"}.`,
      );
    }
    const served = response.headers.get("content-type")?.trim() ?? "";
    const type = file.mime_type ?? (MEDIA_TYPE.test(served) ? served : "application/octet-stream");
    const segment = (() => {
      try {
        return decodeURIComponent(url.pathname.split("/").pop() ?? "");
      } catch {
        return "";
      }
    })();
    // A name without an extension loses its type in a multipart body (Bun's
    // FormData), so a name made from the file id carries one from the type.
    const name =
      file.file_name ??
      (isSafeFileName(segment) ? segment : `${isSafeFileName(file.file_id) ? file.file_id : "file"}${extensionOf(type)}`);
    return new File([bytes], name, { type });
  }

  /** Whether a remote principal carries a scope that reaches the tool `name`. */
  private grants(principal: McpRemotePrincipal, name: string): boolean {
    for (const scope of principal.scopes ?? []) {
      if (this.scopeTools.get(scope)?.tools.has(name)) return true;
    }
    return false;
  }

  /**
   * The router's `scopes`, each resolved to tool names once, at boot. A tag or
   * name no tool has is refused, since it is a typo that would leave a scope
   * reaching less than its description promises; so is a scope that reaches
   * nothing, and a name a scope token cannot be.
   */
  private resolveScopes() {
    const declared = this.router.scopes;
    if (declared === undefined) {
      this.scopeTools.set(DEFAULT_MCP_SCOPE, {
        description: "Use this app's tools as you",
        tools: new Set(this.plans.keys()),
      });
      return;
    }
    if (typeof declared !== "object" || declared === null) {
      throw new Error("McpRouter: scopes must be an object of scope names.");
    }
    const tags = new Set([...this.plans.values()].flatMap(({ descriptor }) => descriptor.tags));
    for (const [scope, spec] of Object.entries(declared as Record<string, McpScope>)) {
      const where = `McpRouter: scope "${scope}"`;
      if (!SCOPE_TOKEN.test(scope)) {
        throw new Error(`${where} is not a valid OAuth scope: printable ASCII, no spaces or quotes.`);
      }
      if (typeof spec?.description !== "string" || spec.description === "") {
        throw new Error(`${where} needs a description: it is what a consent screen shows.`);
      }
      const tools = new Set<string>();
      for (const tag of spec.tags ?? []) {
        if (!tags.has(tag)) throw new Error(`${where} names the tag "${tag}", which no tool has.`);
        for (const [name, { descriptor }] of this.plans) {
          if (descriptor.tags.includes(tag)) tools.add(name);
        }
      }
      for (const name of spec.names ?? []) {
        if (!this.plans.has(name)) throw new Error(`${where} names "${name}", which is no tool.`);
        tools.add(name);
      }
      if (tools.size === 0) {
        throw new Error(`${where} reaches no tool. Give it tags or names.`);
      }
      this.scopeTools.set(scope, { description: spec.description, tools });
    }
  }

  /**
   * A 2xx put through the meta's `result` and `output`, for a tool that has
   * either.
   *
   * The whole body is parsed and projected before anything is cut: trimming a
   * large answer down is what a projection is for, and cutting first would
   * hand `result` half a JSON document. The projected value is then held to
   * `MAX_RESULT_BODY` the way any answer is.
   *
   * Every failure here is the app's, not the model's — a route that answered
   * something other than JSON, a `result` that threw, an answer `output` does
   * not describe — so each is logged and the model is told only that the
   * tool failed. Telling it more would invite a retry of a call that already
   * did what it does.
   */
  private async project(plan: Plan, call: McpCallContext, response: Response): Promise<unknown> {
    const { name, outputSchema } = plan.descriptor;
    if (response.status < 200 || response.status >= 300) {
      return await readResponse(name, response);
    }
    const failed = (why: string, error?: unknown) => {
      if (error === undefined) console.error(`[gemi/mcp] "${name}" ${why}`);
      else console.error(`[gemi/mcp] "${name}" ${why}`, error);
      return new McpToolError(`"${name}" failed on the server.`, 500);
    };

    const type = response.headers.get("Content-Type");
    const text = await response.text();
    let data: unknown = null;
    if (text !== "") {
      try {
        data = JSON.parse(text);
      } catch {
        throw failed(
          `answered ${type ?? "a body with no content-type"} that is not JSON, and its result or output needs JSON.`,
        );
      }
    }

    let value = data;
    if (plan.result) {
      try {
        value = await plan.result(data, call);
      } catch (error) {
        throw failed("failed in its result projection:", error);
      }
    }
    if (outputSchema) {
      const parsed = outputSchema.safeParse(value);
      if (parsed.ok === false) {
        throw failed(`answered what its output schema refuses: ${parsed.errors.join(", ")}`);
      }
      value = parsed.value;
    }

    if (value === undefined) return null;
    const serialised = JSON.stringify(value);
    if (serialised !== undefined && serialised.length > MAX_RESULT_BODY) {
      return `${serialised.slice(0, MAX_RESULT_BODY)}… [cut at ${MAX_RESULT_BODY} of ${serialised.length} characters]`;
    }
    return value;
  }

  /**
   * Adds the fields the route's `body` meta fills (#1492) to the model's
   * input fields. Each function is handed the model's fields as they were
   * sent, not as an earlier body field left them. A field that comes out
   * `undefined` is left out, as an absent optional input field is. A
   * function refuses the call as a plain param binder does: an
   * `McpToolError` or a `ToolRefusal` reaches the model as a refusal, and
   * anything else is the server's failure.
   */
  private async buildBody(
    plan: Plan,
    json: Record<string, unknown>,
    call: McpCallContext,
  ): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = { ...json };
    for (const [key, field] of Object.entries(plan.body!)) {
      const value =
        typeof field === "function"
          ? await this.bind(plan, `the body field "${key}"`, () => field({ ...json }, call), {
              appRefusals: true,
            })
          : field;
      if (value !== undefined) out[key] = value;
    }
    return out;
  }

  /**
   * Runs an app's binder. Its failure is the server's, not the model's, so the
   * model is told only that; the app gets the error in its log.
   *
   * With `refusals`, a `ToolError` (an `McpToolError` is one) is the app
   * refusing what the model sent, and is passed on for the model to read. Only
   * a model-facing param's resolver gets that: it is translating the model's
   * own words, so "there is no such page" is something the model can fix. A
   * plain binder reads nothing of the model's, and its throw stays the
   * server's.
   *
   * With `appRefusals`, a plain binder may still refuse the call on purpose
   * (#1486): an `McpToolError` (the app's own words, by an explicit class) or
   * a `ToolRefusal` is passed on for the model to read and reported to
   * `onCall` as refused, with its reason. Nothing else is: a crash, or a bare
   * `ToolError`, stays the server's and is logged.
   */
  private async bind<T>(
    plan: { descriptor: { name: string } },
    what: string,
    fn: () => T | Promise<T>,
    options: { refusals?: boolean; appRefusals?: boolean } = {},
  ): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (options.refusals && error instanceof ToolError) throw error;
      if (options.appRefusals) {
        if (error instanceof McpToolError) throw asRefusal(error);
        if (error instanceof ToolRefusal) throw refusalOf(error);
      }
      console.error(`[gemi/mcp] Binding ${what} of "${plan.descriptor.name}" failed:`, error);
      throw new McpToolError(`"${plan.descriptor.name}" failed on the server.`, 500);
    }
  }
}

/** By brand, as a param is, so two copies of gemi still recognise each other's. */
function isNativeDeclaration(value: unknown): value is McpToolDeclaration<any, any, any, any> {
  return value instanceof Object && (value as McpToolDeclaration).__internal_brand === "McpTool";
}

function isAsyncGenerator(value: unknown): value is AsyncGenerator<unknown, unknown, void> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AsyncGenerator).next === "function" &&
    Symbol.asyncIterator in (value as object)
  );
}

/**
 * Runs what a tool's `execute` returned to its end: a promise awaited, a
 * generator pulled, each yield handed to `onYield` with its count. With a
 * `signal`, an abort stops waiting at once and rejects with its reason; a
 * generator is closed rather than left running.
 */
async function drain(
  started: unknown,
  onYield: (value: unknown, n: number) => void,
  signal?: AbortSignal,
): Promise<unknown> {
  let stop: Promise<never> | undefined;
  if (signal) {
    stop = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    // Nobody may be listening when the signal fires after the tool settled.
    stop.catch(() => {});
  }
  const raced = <T>(value: Promise<T>): Promise<T> => (stop ? Promise.race([value, stop]) : value);
  if (!isAsyncGenerator(started)) return await raced(Promise.resolve(started));
  try {
    let n = 0;
    let next = await raced(started.next());
    while (!next.done) {
      onYield(next.value, ++n);
      next = await raced(started.next());
    }
    return next.value;
  } catch (error) {
    void started.return(undefined).catch(() => {});
    throw error;
  }
}

/**
 * A yield as an MCP progress notification, when the meta maps none: a yield
 * that already is one passes through, a string is the message, and anything
 * else counts as one step.
 */
function progressOf(value: unknown, n: number): ProgressUpdate {
  if (typeof value === "string") return { progress: n, message: value };
  if (typeof value === "object" && value !== null) {
    const { progress, total, message } = value as Record<string, unknown>;
    if (typeof progress === "number" && Number.isFinite(progress)) {
      return {
        progress,
        ...(typeof total === "number" ? { total } : {}),
        ...(typeof message === "string" ? { message } : {}),
      };
    }
    if (typeof message === "string") return { progress: n, message };
  }
  return { progress: n };
}

/**
 * The `ToolContext` a native tool runs with for a remote caller: the app's
 * `context`, the client's cancel and the tool's timeout as its signal, and
 * `generate` bound to that signal. A remote call has no run, no thread, no
 * turn and no attachment store, so everything that needs one throws a
 * sentence the model reads — `jobs` with the same refusal a thread-less chat
 * gets.
 */
function remoteToolContext(
  plan: NativePlan,
  context: ToolContext["context"],
  signal: AbortSignal,
  shown: Promise<McpImageContent>[],
): ToolContext {
  const name = plan.descriptor.name;
  const runId = `mcp_${crypto.randomUUID()}`;
  const toolCallId = `mcp_call_${crypto.randomUUID()}`;
  const none = (what: string) => async (): Promise<never> => {
    throw new ToolError(
      `"${name}" was called by a remote MCP client, which has no ${what}.`,
      { retryable: false },
    );
  };
  // No store behind a remote call: a `put` that shows the model an image is
  // the one that means something to the client, which gets the image as MCP
  // image content beside the result (#1293). Its record names no stored
  // bytes, so `get`, `read` and `file` of it throw like any other id.
  const put = async (blob: Blob, params: PutAttachmentParams = {}): Promise<Attachment> => {
    if (!params.showModel) return none("attachment store")();
    const mimeType = params.mimeType || blob.type;
    if (!/^image\//i.test(mimeType)) {
      throw new ToolError(
        `"${name}" was called by a remote MCP client, which is shown images only, and this is ${mimeType ? `"${mimeType}"` : "a blob with no type"}.`,
        { retryable: false },
      );
    }
    // Taken before the bytes are read, so the images keep the order the tool
    // asked in when it puts several at once.
    const image = blob
      .arrayBuffer()
      .then((bytes) => ({ type: "image" as const, data: Buffer.from(bytes).toString("base64"), mimeType }));
    image.catch(() => {});
    shown.push(image);
    return {
      id: `gemi_att_${crypto.randomUUID()}`,
      scopeKey: `mcp:${runId}`,
      name: params.name ?? (blob instanceof File ? blob.name : "image"),
      mimeType,
      size: blob.size,
      createdAt: new Date().toISOString(),
      destination: "provider",
    };
  };
  const attachments: ToolAttachments = {
    put,
    get: none("attachment store"),
    read: none("attachment store"),
    file: none("attachment store"),
  } as unknown as ToolAttachments;
  return {
    context,
    body: {},
    runId,
    toolCallId,
    signal,
    step: 1,
    depth: 0,
    resumed: false,
    attachments,
    turn: Object.freeze({ attachments: Object.freeze([]) as readonly string[] }),
    runAgent: none("agent run to nest a sub-agent in"),
    generateImage: none("attachment store to put an image in"),
    editImage: none("attachment store to put an image in"),
    generate: ((params: GenerateParams) =>
      generateWithin(
        { ...params, signal: params.signal ? AbortSignal.any([signal, params.signal]) : signal },
        { origin: { mcp: name, runId, toolCallId } },
      )) as ToolContext["generate"],
    jobs: toolJobs({
      jobs: undefined,
      threadId: undefined,
      runId,
      toolCallId,
      toolName: name,
      depth: 0,
      async: plan.tool.async,
      attachments: null,
    }),
    memory: noToolMemory(),
    // No run to meter: its `add`s still reach any `Usage.meter` open around
    // the request, as its model calls do.
    meter: openMeter().meter,
  };
}

/**
 * What an `approvalMessage` answers (#1509): the question, or `null` for a call
 * that needs none. With `state` (#1542), what was looked up to write the
 * question: JSON, at most 1 KB, that the approved call reads as
 * `call.approvalState`. The client can read it, so nothing secret goes in it.
 */
export type McpApprovalQuestion = string | null | { message: string; state?: unknown };

/** The largest `state` of an `McpApprovalQuestion`, in bytes of JSON. */
const MAX_APPROVAL_STATE = 1024;

/**
 * A meta's `approvalMessage` (#1509): the question a remote client's user is
 * asked before the call runs, written from the call's parsed input.
 */
export type McpApprovalMessage = (
  input: any,
  call: McpCallContext,
) => McpApprovalQuestion | Promise<McpApprovalQuestion>;

/** `approvalState` for a call's context (#1542): only a remote call its user approved has one. */
function approvalStateOf(caller: McpCaller, { approved, approvalState }: McpExecuteOptions) {
  return caller.kind === "remote" && approved && approvalState !== undefined ? { approvalState } : {};
}

/**
 * Thrown by `McpRegistry.approvalMessage` when a tool's `approvalMessage`
 * could not write the question (#1509). `cause` is what went wrong; it is the
 * server's, and never shown to the client.
 */
export class McpApprovalMessageError extends Error {
  constructor(
    readonly tool: string,
    cause: unknown,
  ) {
    super(`The approval message of "${tool}" could not be written.`, { cause });
    this.name = "McpApprovalMessageError";
  }
}

/** The call an `approvalUnavailable` function decides (#1526). */
export type McpUnaskedCall = McpCallContext & {
  /**
   * The MCP client as it described itself, as `onCall` is told it: what tells
   * one that draws MCP Apps from one that does not. Absent when it sent
   * nothing. Client-supplied and unauthenticated.
   */
  client?: McpClientInfo;
};

/**
 * What an `approvalUnavailable` function answers (#1526): `"run"` runs the
 * route without a question; `{ result, _meta }` is the call's answer, and the
 * route does not run. The model reads `result`; `_meta` is for the client.
 */
export type McpUnaskedAnswer = "run" | { result: unknown; _meta?: Record<string, unknown> };

/** A meta's `approvalUnavailable` (#1515, #1526). */
export type McpApprovalUnavailable =
  | "refuse"
  | "run"
  | ((input: any, call: McpUnaskedCall) => McpUnaskedAnswer | Promise<McpUnaskedAnswer>);

/**
 * Thrown by `McpRegistry.answerUnasked` when a tool's `approvalUnavailable`
 * function could not decide a call (#1526). `cause` is what went wrong; it is
 * the server's, and never shown to the client.
 */
export class McpApprovalUnavailableError extends Error {
  constructor(
    readonly tool: string,
    cause: unknown,
  ) {
    super(`The approvalUnavailable of "${tool}" could not answer the call.`, { cause });
    this.name = "McpApprovalUnavailableError";
  }
}

/** What may be said about a task whenever it is described (#1533). */
export type McpTaskFields = {
  /** One line about where it is, for people: `"Drawing picture 2 of 4"`. */
  statusMessage?: string;
  /** How long the client should wait before it asks again, in milliseconds. */
  pollIntervalMs?: number;
  /**
   * How long after its start the task can be asked for, in milliseconds;
   * `null` (the default) promises no end.
   */
  ttlMs?: number | null;
};

/** What `task.start` answers for work that goes on (#1533). */
export type McpTaskStarted = McpTaskFields & {
  /**
   * The app's own id for the work, which `get`, `update` and `cancel` are
   * handed back: visible ASCII without spaces, at most 512 characters. The
   * client is given a longer one with this in it, bound to its credential.
   */
  taskId: string;
};

/**
 * A question a task waits on (#1533): the message, and the JSON Schema of the
 * form that answers it (a flat object of strings, numbers, booleans and
 * enums, as MCP's elicitation takes).
 */
export type McpTaskQuestion = { message: string; requestedSchema: Record<string, unknown> };

/** The user's answer to an `McpTaskQuestion` (#1533). `content` is there when they accepted; check it, it is the client's. */
export type McpTaskAnswer = {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
};

/**
 * Where a task is (#1533), as `task.get` answers it.
 *
 * - `working`: it goes on.
 * - `input_required`: it waits for the user. `inputRequests` are the questions
 *   still open, each under a key that is never used again in this task;
 *   `task.update` is handed the answers.
 * - `completed`: `result` is what the tool answers without tasks. `error`
 *   instead is an answer the model reads as a failed call, as it reads an
 *   `McpToolError`'s message: work that ended without a result.
 * - `failed`: the server could not carry it out. The client reads `message`.
 * - `cancelled`.
 */
export type McpTaskState<Result = unknown> = McpTaskFields & {
  /** When it last changed. The default is now. */
  updatedAt?: Date | string | number;
} & (
    | { status: "working" | "cancelled" }
    | { status: "input_required"; inputRequests: Record<string, McpTaskQuestion> }
    | { status: "completed"; result: Result; _meta?: Record<string, unknown> }
    | { status: "completed"; error: string }
    | { status: "failed"; message?: string }
  );

/** A route tool's `task` (#1533), generics erased. */
export type McpToolTask<Data = any, Result = any> = {
  start: (
    data: Data,
    call: McpCallContext,
  ) => McpTaskStarted | null | undefined | Promise<McpTaskStarted | null | undefined>;
  get: (
    taskId: string,
    caller: McpCaller,
  ) => McpTaskState<Result> | null | Promise<McpTaskState<Result> | null>;
  update?: (
    taskId: string,
    answers: Record<string, McpTaskAnswer>,
    caller: McpCaller,
  ) => void | Promise<void>;
  cancel?: (
    taskId: string,
    caller: McpCaller,
  ) => McpTaskState<Result> | null | Promise<McpTaskState<Result> | null>;
};

function checkTask(where: string, task: unknown) {
  if (task === undefined) return;
  if (!isObject(task) || typeof task.start !== "function" || typeof task.get !== "function") {
    throw new Error(`${where}: task needs a start and a get function.`);
  }
  for (const hook of ["update", "cancel"]) {
    if (task[hook] !== undefined && typeof task[hook] !== "function") {
      throw new Error(`${where}: task.${hook} must be a function.`);
    }
  }
}

function checkedStart(started: unknown): McpTaskStarted {
  if (!isObject(started) || typeof started.taskId !== "string" || !/^[\x21-\x7e]{1,512}$/.test(started.taskId)) {
    throw new Error(
      "task.start must answer { taskId }, visible ASCII without spaces and at most 512 characters, or null.",
    );
  }
  checkTaskTimes(started);
  return started as McpTaskStarted;
}

/** Refuses a `ttlMs` or `pollIntervalMs` no client could read. @internal */
export function checkTaskTimes({ ttlMs, pollIntervalMs }: Record<string, unknown>) {
  const whole = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (ttlMs !== undefined && ttlMs !== null && !whole(ttlMs)) {
    throw new Error("a task's ttlMs must be a whole number of milliseconds, or null.");
  }
  if (pollIntervalMs !== undefined && !whole(pollIntervalMs)) {
    throw new Error("a task's pollIntervalMs must be a whole number of milliseconds.");
  }
}

function approvalUnavailableOf(plan: Plan | NativePlan | undefined): McpApprovalUnavailable | undefined {
  return plan?.kind === "route" ? plan.approvalUnavailable : plan?.meta.approvalUnavailable;
}

/** An answer cut at `MAX_RESULT_BODY`, as text saying so; `null` for none. */
function heldToLimit(value: unknown): unknown {
  if (value === undefined) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text !== undefined && text.length > MAX_RESULT_BODY
    ? `${text.slice(0, MAX_RESULT_BODY)}… [cut at ${MAX_RESULT_BODY} of ${text.length} characters]`
    : value;
}

/**
 * An `approvalUnavailable`, `approvalCheckbox` or `approvalMessage` is refused at boot where it
 * would never be read: on a tool that never asks. (A native tool whose
 * `requiresApproval` is a function may ask, so it counts as asking.)
 */
function checkApprovalUnavailable(where: string, value: unknown, asks: boolean) {
  if (value === undefined) return;
  if (value !== "refuse" && value !== "run" && typeof value !== "function") {
    throw new Error(`${where}: approvalUnavailable must be "refuse", "run" or a function.`);
  }
  if (!asks) {
    throw new Error(
      `${where}: approvalUnavailable is only read for a tool that requires approval. Set requiresApproval: true, or leave it out.`,
    );
  }
}

function checkApprovalCheckbox(where: string, value: unknown, asks: boolean) {
  if (value === undefined) return;
  if (typeof value !== "boolean") {
    throw new Error(`${where}: approvalCheckbox must be true or false.`);
  }
  if (!asks) {
    throw new Error(
      `${where}: approvalCheckbox is only read for a tool that requires approval. Set requiresApproval: true, or leave it out.`,
    );
  }
}

function checkAskForScope(where: string, askForScope: unknown) {
  if (askForScope !== undefined && typeof askForScope !== "boolean") {
    throw new Error(`${where}: askForScope must be true or false.`);
  }
}

function checkApprovalMessage(where: string, approvalMessage: unknown, asks: boolean) {
  if (approvalMessage === undefined) return;
  if (typeof approvalMessage !== "function") {
    throw new Error(
      `${where}: approvalMessage must be a function of the call's input and the call.`,
    );
  }
  if (!asks) {
    throw new Error(
      `${where}: approvalMessage is only asked for a tool that requires approval. Set requiresApproval: true, or leave it out.`,
    );
  }
}

/**
 * The function a native tool decides its approval with per call (#944), or
 * `undefined` when it asks always or never. The meta's `requiresApproval:
 * true` overrides it: that tool asks every time.
 */
function conditionalApproval(plan: Plan | NativePlan): AnyAgentTool["approvalPredicate"] {
  if (plan.kind !== "tool" || plan.meta.requiresApproval === true) return undefined;
  return plan.tool.approvalPredicate;
}

function approvalContext(ctx: ToolContext): ToolApprovalContext {
  return {
    context: ctx.context,
    body: ctx.body,
    runId: ctx.runId,
    threadId: ctx.threadId,
    toolCallId: ctx.toolCallId,
    step: ctx.step,
    depth: ctx.depth,
    signal: ctx.signal,
  };
}

/** The function's answer, failing closed: only `false` runs without asking. */
async function asksApproval(plan: NativePlan, input: unknown, ctx: ToolApprovalContext): Promise<boolean> {
  try {
    return (await plan.tool.approvalPredicate!(input, ctx)) !== false;
  } catch (error) {
    console.error(
      `[gemi/mcp] The requiresApproval of "${plan.descriptor.name}" threw, so the call asks the user:`,
      error,
    );
    return true;
  }
}

/**
 * A caller is one of the two shapes, and a remote one carries a principal a
 * resolver built. Checked because the registry is reachable from app code and
 * JavaScript: a remote caller without a user would be dispatched as nobody.
 */
function assertCaller(caller: McpCaller) {
  if (caller?.kind === "local" && caller.req) return;
  if (
    caller?.kind === "remote" &&
    caller.req &&
    caller.principal?.user &&
    typeof caller.principal.id === "string" &&
    Array.isArray(caller.principal.scopes)
  ) {
    return;
  }
  throw new Error(
    'McpRegistry: a caller is { kind: "local", req } or { kind: "remote", req, principal }, with the principal a caller resolver verified.',
  );
}

function passes(descriptor: McpToolDescriptor, filter?: McpToolFilter): boolean {
  if (filter?.names && !filter.names.includes(descriptor.name)) return false;
  if (filter?.tags && !descriptor.tags.some((tag) => filter.tags!.includes(tag))) return false;
  return true;
}

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;

function remoteFileOptions(options: McpRemoteFileOptions | undefined) {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("McpRegistry: files.maxBytes must be a positive whole number of bytes.");
  }
  const fetch =
    options?.fetchUrls === true
      ? {}
      : typeof options?.fetchUrls === "object" && options.fetchUrls !== null
        ? options.fetchUrls
        : null;
  return { maxBytes, fetch };
}

/** 1 to 255 characters, no control characters and no path separators. */
function isSafeFileName(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false;
  for (const char of name) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f || char === "/" || char === "\\") return false;
  }
  return true;
}

/** `type/subtype`, with parameters, as RFC 6838 restricts the names. */
/** The remote descriptor this caller is listed and called with (#1499). */
function remoteFor(plan: Plan | NativePlan, caller: McpCaller): McpToolDescriptor | null {
  if (plan.kind === "route" && caller.kind === "remote" && caller.fileParams === "openai") {
    return plan.remoteOpenAi;
  }
  return plan.remote;
}

/** The fields a tool's `_meta["openai/fileParams"]` names, when it is a list of strings. */
function openAiFileParams(meta: Record<string, unknown> | undefined): string[] {
  const named = meta?.["openai/fileParams"];
  return Array.isArray(named) ? named.filter((field): field is string => typeof field === "string") : [];
}

/** `.png` for `image/png`, `.txt` for `text/plain`; nothing for a type with no plain subtype. */
function extensionOf(type: string): string {
  const subtype = type.split(";")[0].split("/")[1]?.trim().toLowerCase() ?? "";
  const known: Record<string, string> = { jpeg: "jpg", plain: "txt", "svg+xml": "svg" };
  const ext = known[subtype] ?? subtype;
  return /^[a-z0-9]{1,8}$/.test(ext) && subtype !== "octet-stream" ? `.${ext}` : "";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** What ChatGPT sends for a file field it was told of by `openai/fileParams`. */
type OpenAiFile = { download_url: string; file_id: string; mime_type?: string; file_name?: string };

/**
 * OpenAI's file object, as its Apps SDK reference requires a file param's
 * schema to be (#1499): all four properties declared, exactly
 * `download_url` and `file_id` required. Built by hand, as
 * `remoteFileSchema` is. An optional field (#1491) also takes `null`.
 *
 * It also accepts gemi's own file object, read by `own` (#1543), for a picture
 * that is at a public URL and was never attached. That is not in the listed
 * schema: ChatGPT only fills a field whose schema is the one above, so the
 * tool's description says it.
 */
function openAiFileSchema(optional: boolean, own: AnySchema): AnySchema {
  const json: JSONSchema = {
    type: (optional ? ["object", "null"] : "object") as JSONSchema["type"],
    description: optional
      ? "A file the user attached in the chat. Optional: null or left out sends none."
      : "A file the user attached in the chat.",
    properties: {
      download_url: { type: "string", description: "Where the file is downloaded from." },
      file_id: { type: "string", description: "The file's id." },
      mime_type: { type: "string", description: "The file's media type, like image/png." },
      file_name: { type: "string", description: "The file's name, like input.png." },
    },
    required: ["download_url", "file_id"],
  };
  const keys = ["download_url", "file_id", "mime_type", "file_name"];
  const safeParse = (value: unknown) => {
    if (optional && (value === null || value === undefined)) return { ok: true as const, value: undefined };
    if (!isObject(value) || Array.isArray(value)) {
      return { ok: false as const, errors: ["a file must be an object"] };
    }
    const openAi = value.download_url !== undefined || value.file_id !== undefined;
    if (!openAi && ["url", "data", "mimeType"].some((key) => value[key] !== undefined)) {
      return own.safeParse(value);
    }
    const errors: string[] = [];
    const out: Record<string, string> = {};
    for (const key of keys) {
      const field = value[key];
      if (field === undefined || field === null) {
        if (key === "download_url" || key === "file_id") errors.push(`a file needs "${key}"`);
        continue;
      }
      if (typeof field !== "string") errors.push(`a file's "${key}" must be a string`);
      else out[key] = field;
    }
    // Other keys are dropped: the reference lets the client add its own.
    return errors.length > 0 ? { ok: false as const, errors } : { ok: true as const, value: out };
  };
  return {
    toJSONSchema: () => json,
    safeParse,
    parse(value: unknown) {
      const result = safeParse(value);
      if (result.ok === false) throw new Error(result.errors.join(", "));
      return result.value;
    },
  } as unknown as AnySchema;
}

const MEDIA_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}(\s*;.{0,200})?$/;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function padding(data: string): number {
  return data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
}

/** A binder is a function or `"input"`; anything else would leave the value to nobody. */
function assertBinder(where: string, at: string, binder: unknown) {
  if (binder !== "input" && typeof binder !== "function") {
    throw new Error(`${where}: ${at} must be a function or "input".`);
  }
}

/**
 * By brand, as a declaration is, rather than `instanceof`: an app that ends up
 * with two copies of gemi would otherwise see its params as broken binders.
 */
function isModelParam(value: unknown): value is McpModelParam<any, any> {
  return value instanceof Object && (value as McpModelParam).__internal_brand === "McpModelParam";
}

/** A `this.optionalFile(...)` (#1491), by brand like `isModelParam`. */
function isOptionalFile(value: unknown): value is McpOptionalFile {
  return value instanceof Object && (value as McpOptionalFile).__internal_brand === "McpOptionalFile";
}

/** A `this.param(...)`, checked for a router written in JavaScript or behind a cast. */
function assertModelParam(where: string, at: string, param: McpModelParam<any, any>) {
  if (param.as !== undefined && (typeof param.as !== "string" || param.as === "")) {
    throw new Error(`${where}: ${at}.as must be a non-empty string.`);
  }
  const schema = param.input;
  if (typeof schema?.safeParse !== "function" || typeof schema.toJSONSchema !== "function") {
    throw new Error(`${where}: ${at}.input must be a schema, built with s.`);
  }
  if (typeof param.bind !== "function") {
    throw new Error(`${where}: ${at}.bind must be a function.`);
  }
}

const ANNOTATION_KEYS = new Set<string>([
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
]);

/** What the verb says, before the meta's overrides. */
function verbAnnotations(method: McpMethod): McpToolAnnotations {
  switch (method) {
    case "GET":
      return { readOnlyHint: true };
    case "DELETE":
      return { destructiveHint: true };
    case "PUT":
      return { idempotentHint: true };
    default:
      return {};
  }
}

/**
 * A meta's `_meta` (#1490): a plain object, kept as a frozen copy and listed
 * as written in `tools/list`. Checked for a router written in JavaScript or
 * behind a cast, where a string or a list would reach clients as nonsense.
 */
function toolMetaFor(
  where: string,
  meta: Record<string, unknown> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (meta === undefined) return undefined;
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    throw new Error(`${where}: _meta must be an object, listed as written in tools/list.`);
  }
  return Object.freeze({ ...meta });
}

/**
 * The verb's hints with the meta's laid over them, hint by hint. Checked for a
 * router written in JavaScript or behind a cast: an unknown key is a typo that
 * would silently leave the verb's default standing, and a non-boolean is not a
 * hint a client can read.
 */
function annotationsFor(
  where: string,
  /** `undefined` for a native tool, which has no verb to imply anything. */
  method: McpMethod | undefined,
  overrides: McpToolAnnotations | undefined,
): Readonly<McpToolAnnotations> {
  if (overrides !== undefined && (typeof overrides !== "object" || overrides === null)) {
    throw new Error(`${where}: annotations must be an object of hints.`);
  }
  const merged: McpToolAnnotations = method ? verbAnnotations(method) : {};
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (!ANNOTATION_KEYS.has(key)) {
      throw new Error(
        `${where}: "${key}" is not a tool annotation. Use readOnlyHint, destructiveHint, idempotentHint or openWorldHint.`,
      );
    }
    if (value === undefined) continue;
    if (typeof value !== "boolean") {
      throw new Error(`${where}: annotations.${key} must be true or false.`);
    }
    (merged as Record<string, boolean>)[key] = value;
  }
  if (merged.readOnlyHint === true && (merged.destructiveHint || merged.idempotentHint)) {
    throw new Error(
      `${where} is read-only${overrides?.readOnlyHint ? "" : ` (a ${method})`} and also ${merged.destructiveHint ? "destructive" : "idempotent"}, which only a tool that is not read-only can be. Set readOnlyHint: false if it changes something.`,
    );
  }
  return Object.freeze(merged);
}

/**
 * One schema out of two: the app's `input`, and the strings for `"input"`
 * params and files.
 *
 * Built by hand, like `questionSchema` in `ai/Agent.ts`, rather than by
 * widening `s` with a merge: `Schema.ts` is deliberately the strict
 * structured-output subset and owns no operation on a finished schema. Both
 * halves are real `s` schemas, each parses the whole value and drops the keys
 * that are not its own — which is also where a bound param the model sent
 * anyway disappears, since neither half declares it.
 */
/** The app's own input schemas, with their JSON Schemas: `input`, then `toolInput` (#1501). */
function inputsOf(
  meta: McpRouteMetaRuntime,
  base: JSONSchema | undefined,
  toolBase: JSONSchema | undefined,
): { schema: AnySchema; json: JSONSchema }[] {
  return [
    ...(meta.input && base ? [{ schema: meta.input, json: base }] : []),
    ...(meta.toolInput && toolBase ? [{ schema: meta.toolInput, json: toolBase }] : []),
  ];
}

function combineSchemas(
  inputs: { schema: AnySchema; json: JSONSchema }[],
  extras: AnySchema,
  /**
   * Fields whose schemas are not `s`'s — a remote caller's files — each
   * parsing its own value, required unless in `optional`. `s.object` refuses
   * a schema it did not build.
   */
  handBuilt: Record<string, AnySchema> = {},
  /** The hand-built fields that may be left out (#1491): not in `required`. */
  optional: ReadonlySet<string> = new Set(),
): Schema<Record<string, unknown>> {
  const extra = extras.toJSONSchema();
  const handBuiltJson = Object.fromEntries(
    Object.entries(handBuilt).map(([key, schema]) => [key, schema.toJSONSchema()]),
  );
  const json: JSONSchema = {
    ...inputs.reduce((all, { json }) => ({ ...all, ...json }), {} as JSONSchema),
    type: "object",
    properties: {
      ...inputs.reduce((all, { json }) => ({ ...all, ...json.properties }), {}),
      ...extra.properties,
      ...handBuiltJson,
    },
    required: [
      ...inputs.flatMap(({ json }) => json.required ?? []),
      ...(extra.required ?? []),
      ...Object.keys(handBuilt).filter((key) => !optional.has(key)),
    ],
    additionalProperties: false,
  };

  const safeParse = (value: unknown) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false as const, errors: ["expected an object"] };
    }
    const errors: string[] = [];
    let out: Record<string, unknown> = {};
    for (const { schema } of inputs) {
      const own = schema.safeParse(value);
      if (own.ok === false) errors.push(...own.errors);
      else out = { ...out, ...own.value };
    }
    const more = extras.safeParse(value);
    if (more.ok === false) errors.push(...more.errors);
    else out = { ...out, ...more.value };
    for (const [key, schema] of Object.entries(handBuilt)) {
      const field = (value as Record<string, unknown>)[key];
      if (field === undefined && !optional.has(key)) {
        errors.push(`"${key}" is required`);
        continue;
      }
      const own = schema.safeParse(field);
      if (own.ok === false) errors.push(...own.errors.map((error) => `${key}: ${error}`));
      else if (own.value !== undefined) out[key] = own.value;
    }
    return errors.length > 0 ? { ok: false as const, errors } : { ok: true as const, value: out };
  };

  return {
    toJSONSchema: () => json,
    safeParse,
    parse(value: unknown) {
      const result = safeParse(value);
      if (result.ok === false) throw new Error(result.errors.join(", "));
      return result.value;
    },
  } as unknown as Schema<Record<string, unknown>>;
}

function withoutKeys<T>(record: Record<string, T>, keys: string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

/**
 * A model-supplied param, as one encoded path segment. `.` and `..` are
 * refused rather than encoded: they encode to themselves, and URL parsing
 * would walk them out of the route.
 */
function encodeSegment(tool: string, param: PathParam, value: string): string {
  const parts = param.modifier === "*" || param.modifier === "+" ? value.split("/") : [value];
  if (parts.some((part) => part === "." || part === "..")) {
    throw new McpToolError(`"${value}" is not a valid value for "${param.name}" of "${tool}".`);
  }
  return parts.map(encodeURIComponent).join("/");
}

/**
 * A JSON field as a multipart form field. A form has only strings, so the
 * route reads `"12"` where a JSON body would have carried `12` — what a
 * browser form sends the same route. An array becomes the key repeated, which
 * `HttpRequest` reads back as an array.
 */
function appendField(form: FormData, key: string, value: unknown) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    for (const item of value) appendField(form, key, item);
    return;
  }
  form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
}

/** A GET's input, as the query string `HttpRequest.search` reads. */
function toQuery(json: Record<string, unknown>): string {
  const search = new URLSearchParams();
  const add = (key: string, value: unknown) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) add(key, item);
      return;
    }
    search.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  };
  for (const [key, value] of Object.entries(json)) add(key, value);
  return search.toString();
}

async function readResponse(name: string, response: Response): Promise<unknown> {
  if (response.status >= 200 && response.status < 300) {
    const type = response.headers.get("Content-Type");
    if (type && !READABLE.test(type)) {
      const size = (await response.arrayBuffer()).byteLength;
      return `"${name}" answered with ${size} bytes of ${type}, which is not shown.`;
    }
    const text = await response.text();
    if (text === "") return null;
    if (text.length > MAX_RESULT_BODY) {
      return `${text.slice(0, MAX_RESULT_BODY)}… [cut at ${MAX_RESULT_BODY} of ${text.length} characters]`;
    }
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  const text = await response.text();
  if (response.status >= 400 && response.status < 500) {
    const shown = text.length > MAX_ERROR_BODY ? `${text.slice(0, MAX_ERROR_BODY)}…` : text;
    throw new McpToolError(
      `"${name}" was refused with ${response.status}${shown ? `: ${shown}` : "."}`,
      response.status,
    );
  }
  if (response.status < 500) {
    // A redirect, or a 1xx: nothing the model can follow, and nothing the
    // dispatcher logged.
    console.error(
      `[gemi/mcp] "${name}" answered ${response.status}${response.headers.get("Location") ? ` to ${response.headers.get("Location")}` : ""}, which a tool call cannot follow.`,
    );
  }
  throw new McpToolError(`"${name}" failed on the server.`, response.status);
}
