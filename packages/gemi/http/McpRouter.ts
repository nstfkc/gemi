import type { AgentContext, AgentTool, AnyAgentTool, ToolContext } from "../ai/Agent";
import type { AnySchema, Infer, Schema } from "../ai/Schema";
import type { FeatureKey } from "../client/rpc";
import type { UrlParser } from "../client/types";
import type { Prettify } from "../utils/type";
import type {
  McpApprovalMessage,
  McpApprovalQuestion,
  McpApprovalUnavailable,
  McpCallContext,
  McpCredentials,
  McpScope,
  McpToolAnnotations,
  McpToolTask,
  McpUnaskedAnswer,
  McpUnaskedCall,
} from "../services/mcp/McpRegistry";
import type { ApiRouterHandler } from "./ApiRouter";
import type { HttpRequest } from "./HttpRequest";
import type { ProgressUpdate } from "./modelOriginated";

/**
 * The app's API routes, as `fromApiRoute` sees them: the same
 * `"METHOD:/path"` table `CreateRPC` builds for the client.
 *
 * Empty here and augmented from the app's own `app/http/routes/api.ts` by
 * `gemi.d.ts`, beside `RPC`. It is a separate interface from `RPC` rather than
 * a re-use of it because `RPC` also carries the framework's `/auth` routes, and
 * signing a user in or out is not something a model should be offered by
 * autocomplete. An app that wants one of them can still declare the router
 * over its own table.
 */
export interface McpRoutes {}

/** The verbs a tool can dispatch. HEAD and OPTIONS answer no body a model can use. */
export type McpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Fills a path param from the request that started the run. The model has no
 * say in it: the param is absent from the tool's input schema, and anything
 * the model sends under its name is dropped before the url is built.
 *
 * It is handed the run's request first, so the same binder keeps meaning
 * something for a caller that is not an agent run. A binder may read the user
 * as `req.ctx().user`: that is the store of the request that started the run,
 * and it stays open until the run settles — through a streamed response, and
 * after the client has disconnected, since leaving does not stop the run.
 * `user` is whatever that route's middleware set, so the route that starts the
 * run must be behind `auth` for it to be there.
 *
 * The second argument is the whole call (#756): the caller, the tool, the
 * model's parsed arguments, and `ctx`, the run's `ToolContext` — absent when
 * the registry is called without one. A param that names "the resource this
 * run is about" reads it from there rather than from the chat route's url:
 *
 * ```ts
 * params: { siteId: (_req, { ctx }) => ctx?.context.siteId }
 * ```
 *
 * `ctx.body` is the client's, as untrusted as a request body: bind from it
 * only what the route's own middleware checks anyway.
 */
export type McpParamBinder = (
  req: HttpRequest<any, any>,
  call: McpCallContext,
) => string | number | Promise<string | number>;

/**
 * A path param the model names in its own terms, and the app translates (#767).
 *
 * A bound param leaves the model no say, and an `"input"` one makes it send
 * the raw segment — an id it would have to copy around. This is the third
 * mode: the tool's input schema carries a field in the model's vocabulary
 * (`page: "/about"`), and `bind` turns what the model sent into the segment
 * (`:pageId`) before the url is built.
 *
 * Built with `McpRouter.param`, which is what types `bind`'s `value` from
 * `input`. See `McpModelParamOptions`.
 */
export class McpModelParam<V = unknown, As extends string | undefined = string | undefined> {
  readonly __internal_brand = "McpModelParam";

  constructor(
    /**
     * The key in the tool's input schema, or `undefined` for the param's own
     * name. Kept as a literal in the type, which is what names the field in
     * the tool's typed input (`McpToolInput`, #771).
     */
    readonly as: As,
    readonly input: AnySchema,
    readonly bind: McpModelParamResolver<V>,
  ) {}
}

/**
 * Turns what the model sent for a model-facing param into the url segment.
 *
 * `value` is the model's field, parsed by its schema. `req` and `call` are what
 * a binder gets, so a resolver can look the value up within the resource the
 * run is about (`call.ctx`).
 *
 * To refuse, throw an `McpToolError` (or any `ToolError`): its message reaches
 * the model, which can correct the call — `There is no page "/abuot"`. Any
 * other throw, or an empty answer, is the server's failure: logged, and the
 * model reads only that the tool failed.
 */
export type McpModelParamResolver<V> = (
  value: V,
  req: HttpRequest<any, any>,
  call: McpCallContext,
) => string | number | Promise<string | number>;

/** What `McpRouter.param` takes. */
export type McpModelParamOptions<
  S extends AnySchema,
  As extends string | undefined = string | undefined,
> = {
  /**
   * The field's name in the tool's input schema. Defaults to the param's own
   * name. It is never sent to the route, in the body or the query: it only
   * reaches `bind`, and `call.input`.
   */
  as?: As;
  /**
   * The field's schema, as the model sees it. Describe it here — it is the
   * only thing the model reads about the field:
   * `s.string().nullable().describe("A page path, like /about, or null for this chat's page")`.
   */
  input: S;
  /** Maps the model's value to the segment. See `McpModelParamResolver`. */
  bind: McpModelParamResolver<Infer<S>>;
};

/**
 * Picks the attachment a bound file field sends, usually out of `ctx.turn`.
 * The id still resolves through `ctx.attachments`, so a binder can narrow which
 * of the caller's files is sent and can never reach anybody else's. `undefined`
 * means there is no file to send, and the model is told so.
 *
 * The second argument is the whole call, as a param binder gets it.
 */
export type McpFileBinder = (
  ctx: ToolContext,
  call: McpCallContext,
) => string | undefined | Promise<string | undefined>;

/**
 * A file field the route may go without (#1491): the body's field is optional
 * (`logo?: File`), and a call that sends no file still reaches the route.
 * Built with `McpRouter.optionalFile`, around what a required field would be
 * declared with:
 *
 * - `this.optionalFile("input")`: the model may name an attachment, or send
 *   nothing. A remote caller may send a file object, `null`, or nothing.
 * - `this.optionalFile(binder)`: the binder picks the file, and its `undefined`
 *   sends none rather than refusing the call. A remote caller has no tool
 *   context to run a binder with, so remotely the field is never sent — and,
 *   unlike a required bound file, it does not keep the tool from being
 *   offered remotely.
 *
 * Accepted only for an optional body field: on a required one the route would
 * refuse the call that sends no file.
 */
export class McpOptionalFile<D extends McpFileBinder | "input" = McpFileBinder | "input"> {
  readonly __internal_brand = "McpOptionalFile";

  constructor(readonly binder: D) {}
}

/** One file field's declaration: bound, the model's, or either of those, optional. */
export type McpFileDeclaration = McpFileBinder | "input" | McpOptionalFile;

// --- reading the route table -------------------------------------------------

/** `Methods[M][K]`, exactly as `useMutation` splits `RPC` — plus `GET`. */
type RoutesOf<R> = {
  [M in McpMethod]: {
    [K in keyof R as K extends `${M}:${infer P}` ? P : never]: R[K];
  };
};

type IsAny<T> = 0 extends 1 & T ? true : false;

type BodyOf<H> = H extends ApiRouterHandler<infer T, any, any> ? T : never;

/**
 * What the route answers on success, as `useQuery` reads it. The registry
 * hands `result` the parsed JSON, so a `Date` in a handler's return arrives as
 * the string it was serialised to.
 *
 * Read off the return type alone. Matching `ApiRouterHandler<any, infer O,
 * any, any>` instead goes through its `__error?: [Error]` parameter, which
 * `strictFunctionTypes` checks contravariantly: `[any]` is not assignable to a
 * route's `[never]`, so under `strict: true` no route matched and every
 * `result` got `unknown` (#769). The RPC entry's return is already
 * `ResponseData`, so an `HttpResponse` in it is unwrapped by the time it gets
 * here. See `McpRouter.strict.test.ts`.
 */
export type DataOf<H> = H extends (...args: any[]) => infer O ? Awaited<O> : unknown;

/**
 * A body there is nothing to check against: a handler that never names its
 * request (`async list() {}` infers `unknown`), or one typed `any`. The meta
 * is left unchecked for those rather than refused, because refusing would make
 * every untyped route unexposable for a reason that has nothing to do with the
 * tool.
 *
 * `unknown extends B` alone is not the test: a conditional type counts
 * `unknown` as assignable to a body whose fields are all optional, so
 * `{ note?: string }` passed as loose and its `input` went unchecked. A body
 * with keys is never loose.
 */
type IsLoose<B> =
  IsAny<B> extends true
    ? true
    : unknown extends B
      ? [keyof B] extends [never]
        ? true
        : false
      : false;

/**
 * The body fields that carry bytes: a `Blob`/`File`, alone, in a union or in an
 * array. Each one must be declared in `files`, because a model cannot put bytes
 * in a JSON argument — it names an attachment instead.
 *
 * `[B[K]] extends [never]` comes first because the default `HttpRequest` body
 * is `Record<string, never>`, and `never` is assignable to `Blob`: without the
 * guard a route that declares no body would demand a `files` entry for every
 * string.
 */
type BinaryKeys<B> =
  IsLoose<B> extends true
    ? never
    : {
        [K in keyof B]-?: IsAny<B[K]> extends true
          ? never
          : [B[K]] extends [never]
            ? never
            : [Extract<B[K], Blob | readonly Blob[]>] extends [never]
              ? never
              : K;
      }[keyof B] &
        string;

/** What the model fills in as JSON: the body minus its binary fields. */
type JsonBody<B> = Omit<B, BinaryKeys<B>>;

/** The binary fields the body may go without, `logo?: File`. */
type OptionalBinaryKeys<B> = {
  [K in BinaryKeys<B>]-?: {} extends Pick<B, K> ? K : never;
}[BinaryKeys<B>];

/**
 * What a binary field may be declared as: `McpOptionalFile` only when the body
 * field is optional, since a required one would refuse a call without a file.
 */
type FileDeclarationFor<B, X> = X extends OptionalBinaryKeys<B>
  ? McpFileDeclaration
  : McpFileBinder | "input";

/** `JsonBody` minus the fields a `body` meta fills (#1492). */
type ModelBody<B, BK extends PropertyKey> = [BK] extends [never]
  ? JsonBody<B>
  : Omit<JsonBody<B>, BK>;

// --- checking the meta -------------------------------------------------------

/**
 * `input` is checked twice. Its type must be assignable to the body — a
 * missing required field or a wrong type fails as `not assignable to
 * Schema<…>` — and it must not have keys the body does not: a field renamed in
 * the handler would otherwise leave the schema asking the model for the old
 * name, and the route would quietly never receive it.
 *
 * `BK` are the fields `body` fills (#1492): the model is not asked for them,
 * so `input` is checked against the rest, and naming one is refused.
 *
 * The extra keys are checked first. Against a body whose fields are all
 * optional, `{ title }` fails `extends` only as a weak-type mismatch, and the
 * `Schema<…>` fallback then let the builder through, so the rename went
 * unreported.
 */
type InputCheck<I, B, BK extends PropertyKey = never> =
  IsLoose<B> extends true
    ? unknown
    : I extends AnySchema
      ? [Extract<keyof Infer<I>, BK>] extends [never]
        ? [Exclude<keyof Infer<I>, keyof ModelBody<B, BK>>] extends [never]
          ? Infer<I> extends ModelBody<B, BK>
            ? unknown
            : Schema<ModelBody<B, BK>>
          : {
              "input has fields the route's body does not": Exclude<
                keyof Infer<I>,
                keyof JsonBody<B>
              >;
            }
        : { "input has fields body fills": Extract<keyof Infer<I>, BK> }
      : unknown;

type ParamsOf<K> = UrlParser<`${K & string}`>;

/** One path param's declaration: bound, the model's raw segment, or the model's in its own terms. */
export type McpParamDeclaration = McpParamBinder | "input" | McpModelParam<any, any>;

/**
 * Every path param is bound, `"input"` or a `this.param(...)`, and there is no
 * default: a param left for the model by omission is exactly the
 * tenant-isolation bug this field exists to prevent, so omitting one is a
 * compile error.
 */
type ParamsMeta<K, P> = string extends keyof ParamsOf<K>
  ? { params?: never }
  : [keyof ParamsOf<K>] extends [never]
    ? { params?: never }
    : { params: P & NoInfer<ParamsCheck<K, P>> };

/**
 * `params` is inferred as `P`, so the tool's input type can tell `"input"` and
 * `this.param(...)` apart from a binder (#771), and checked here: every param
 * of the url declared, and nothing else.
 */
type ParamsCheck<K, P> = { [X in keyof ParamsOf<K>]-?: McpParamDeclaration } & {
  [X in Exclude<keyof P, keyof ParamsOf<K>>]: never;
};

/**
 * Required for every binary field, and refused on a route that has none. For
 * a loose body the fields cannot be known, so any are accepted.
 */
type FilesMeta<B, F> =
  IsLoose<B> extends true
    ? { files?: F }
    : [BinaryKeys<B>] extends [never]
      ? { files?: never }
      : {
          files: F &
            NoInfer<
              { [X in BinaryKeys<B>]: FileDeclarationFor<B, X> } & {
                [X in Exclude<keyof F, BinaryKeys<B>>]: never;
              }
            >;
        };

type MetaBase<T> = {
  /** The only prose the model gets about this tool. */
  description: string;
  /**
   * For `McpRegistry.descriptors`' and `toAgentTools`' filter. Kept as
   * literals in the type, so a typed `toAgentTools` filtered by tag answers
   * only the tools carrying it (#771).
   */
  tags?: T;
  /**
   * Asks the user before an in-process agent runs this tool, as
   * `AgentTool.requiresApproval` does. Never set from the verb: a DELETE of a
   * draft and a POST that charges a card are not ordered by their verbs, and
   * a default that guessed would be a default somebody relies on.
   */
  requiresApproval?: boolean;
  /**
   * A human-readable name for the tool, for a client to show instead of the
   * `routes` key. The model is still given the key.
   */
  title?: string;
  /**
   * Overrides the hints the verb implies (#760). The verb's are a default:
   * GET is read-only, DELETE destructive, PUT idempotent, and POST and PATCH
   * say nothing. A route that does not follow its verb says so here, and each
   * hint given replaces the verb's — `false` included, which is how a default
   * is taken back:
   *
   * ```ts
   * // A POST that cancels: destructive, and safe to repeat.
   * annotations: { destructiveHint: true, idempotentHint: true },
   * // A search that takes a body: read-only.
   * annotations: { readOnlyHint: true },
   * ```
   *
   * Hints are what a remote client uses to decide when to ask the user; they
   * are not enforced, and a wrong one is a wrong prompt, not a guard. A tool
   * that must be confirmed sets `requiresApproval` instead.
   */
  annotations?: McpToolAnnotations;
  /**
   * The tool's `_meta`, listed as written in the remote `tools/list` entry
   * (#1490), as an `McpEndpoint` tool's is (#1432). Some clients read it to
   * decide how to call the tool; ChatGPT's Apps SDK, for one, reads
   * `openai/fileParams` to send a file the user attached as a file reference:
   *
   * ```ts
   * files: { image: "input" },
   * _meta: { "openai/fileParams": ["image"] },
   * ```
   *
   * Advice to the client, like `annotations`: it changes no authorization,
   * scope or validation, and an in-process agent never sees it. gemi writes
   * no key of its own into a route tool's `_meta`; if a later version does,
   * the keys declared here win, key by key.
   */
  _meta?: Record<string, unknown>;
  /**
   * Shows the tool to a remote client whose grant has none of the scopes that
   * reach it, and asks the user for the scope when it is called (#1540), so
   * someone who connected before the scope existed is offered it. Off by
   * default: such a tool is then not listed, and answers as if it did not
   * exist. The call itself never runs without the scope.
   *
   * A call without it is answered with the MCP authorization spec's step-up
   * challenge (HTTP 403, `insufficient_scope`), which Claude turns into a
   * sign-in and a retry; ChatGPT gets its own form, an error result carrying
   * `_meta["mcp/www_authenticate"]`. The scope asked for is the first of the
   * router's `scopes` that reaches the tool, beside those already granted.
   * The tool is also listed with `securitySchemes`, naming its scopes.
   *
   * Only for a credential that can be asked again (an OAuth grant, not an API
   * key). The name, description and schema of the tool become visible to
   * every such client. It also lets an `McpToolError`'s `scope` ask.
   */
  askForScope?: boolean;
  /**
   * Offers the tool only while this `app/features` flag is on for the
   * request (#885). Off: a remote `tools/list` leaves it out and a call is
   * answered as for a tool that does not exist; a local agent that holds it
   * (`toAgentTools` builds its tools once) has the call refused with an error
   * the model reads. Evaluated per call, as the signed-in user — for a remote
   * caller, the user its credential resolved to.
   */
  feature?: FeatureKey;
};

/** The model's parsed `input`, as a derived `body` field is handed it. */
export type McpInputValue<I> = [I] extends [undefined] ? {} : I extends AnySchema ? Infer<I> : {};

/**
 * One body field the server fills (#1492): a fixed value, or a function of
 * the model's parsed `input` and the call, as a param binder gets it. A
 * function that answers `undefined` leaves the field out. See `BodyInputMeta`.
 */
export type McpBodyField<V = unknown, In = any> =
  | V
  | ((input: In, call: McpCallContext) => V | undefined | Promise<V | undefined>);

/**
 * The fields `body` declares, each checked against the route's body: a key it
 * does not have, or a binary one (a file goes through `files`), is `never`.
 */
type BodyFields<B, I, BK extends string> = {
  [K in BK]: IsLoose<B> extends true
    ? McpBodyField<unknown, McpInputValue<I>>
    : K extends keyof JsonBody<B>
      ? McpBodyField<JsonBody<B>[K], McpInputValue<I>>
      : never;
};

/**
 * `input` is the fields the model fills, `body` the ones the server does; the
 * two together are what the route is sent. `input` is checked against the
 * route's body minus the fields `body` declares, so a required field `body`
 * fills is not asked of the model, and one both declare is refused.
 *
 * `BK` is inferred from `body`'s keys alone, which a literal states even while
 * its functions are still waiting for `input`'s type — through a mapped type
 * over `BK` rather than one over `keyof` an inferred record, which TypeScript
 * does not infer from a literal whose every field is such a function. That is
 * also why `body` is a record of fields rather than one function building the
 * whole body: the checks on `input` run before such a function is looked at,
 * so they could not know which fields it fills.
 *
 * `input` is required as soon as that remainder has a required field. Leaving
 * it optional there would let `I` default to `undefined`, which `InputCheck`
 * has nothing to compare, so a route exposed without a schema would compile,
 * offer the model `{}`, and answer every call with a 400 — and a body-less
 * route that later gains a required field would keep a green build. A body
 * whose fields are all optional, or that has none, may leave it out; so may a
 * loose body, which states no fields to require.
 */
type BodyInputMeta<B, I, BK extends string> = {
  /**
   * The JSON fields the model fills in. Checked against the route's body
   * minus its binary fields and the fields `body` fills. Must be an
   * `s.object(...)`.
   */
  input?: I & NoInfer<InputCheck<I, B, BK>>;
  /**
   * Body fields the server fills before the route runs, never the model
   * (#1492): each one is absent from the tool's input schema, and set here
   * from a fixed value or a function of the model's parsed `input` and the
   * call. For a marker an edit form sends beside a value, or a constant
   * naming where the call came from:
   *
   * ```ts
   * input: s.object({ name: s.string().optional() }),
   * body: {
   *   nameChanged: (input) => (input.name !== undefined ? "true" : undefined),
   *   source: "mcp",
   * },
   * ```
   *
   * Each field is checked against the route's body, as `input` is. A
   * function is handed the model's parsed `input` and, second, the whole
   * call, as a param binder gets it — the caller, the tool and the run's
   * `ToolContext` — and its answer is sent as the field, in the body or the
   * query of a GET; `undefined` leaves the field out. It refuses the call
   * as a param binder does: an `McpToolError` or a `ToolRefusal` it throws
   * reaches the model, and any other throw is the server's failure, logged.
   * Files are set through `files`, path params through `params`.
   */
  body?: BodyFields<B, I, BK>;
} & NoInfer<InputRequired<B, BK>>;

type InputRequired<B, BK extends PropertyKey> =
  IsLoose<B> extends true ? unknown : {} extends ModelBody<B, BK> ? unknown : { input: unknown };

/**
 * What `result` is handed beside the route's answer: the whole call, as the
 * binders and the `credentials` hook get it — the tool, the model's parsed
 * arguments, the caller and the run's `ToolContext`.
 */
export type McpResultContext = McpCallContext;

/**
 * Turns the route's answer into what the model is shown. See `ResultMeta`.
 */
export type McpResultProjection<D = any, P = unknown> = (
  data: D,
  call: McpResultContext,
) => P | Promise<P>;

/**
 * An `output` without a `result` must describe what the route answers.
 * Checked one way — the answer must be assignable to the schema's type — so a
 * schema that names fewer fields than the route answers is fine (parsing
 * drops the rest), and one naming a field the route does not have, or with a
 * different type, is not. A route whose answer type is unknown is not checked.
 */
type OutputCheck<O, P> =
  IsAny<P> extends true
    ? unknown
    : unknown extends P
      ? unknown
      : O extends AnySchema
        ? [P] extends [Infer<O>]
          ? unknown
          : { "output does not describe what the route answers": Infer<O> }
        : unknown;

/** What `result` must return: anything, or what `output` describes when it is set. */
type ResultReturn<O> = O extends AnySchema ? Infer<O> | Promise<Infer<O>> : unknown;

/**
 * Two shapes, told apart by whether `result` is there, because `output`
 * describes a different thing in each: what `result` returns, or what the
 * route answers.
 *
 * `result`'s return is checked against `output` through its contextual type
 * rather than by inferring it and comparing afterwards. A type parameter for
 * it would have to be inferred from a context-sensitive function, and any
 * check that mentioned it beside `output` fixed it to its default first.
 */
type ResultMeta<H, O, RR> =
  | {
      /**
       * Trims or reshapes the route's 2xx JSON before the model sees it.
       * Routes are written for a UI and answer whole records; a model needs a
       * few fields of them, and every other one costs context on every call.
       *
       * ```ts
       * result: (pages) => pages.map(({ path, title }) => ({ path, title })),
       * ```
       *
       * A 4xx is not passed through it: a refusal reaches the model as the
       * route wrote it. A throw is the server's failure, logged, and the model
       * is told only that the tool failed.
       */
      result: (
        data: DataOf<H>,
        call: McpResultContext,
      ) => [O] extends [undefined] ? RR : ResultReturn<O>;
      /**
       * The shape of what `result` returns. The return is parsed with it,
       * which drops every field it does not declare. It is the descriptor's
       * `outputSchema`, and the `AgentTool`'s. A value that does not parse is
       * the server's failure.
       */
      output?: O;
    }
  | {
      result?: never;
      /**
       * The shape of what the route answers. The answer is parsed with it,
       * which drops every field it does not declare, so an `output` alone is
       * a projection too: it may name fewer fields than the route answers,
       * never one it does not have. It is the descriptor's `outputSchema`, and
       * the `AgentTool`'s. An answer that does not parse is the server's
       * failure.
       */
      output?: O & NoInfer<OutputCheck<O, DataOf<H>>>;
    };

/**
 * `toolInput` must not share a key with the route's body, or with `input`
 * (#1501): a field is either the route's or the tool's, never silently both.
 */
type ToolInputCheck<B, I, TI> = TI extends AnySchema
  ? [Extract<keyof Infer<TI>, IsLoose<B> extends true ? never : keyof B>] extends [never]
    ? [Extract<keyof Infer<TI>, keyof McpInputValue<I>>] extends [never]
      ? unknown
      : { "toolInput has fields input has": Extract<keyof Infer<TI>, keyof McpInputValue<I>> }
    : {
        "toolInput has fields the route's body has": Extract<
          keyof Infer<TI>,
          IsLoose<B> extends true ? never : keyof B
        >;
      }
  : unknown;

type ToolInputMeta<B, I, TI> = {
  /**
   * Fields only the tool reads, never sent to the route (#1501): a
   * confirmation a param binder checks (the record's `name` beside its id),
   * or a tool-side option `result` acts on (`waitSeconds`). They are listed
   * in the tool's input schema beside `input`'s, reach `call.input` (param
   * and file binders, `body` functions, `result`, `onCall`), and are left out
   * of the body or query the route is sent. Must be an `s.object(...)`; a key
   * the route's body has, or `input` has, is a type error, and one a param's
   * `as` or a file uses is refused at boot.
   *
   * ```ts
   * toolInput: s.object({ name: s.string().optional().describe("The item's name, as the read tool showed it") }),
   * ```
   */
  toolInput?: TI & NoInfer<ToolInputCheck<B, I, TI>>;
};

/**
 * `approvalMessage` (#1509), typed by the tool's input: for a route, what the
 * model sends (`McpToolInput`); for a native tool, the tool's own input.
 */
type ApprovalMessageMeta<In> = {
  /**
   * The question a remote MCP client's user is asked before this call runs,
   * written from the call: its parsed input, and `call` (the caller, the
   * request, the tool). Replaces the transport's own text ("Allow … to run?"
   * with the description and the arguments) for a `requiresApproval` tool,
   * so the user reads what this call does rather than what the tool does in
   * general:
   *
   * ```ts
   * requiresApproval: true,
   * approvalMessage: ({ model, seconds }) =>
   *   `This makes a ${seconds} second video with ${model} and uses ${credits(model, seconds)} credits.`,
   * ```
   *
   * Answer `null` for a call that needs no question: it runs without one
   * (`onCall`: `approved: false`, `approvalAsked: false`), so a tool can ask
   * only for the calls that matter (a cost over a limit, a delete of many).
   *
   * Answer `{ message, state }` to hand the approved call what the question
   * was written from (#1542): a client may bring the answer minutes later, in
   * a request of its own, when a second lookup could find something else. The
   * call reads it as `call.approvalState`, typed `unknown`, wherever it is
   * given the call (a `body` function, a binder, `result`, a native tool's
   * `remote.context`). It is absent when the user was not asked. `state` is
   * JSON of at most 1 KB, signed but readable by the client.
   *
   * ```ts
   * body: { resolution: (_, call) => (call.approvalState as Quote | undefined)?.resolution },
   * approvalMessage: async ({ model }) => {
   *   const quote = await quoteFor(model);
   *   return { message: `This uses ${quote.credits} credits.`, state: quote };
   * },
   * ```
   *
   * Asked only when the user is about to be asked, once per question. It
   * fails closed: a throw, an answer that is not a non-empty string, or a
   * `state` that is too large or not JSON, refuses the call (logged, and reported to `onCall` as an error), which
   * does not run. Only a tool that requires approval may have one; any other
   * is refused at boot. An in-process agent never reads it: its approval is
   * the chat's (`approvalPreview`).
   */
  approvalMessage?: (
    input: In,
    call: McpCallContext,
  ) => McpApprovalQuestion | Promise<McpApprovalQuestion>;
  /**
   * What a remote call does when its client cannot be asked (#1515): a modern
   * client that declares no `elicitation`, a legacy one that did not at
   * `initialize`. `"refuse"` (the default) is today's behaviour: the call
   * does not run. `"run"` runs it without a question, for a tool that asks
   * where it can and must still work on a host that cannot, such as a
   * confirmation of a cost; `approvalMessage` is not called for it, so it
   * costs nothing and cannot fail the call (#1517). `onCall` reports it with `approved: false` and
   * `approvalAsked: false`. Only for a tool that requires approval.
   *
   * A function decides per call (#1526), from the parsed input and the call,
   * whose `client` is what the client declared. `"run"` runs it as above.
   * `{ result, _meta }` answers it without running the route, so a client
   * that draws MCP Apps can ask its user with a card: the model reads
   * `result`, sent (and held to `output`) as a route's is, and the client
   * gets `_meta`. `onCall` reports that as `denied` for `approval-required`.
   *
   * ```ts
   * approvalUnavailable: ({ seconds }, { client }) =>
   *   drawsApps(client)
   *     ? { result: { status: "needs-confirmation" }, _meta: { card: quote(seconds) } }
   *     : "run",
   * ```
   *
   * It fails closed: a throw refuses the call. An `McpToolError`'s message
   * reaches the model, and its `reason` `onCall`; anything else is logged.
   */
  approvalUnavailable?:
    | "refuse"
    | "run"
    | ((input: In, call: McpUnaskedCall) => McpUnaskedAnswer | Promise<McpUnaskedAnswer>);
  /**
   * `true` puts an "Approve" box in the question a remote client shows, which
   * must be ticked as well as the question accepted (#1548). Without it,
   * accepting is the yes. Meant for a call that deserves a second step: a user
   * who accepts and misses the box has not approved (`onCall`:
   * `approval-unconfirmed`). Only for a tool that requires approval.
   */
  approvalCheckbox?: boolean;
};

/**
 * `task` (#1533), typed by what the route answers and what the tool does.
 */
type TaskMeta<Data, Result> = {
  /**
   * Lets a remote client follow work the route starts, instead of the model
   * asking a second tool how it is going: MCP's tasks extension. Read only
   * for a client that declares `io.modelcontextprotocol/tasks`; every other
   * one, and an in-process agent, is answered as if it were not here.
   *
   * ```ts
   * "make-video": this.fromApiRoute("POST", "/videos", {
   *   description: "Makes a video",
   *   input: s.object({ prompt: s.string() }),
   *   task: {
   *     start: (job) => (job.status === "running" ? { taskId: job.id, pollIntervalMs: 5000 } : null),
   *     get: async (id, caller) => videoTask(await Job.of(caller.req.ctx().user, id)),
   *     cancel: async (id, caller) => videoTask(await Job.stop(caller.req.ctx().user, id)),
   *   },
   * }),
   * ```
   *
   * gemi stores nothing: the id is the app's, and the app's own record of the
   * work is the only one, so a restart or another instance answers the same.
   */
  task?: {
    /**
     * Asked once the route has answered 2xx, in place of `result`, with the
     * route's JSON and the call. The route has run as ever, its middleware
     * and the approval included, and should have only started the work.
     * `null` when there is nothing to follow (it is done already, or was
     * turned down): the call is then answered as it is without tasks.
     */
    start: McpToolTask<Data, Result>["start"];
    /**
     * Where the work is. `null` when there is none by that id, or none the
     * caller may see. gemi has checked that the credential is the one that
     * started it, and still reaches the tool; whether its user may still see
     * the work is the app's to check, as in a route. A throw is logged and
     * answered as an internal error, which a client may ask again after.
     */
    get: McpToolTask<Data, Result>["get"];
    /**
     * The user's answers to the questions an `input_required` state asked, by
     * key. Needed by a task that asks any. Ignore a key that is not open: the
     * client may send an answer twice.
     */
    update?: McpToolTask<Data, Result>["update"];
    /**
     * The client asks for the work to stop. Answers where it is then, which
     * need not be `cancelled` yet. Without it a cancel is acknowledged and
     * the work goes on.
     */
    cancel?: McpToolTask<Data, Result>["cancel"];
  };
};

export type McpRouteMeta<
  H,
  K,
  I,
  O = undefined,
  P = {},
  F = {},
  T = readonly string[],
  RR = never,
  BK extends string = never,
  TI = undefined,
> = MetaBase<T> &
  ApprovalMessageMeta<NoInfer<McpToolInput<I, K, P, F, TI>>> &
  BodyInputMeta<BodyOf<H>, I, BK> &
  ToolInputMeta<BodyOf<H>, I, TI> &
  ParamsMeta<K, P> &
  FilesMeta<BodyOf<H>, F> &
  ResultMeta<H, O, RR> &
  TaskMeta<DataOf<H>, NoInfer<McpToolOutput<H, O, RR>>>;

// --- the tool's types, for the client (#771) ---------------------------------

/**
 * What the model sends a tool, as the registry builds its `inputSchema`: the
 * `input` schema's fields, a string for every `"input"` path param (optional
 * when the url makes it optional) and every `"input"` file field (optional when
 * declared `this.optionalFile("input")`), and the
 * model-facing field of every `this.param(...)`, under its `as` or the param's
 * own name, and `toolInput`'s fields (#1501). Bound params and files are not in it.
 */
export type McpToolInput<I, K, P, F, TI = undefined> = Prettify<
  ([I] extends [undefined] ? {} : I extends AnySchema ? Infer<I> : {}) &
  ([TI] extends [undefined] ? {} : TI extends AnySchema ? Infer<TI> : {}) & {
    [X in keyof ParamsOf<K> as X extends keyof P
      ? P[X] extends "input"
        ? X
        : never
      : never]: string;
  } & {
    -readonly [X in keyof P as P[X] extends McpModelParam<any, infer As>
      ? As extends undefined
        ? X
        : As
      : never]-?: P[X] extends McpModelParam<infer V, any> ? V : never;
  } & {
    -readonly [X in keyof F as F[X] extends "input" ? X : never]-?: string;
  } & {
    -readonly [X in keyof F as F[X] extends McpOptionalFile<"input"> ? X : never]?: string;
  }
>;

/**
 * What a tool answers: what `output` describes when it is set, else what
 * `result` returns when there is one, else the route's own answer.
 */
export type McpToolOutput<H, O, RR> = [O] extends [undefined]
  ? [RR] extends [never]
    ? DataOf<H>
    : Awaited<RR>
  : O extends AnySchema
    ? Infer<O>
    : unknown;

/** The runtime shape of a meta, generics erased. */
export type McpRouteMetaRuntime = {
  description: string;
  input?: AnySchema;
  tags?: readonly string[];
  requiresApproval?: boolean;
  title?: string;
  annotations?: McpToolAnnotations;
  _meta?: Record<string, unknown>;
  askForScope?: boolean;
  feature?: string;
  params?: Record<string, McpParamDeclaration>;
  files?: Record<string, McpFileDeclaration>;
  body?: Record<string, McpBodyField>;
  toolInput?: AnySchema;
  result?: McpResultProjection;
  output?: AnySchema;
  approvalMessage?: McpApprovalMessage;
  approvalUnavailable?: McpApprovalUnavailable;
  approvalCheckbox?: boolean;
  task?: McpToolTask;
};

/**
 * One exposed route: what `fromApiRoute` returns and `routes` holds. Plain
 * data; the registry turns it into a tool descriptor once it can see the
 * route table.
 */
export class McpRouteDeclaration<
  M extends McpMethod = McpMethod,
  K extends string = string,
  Input = unknown,
  Output = unknown,
  Tags extends readonly string[] = readonly string[],
> {
  readonly __internal_brand = "McpRoute";
  /**
   * Types only, never set: the tool's input, output and tags, which
   * `toAgentTools` reads off a typed router to type its `AgentTool`s (#771).
   */
  declare readonly __tool?: { input: Input; output: Output; tags: Tags };

  constructor(
    readonly method: M,
    readonly url: K,
    readonly meta: McpRouteMetaRuntime,
  ) {}
}

// --- native tools (#759) -----------------------------------------------------

/**
 * How a native tool runs for a remote MCP client. Its presence is the opt-in:
 * a native tool without it is the local agents' only, never listed to a remote
 * caller and refused as unknown when one names it.
 */
export type McpNativeToolRemote<Progress = unknown, Ctx = AgentContext> = {
  /**
   * The `AgentContext` the tool's `ctx.context` is for a remote call, built
   * from the call: `caller.principal` is the credential's user and scopes,
   * `req` the request to the MCP endpoint (its `req.ctx().user` is that same
   * user), `input` the parsed arguments. `call.ctx` is absent here: it is what
   * this builds.
   *
   * It is the server deciding what the call is for, as `AgentController.context()`
   * does for a chat, so it must not be read off the arguments without the
   * same check a route would make. A throw is the server's failure, logged.
   *
   * Typed as the tool's own context when it declares one (#1019): a tool
   * made with `withContext<Ctx>().tool` needs a `Ctx` here, functions
   * included.
   */
  context: (call: McpCallContext) => Ctx | Promise<Ctx>;
  /**
   * Turns one of the tool's yields into an MCP progress notification, or
   * `undefined` to send none for it. `n` counts the yields, from 1.
   *
   * Without it, a yield with a numeric `progress` is sent as it is (with its
   * `total` and `message`), a string is sent as the message, and anything
   * else as `{ progress: n }`, with its `message` when it has a string one.
   */
  progress?: (value: Progress, n: number) => ProgressUpdate | undefined;
};

/** What `McpRouter.fromTool` takes beside the tool. Everything is optional. */
export type McpNativeToolMeta<
  T = readonly string[],
  Progress = unknown,
  Ctx = AgentContext,
  Input = any,
> = ApprovalMessageMeta<Input> & {
  /** Overrides the tool's own description, for the registry's audience. */
  description?: string;
  /** As for a route: the filter's, the namespaces' and the scopes' tags. */
  tags?: T;
  /** A name for a client to show. The model is still given the `routes` key. */
  title?: string;
  /**
   * MCP's hints, exactly as written: a native tool has no verb to imply any,
   * so an unannotated one is what MCP assumes — not read-only, possibly
   * destructive.
   */
  annotations?: McpToolAnnotations;
  /**
   * The tool's `_meta`, listed as written in the remote `tools/list` entry
   * (#1490). As for a route: advice to the client, which changes no
   * authorization, scope or validation.
   */
  _meta?: Record<string, unknown>;
  /**
   * Shows the tool to a remote client whose grant lacks its scope, and asks
   * the user for it when it is called (#1540). As for a route.
   */
  askForScope?: boolean;
  /**
   * `true` asks the user before the tool runs even when the tool itself does
   * not. A tool that requires approval keeps requiring it: `false` there is
   * refused at boot rather than quietly dropping the question.
   */
  requiresApproval?: boolean;
  /** Lets a remote MCP client list and call the tool. See `McpNativeToolRemote`. */
  remote?: McpNativeToolRemote<Progress, Ctx>;
};

/** The runtime shape of a native tool's meta, generics erased. */
export type McpNativeToolMetaRuntime = {
  description?: string;
  tags?: readonly string[];
  title?: string;
  annotations?: McpToolAnnotations;
  _meta?: Record<string, unknown>;
  askForScope?: boolean;
  requiresApproval?: boolean;
  remote?: McpNativeToolRemote<any, any>;
  approvalMessage?: McpApprovalMessage;
  approvalUnavailable?: McpApprovalUnavailable;
  approvalCheckbox?: boolean;
};

/**
 * One native tool: what `fromTool` returns and `routes` holds beside the
 * route declarations. Plain data, resolved by the registry at boot.
 */
export class McpToolDeclaration<
  Input = unknown,
  Output = unknown,
  Tags extends readonly string[] = readonly string[],
  Progress = never,
> {
  readonly __internal_brand = "McpTool";
  /** Types only, never set: what `toAgentTools` reads off a typed router. */
  declare readonly __tool?: { input: Input; output: Output; tags: Tags; progress: Progress };

  constructor(
    readonly tool: AnyAgentTool,
    readonly meta: McpNativeToolMetaRuntime,
  ) {}
}

// --- one route, several audiences (#1018) --------------------------------------

/** How an audience re-cases the base name. See `McpAudienceMeta.casing`. */
export type McpNameCasing = "camel" | "snake" | "kebab";

type PushWord<A extends string[], W extends string> = W extends "" ? A : [...A, W];

/**
 * The words of a name, lower-cased: split at `_`, `-`, spaces and before each
 * capital. `listPages`, `list_pages` and `list-pages` are all
 * `["list", "pages"]`. A run of capitals is a word per letter (`readURL` is
 * `read_u_r_l`), so a base name is best written in snake_case.
 */
type NameWords<S extends string, W extends string = "", A extends string[] = []> =
  S extends `${infer C}${infer Rest}`
    ? C extends "_" | "-" | " "
      ? NameWords<Rest, "", PushWord<A, W>>
      : C extends Lowercase<C>
        ? NameWords<Rest, `${W}${C}`, A>
        : NameWords<Rest, Lowercase<C>, PushWord<A, W>>
    : PushWord<A, W>;

type JoinWords<A extends string[], Sep extends string> = A extends [
  infer H extends string,
  ...infer T extends string[],
]
  ? T extends []
    ? H
    : `${H}${Sep}${JoinWords<T, Sep>}`
  : "";

type CamelWords<A extends string[]> = A extends [infer H extends string, ...infer T extends string[]]
  ? `${H}${JoinWords<{ [I in keyof T]: Capitalize<T[I]> }, "">}`
  : "";

/** `name` in `casing`, as `recaseName` computes it at runtime. */
export type McpCasedName<N extends string, C extends McpNameCasing> = C extends "camel"
  ? CamelWords<NameWords<N>>
  : C extends "snake"
    ? JoinWords<NameWords<N>, "_">
    : JoinWords<NameWords<N>, "-">;

function nameWords(name: string): string[] {
  const words: string[] = [];
  let word = "";
  for (const c of name) {
    if (c === "_" || c === "-" || c === " ") {
      if (word) words.push(word);
      word = "";
    } else if (c === c.toLowerCase()) {
      word += c;
    } else {
      if (word) words.push(word);
      word = c.toLowerCase();
    }
  }
  if (word) words.push(word);
  return words;
}

/** @internal The runtime twin of `McpCasedName`. */
export function recaseName(name: string, casing: McpNameCasing): string {
  const words = nameWords(name);
  if (casing === "snake") return words.join("_");
  if (casing === "kebab") return words.join("-");
  return words.map((word, i) => (i === 0 ? word : word[0].toUpperCase() + word.slice(1))).join("");
}

/**
 * One audience of `fromApiRouteFor`: its tool's name, and whatever of the
 * shared declaration it says differently. Every key is optional; each one
 * given replaces the shared one, except `params` and `files`, which are merged
 * field by field (the audience's win).
 *
 * The audience's own key (`agent`, `remote`) is a label for the reader. gemi
 * gives it no meaning: who sees the tool is still its tags, the router's
 * scopes and `toAgentTools`' filters.
 */
export type McpAudienceMeta<D = any> = {
  /**
   * The tool's name, verbatim. Wins over `casing`. Without either, the tool
   * takes the base `name` as it is written.
   */
  name?: string;
  /**
   * Derives the tool's name from the base `name`: `"camel"` (`listPages`),
   * `"snake"` (`list_pages`) or `"kebab"` (`list-pages`). Words split at `_`,
   * `-` and before each capital.
   */
  casing?: McpNameCasing;
  /**
   * Replaces the shared description; a function is handed the shared one, for
   * an audience that adds a sentence or rewrites it. Required when there is no
   * shared description.
   */
  description?: string | ((shared: string) => string);
  title?: string;
  tags?: readonly string[];
  requiresApproval?: boolean;
  annotations?: McpToolAnnotations;
  /** Replaces the shared `_meta`, as a whole (#1490). */
  _meta?: Record<string, unknown>;
  askForScope?: boolean;
  feature?: FeatureKey;
  input?: AnySchema;
  /** Merged over the shared `params`, param by param. */
  params?: Record<string, McpParamDeclaration>;
  /** Merged over the shared `files`, field by field. */
  files?: Record<string, McpFileDeclaration>;
  /** Replaces the shared `result`. Handed the route's answer and the call. */
  result?: (data: D, call: McpResultContext) => unknown;
  output?: AnySchema;
};

type Own<T, Key extends PropertyKey, Fallback> = Key extends keyof T ? T[Key] : Fallback;

type MergedParams<P, A1> = Prettify<Omit<P, keyof Own<A1, "params", {}>> & Own<A1, "params", {}>>;
type MergedFiles<F, A1> = Prettify<Omit<F, keyof Own<A1, "files", {}>> & Own<A1, "files", {}>>;

/**
 * Every path param declared, shared or the audience's own, and none the url
 * does not have among the audience's own (the shared ones are checked where
 * they are written).
 */
type AudienceParamsCheck<K, MP, AP> = string extends keyof ParamsOf<K>
  ? unknown
  : [Exclude<keyof ParamsOf<K>, keyof MP>] extends [never]
    ? [Exclude<keyof AP, keyof ParamsOf<K>>] extends [never]
      ? unknown
      : { "params the url does not have": Exclude<keyof AP, keyof ParamsOf<K>> }
    : { "path params left undeclared": Exclude<keyof ParamsOf<K>, keyof MP> };

type AudienceInputCheck<B, I, A1> = "input" extends keyof A1
  ? { input: InputCheck<A1["input"], B> }
  : [I] extends [undefined]
    ? IsLoose<B> extends true
      ? unknown
      : {} extends JsonBody<B>
        ? unknown
        : { input: Schema<JsonBody<B>> }
    : unknown;

type RequiredDeclaredOptional<B, MF> = {
  [X in keyof MF]: MF[X] extends McpOptionalFile<any>
    ? X extends OptionalBinaryKeys<B>
      ? never
      : X
    : never;
}[keyof MF];

type AudienceFilesCheck<B, MF> =
  IsLoose<B> extends true
    ? unknown
    : [Exclude<BinaryKeys<B>, keyof MF>] extends [never]
      ? [Exclude<keyof MF, BinaryKeys<B>>] extends [never]
        ? [RequiredDeclaredOptional<B, MF>] extends [never]
          ? unknown
          : {
              "optionalFile on a field the route's body requires": RequiredDeclaredOptional<B, MF>;
            }
        : { "files the route's body does not have": Exclude<keyof MF, BinaryKeys<B>> }
      : { "file fields left undeclared": Exclude<BinaryKeys<B>, keyof MF> };

/**
 * What an audience's `result` returns: its own, else the shared one's (`SR`).
 * `never` is no `result` at all.
 */
type AudienceResult<A1, SR> = "result" extends keyof A1
  ? A1["result"] extends (...args: any[]) => infer X
    ? Awaited<X>
    : never
  : Awaited<SR>;

/**
 * What an audience's tool returns must be what its `output` (its own, or the
 * shared one) describes: its `result`'s return — its own, or the shared one's —
 * or, without a `result`, the route's answer.
 */
type AudienceOutputCheck<H, MR, MO> = [MO] extends [undefined]
  ? unknown
  : MO extends AnySchema
    ? unknown extends OutputCheck<MO, [MR] extends [never] ? DataOf<H> : MR>
      ? unknown
      : {
          "output does not describe what the tool answers (its result's return, or the route's answer)": Infer<MO>;
        }
    : unknown;

type AudienceDescriptionCheck<D> = [D] extends [undefined] ? { description: string } : unknown;

/** Every audience, checked as the `fromApiRoute` call it expands to would be. */
type AudienceCheck<H, K, A1, I, P, F, SR, O, D> = AudienceParamsCheck<
  K,
  MergedParams<P, A1>,
  Own<A1, "params", {}>
> &
  AudienceInputCheck<BodyOf<H>, I, A1> &
  AudienceFilesCheck<BodyOf<H>, MergedFiles<F, A1>> &
  AudienceOutputCheck<H, AudienceResult<A1, SR>, Own<A1, "output", O>> &
  AudienceDescriptionCheck<D>;

/**
 * Each audience's check, by audience.
 *
 * `unknown` while `A` is still its constraint, which is what it is while the
 * `result`s and binders inside it are contextually typed. A check that failed
 * there (the constraint's `params` are any string) would make the literal
 * unassignable before `A` is inferred, and `A` would then be left at its
 * constraint, losing every tool name and type.
 */
type AudiencesCheck<H, K, A, I, P, F, SR, O, D> = string extends keyof A
  ? unknown
  : { [X in keyof A]: AudienceCheck<H, K, A[X], I, P, F, SR, O, D> };

/** The tool name an audience ends up with. */
export type McpAudienceName<N extends string, A1> = A1 extends { name: infer S extends string }
  ? S
  : A1 extends { casing: infer C extends McpNameCasing }
    ? McpCasedName<N, C>
    : N;

type AudienceOutput<H, MR, MO> = [MO] extends [undefined]
  ? [MR] extends [never]
    ? DataOf<H>
    : MR
  : MO extends AnySchema
    ? Infer<MO>
    : unknown;

/** What `fromApiRouteFor` returns: one declaration per audience, by tool name. */
export type McpAudienceDeclarations<
  M extends McpMethod,
  K extends string,
  H,
  N extends string,
  A,
  I,
  P,
  F,
  SR,
  O,
  T,
> = {
  [X in keyof A as McpAudienceName<N, A[X]>]: McpRouteDeclaration<
    M,
    K,
    McpToolInput<Own<A[X], "input", I>, K, MergedParams<P, A[X]>, MergedFiles<F, A[X]>>,
    AudienceOutput<H, AudienceResult<A[X], SR>, Own<A[X], "output", O>>,
    Own<A[X], "tags", T> extends readonly string[] ? Own<A[X], "tags", T> : readonly string[]
  >;
};

/** What `fromApiRouteFor` takes. See `McpRouter.fromApiRouteFor`. */
export type McpAudienceRouteMeta<H, K, N extends string, A, I, O, P, F, SR, D, T> = {
  /**
   * The base name, which each audience takes verbatim, re-cases (`casing`) or
   * replaces (`name`).
   */
  name: N;
  /** Shared by every audience that does not give its own. */
  description?: D;
  title?: string;
  tags?: T;
  requiresApproval?: boolean;
  annotations?: McpToolAnnotations;
  /** Shared by every audience that does not give its own (#1490). */
  _meta?: Record<string, unknown>;
  askForScope?: boolean;
  feature?: FeatureKey;
  /** As `fromApiRoute`'s, checked against the route's body. */
  input?: I & NoInfer<InputCheck<I, BodyOf<H>>>;
  /** The params every audience shares; each audience adds or replaces its own. */
  params?: P & NoInfer<{ [X in Exclude<keyof P, keyof ParamsOf<K>>]: never }>;
  files?: F;
  /**
   * The audiences, each one tool. See `McpAudienceMeta`. Each is checked as
   * the `fromApiRoute` call it stands for, shared parts merged in.
   */
  audiences: A & NoInfer<AudiencesCheck<H, K, A, I, P, F, SR, O, D>>;
} & ResultMeta<H, O, SR>;

/**
 * Which of an app's API routes a model may call, declared by reference.
 *
 * ```ts
 * export default class extends McpRouter {
 *   routes = {
 *     "create-product": this.fromApiRoute("POST", "/:orgId/products", {
 *       description: "Create a product for the user's organization",
 *       input: s.object({ name: s.string(), price: s.number() }),
 *       params: { orgId: (req) => orgIdOf(req) },
 *       files: { image: "input" },
 *     }),
 *   };
 * }
 * ```
 *
 * Each key of `routes` is the tool's name, as the model and — in v2 — a remote
 * client see it, so it is a contract: renaming one breaks whoever hardcoded
 * it. It is used verbatim, never derived, and must be a valid tool name
 * (`[A-Za-z0-9_-]`, at most 64).
 *
 * Exposing a route grants a model reachability, not authority: every call is
 * dispatched through the route's own middleware as the user who started the
 * run. See `McpRegistry`.
 *
 * `R` is the route table the urls are checked against. An app leaves it at its
 * default, `McpRoutes`, which `gemi.d.ts` fills from its own api router.
 */
export class McpRouter<R = McpRoutes> {
  static __brand = "McpRouter";

  routes: Record<string, McpRouteDeclaration | McpToolDeclaration<any, any, any, any>> = {};

  /**
   * The scopes a remote caller's credential can carry, and the tools each one
   * reaches (#762). A remote caller sees, and can call, only the tools a scope
   * it carries reaches; a local caller — an agent in this server — sees every
   * tool, as before.
   *
   * ```ts
   * scopes = {
   *   "pages:read": { description: "Read your site's pages", tags: ["read"] },
   *   "pages:write": { description: "Edit your site's pages", tags: ["write"] },
   *   "site:publish": { description: "Publish your site", names: ["publish-site"] },
   * };
   * ```
   *
   * Each key is an OAuth scope; `description` is what the consent screen
   * shows. Left undeclared, the router has one scope, `"mcp"`, that reaches
   * every tool. A tag or name no tool has, or a scope that reaches nothing,
   * fails the boot.
   *
   * A scope narrows what a credential can reach; it never widens it. Every
   * call still runs as the credential's user, through the route's own
   * middleware.
   */
  scopes?: Record<string, McpScope>;

  /**
   * The app's own credentials for one tool call, sent beside the access token
   * of the user who started the run. Optional; without it a tool call carries
   * gemi's access token and nothing else.
   *
   * For routes whose middleware reads something gemi does not know about: a
   * cookie naming an anonymous owner, or a header the app signs per run so a
   * route can check what this run may touch.
   *
   * ```ts
   * credentials({ req, ctx }: McpCallContext) {
   *   return {
   *     cookies: { owner: req.cookies.get("owner") },
   *     headers: { "x-run-grant": signGrant(ctx?.runId) },
   *   };
   * }
   * ```
   *
   * Nothing of the initiator's is forwarded unless it is returned here, value
   * by value. `access_token`, `Cookie`, `Host`, `User-Agent`, the body's
   * framing headers and `x-forwarded-*` cannot be set: the identity stays the
   * initiator's, and the call fails on the server, logged, if one is returned.
   * For a remote caller (`call.caller.kind === "remote"`) `Authorization` is
   * refused too: the client's token is for the MCP endpoint, and is never
   * passed on.
   * The route's middleware still decides what a credential is worth, so this
   * can reach nothing a direct request carrying the same values could not.
   */
  credentials?(call: McpCallContext): McpCredentials | undefined | Promise<McpCredentials | undefined>;

  /**
   * A path param the model names in its own terms, for `params` (#767).
   *
   * ```ts
   * params: {
   *   pageId: this.param({
   *     as: "page",
   *     input: s.string().nullable().describe("A page path, like /about, or null for this chat's page"),
   *     bind: (path, _req, { ctx }) => pageIdFor(ctx, path),
   *   }),
   * }
   * ```
   *
   * The tool's input schema has `page`, described as written, and no `pageId`.
   * `bind` gets the model's value, parsed and typed by `input`, and answers the
   * segment; a `McpToolError` it throws reaches the model. The answer is then
   * treated exactly as a model-supplied segment would be: encoded as one
   * segment and dispatched through the route's own middleware, which decides
   * whether the caller may reach it.
   *
   * The result is plain data and can be shared by several tools: declare it as
   * a field above `routes` and use it in each.
   */
  param<S extends AnySchema, const As extends string | undefined = undefined>(
    options: McpModelParamOptions<S, As>,
  ): McpModelParam<Infer<S>, As> {
    return new McpModelParam(options.as, options.input, options.bind);
  }

  /**
   * Declares a file field the route may go without (#1491), for a body field
   * like `logo?: File`:
   *
   * ```ts
   * "update-item": this.fromApiRoute("PUT", "/items/:itemId", {
   *   description: "Rename an item, and optionally replace its logo.",
   *   input: s.object({ name: s.string() }),
   *   params: { itemId: "input" },
   *   files: { logo: this.optionalFile("input") },
   * }),
   * ```
   *
   * With `"input"`, the model (or a remote caller) may send a file or nothing.
   * With a binder, its `undefined` sends no file; remotely the field is never
   * sent, and the tool is still offered. See `McpOptionalFile`.
   */
  optionalFile<const D extends McpFileBinder | "input">(binder: D): McpOptionalFile<D> {
    return new McpOptionalFile(binder);
  }

  /**
   * Registers an `AgentTool` as a tool of the registry (#759): an operation
   * that is not one route — it composes several, runs a model, or reports
   * progress while it works — listed, filtered, scoped and projected beside the
   * routes.
   *
   * ```ts
   * routes = {
   *   "build-page": this.fromTool(buildPageTool, {
   *     tags: ["pages"],
   *     remote: { context: ({ caller }) => ({ userId: caller.req.ctx().user.id }) },
   *   }),
   * };
   * ```
   *
   * The `routes` key is the tool's name, as for a route. Its input schema,
   * output schema, `requiresApproval`, `timeoutMs` and `async` are the tool's.
   * It must be a server tool with a fixed `inputSchema`: the registry lists
   * one schema to every caller, so a per-run schema is refused at boot.
   *
   * For an agent in this server (`toAgentTools`) the tool runs with the run's
   * own `ToolContext`, exactly as if the agent held it directly: its yields
   * are `tool-progress`, its jobs are background jobs. For a remote MCP client
   * it runs only when `remote` is set. See `McpNativeToolRemote`.
   *
   * Inside, `mcpCallOf(ctx)` answers the call — the caller included — so a
   * composite tool can run the routes it composes as the same caller:
   * `registry.execute(mcpCallOf(ctx)!.caller, "list-pages", args, ctx)`.
   */
  fromTool<
    I,
    O,
    Pr = never,
    const T extends readonly string[] = readonly [],
    C = AgentContext,
  >(
    tool: AgentTool<string, I, O, Pr, C>,
    meta: McpNativeToolMeta<T, Pr, C, NoInfer<I>> = {},
  ): McpToolDeclaration<I, O, T, Pr> {
    return new McpToolDeclaration(tool as AnyAgentTool, meta as McpNativeToolMetaRuntime);
  }

  fromApiRoute<
    M extends McpMethod,
    K extends keyof RoutesOf<R>[M] & string,
    I extends AnySchema | undefined = undefined,
    O extends AnySchema | undefined = undefined,
    const P extends Record<string, McpParamDeclaration> = {},
    const F extends Record<string, McpFileDeclaration> = {},
    const T extends readonly string[] = readonly [],
    RR = never,
    const BK extends string = never,
    TI extends AnySchema | undefined = undefined,
  >(
    method: M,
    url: K,
    meta: McpRouteMeta<RoutesOf<R>[M][K], K, I, O, P, F, T, RR, BK, TI>,
  ): McpRouteDeclaration<
    M,
    K,
    McpToolInput<I, K, P, F, TI>,
    McpToolOutput<RoutesOf<R>[M][K], O, RR>,
    T
  > {
    return new McpRouteDeclaration(method, url, meta as McpRouteMetaRuntime);
  }

  /**
   * One route, declared once, as one tool per audience (#1018): the site's own
   * agent and a connected app, say, which name the same route differently, bind
   * its params differently and need different words about it.
   *
   * ```ts
   * routes = {
   *   ...this.fromApiRouteFor("GET", "/pages/:pageId/site", {
   *     name: "list_pages",
   *     description: "Lists the site's pages.",
   *     result: ({ pages }) => pages.map(({ slug, name }) => ({ path: slug, name })),
   *     audiences: {
   *       agent: { casing: "camel", tags: ["pages"], params: { pageId: this.chatPage } },
   *       remote: {
   *         title: "List a site's pages",
   *         description: (shared) => `${shared} Name the site by the id list_sites gives.`,
   *         tags: ["read"],
   *         params: { pageId: this.remoteSite },
   *       },
   *     },
   *   }),
   * };
   * // => { listPages: …, list_pages: … }
   * ```
   *
   * Everything `fromApiRoute` takes may be given once, beside `audiences`, and
   * each audience may say any of it differently (`McpAudienceMeta`): its keys
   * replace the shared ones, except `params` and `files`, which are merged
   * field by field. Each audience is checked as the `fromApiRoute` call it
   * stands for would be — every path param declared, `input` against the
   * body, `result` and `output` against the route's answer — so a param the
   * shared part leaves open must be bound by every audience.
   *
   * It answers plain `McpRouteDeclaration`s, keyed by tool name, to spread
   * into `routes`: the registry sees exactly the tools written out by hand, and
   * a tool's name is still a contract, fixed where it is written. Two audiences
   * that end up with the same name fail at declaration.
   */
  fromApiRouteFor<
    M extends McpMethod,
    K extends keyof RoutesOf<R>[M] & string,
    const N extends string,
    const A extends Record<string, McpAudienceMeta<DataOf<RoutesOf<R>[M][K]>>>,
    I extends AnySchema | undefined = undefined,
    O extends AnySchema | undefined = undefined,
    const P extends Record<string, McpParamDeclaration> = {},
    const F extends Record<string, McpFileDeclaration> = {},
    SR = never,
    D extends string | undefined = undefined,
    const T extends readonly string[] = readonly [],
  >(
    method: M,
    url: K,
    meta: McpAudienceRouteMeta<RoutesOf<R>[M][K], K, N, A, I, O, P, F, SR, D, T>,
  ): McpAudienceDeclarations<M, K, RoutesOf<R>[M][K], N, A, I, P, F, SR, O, T> {
    const { name, audiences, description, params, files, ...shared } =
      meta as McpRouteMetaRuntime & {
        name: string;
        audiences: Record<string, McpAudienceMeta>;
      };
    const where = `McpRouter.fromApiRouteFor("${method}", "${url}")`;
    const labels = Object.keys(audiences ?? {});
    if (labels.length === 0) {
      throw new Error(`${where}: declare at least one audience.`);
    }
    const tools: Record<string, McpRouteDeclaration> = {};
    const byName = new Map<string, string>();
    for (const label of labels) {
      const {
        name: own,
        casing,
        description: told,
        params: ownParams,
        files: ownFiles,
        ...rest
      } = audiences[label];
      const tool = own ?? (casing ? recaseName(name, casing) : name);
      if (byName.has(tool)) {
        throw new Error(
          `${where}: the audiences "${byName.get(tool)}" and "${label}" are both named "${tool}". Give one its own name or casing.`,
        );
      }
      byName.set(tool, label);
      const text =
        typeof told === "function"
          ? description === undefined
            ? undefined
            : told(description)
          : (told ?? description);
      if (typeof text !== "string") {
        throw new Error(
          `${where}: the audience "${label}" has no description, and there is no shared one.`,
        );
      }
      const merged: McpRouteMetaRuntime = { ...shared, ...rest, description: text };
      if (params || ownParams) merged.params = { ...params, ...ownParams };
      if (files || ownFiles) merged.files = { ...files, ...ownFiles };
      tools[tool] = new McpRouteDeclaration(method, url, merged);
    }
    return tools as McpAudienceDeclarations<M, K, RoutesOf<R>[M][K], N, A, I, P, F, SR, O, T>;
  }
}
