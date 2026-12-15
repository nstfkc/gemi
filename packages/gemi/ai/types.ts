// @ts-nocheck — the ai rfc is a sketch; see Schema.ts for the full note.

/**
 * The message and event model.
 *
 * This file is the actual public contract of the module. `AgentMessage` is what
 * an app persists and what `useChat` renders, and `AgentStreamEvent` is what
 * goes over the wire — so both are defined provider-agnostically here rather
 * than in the OpenAI provider, and the provider's job is to translate into
 * them. Anthropic or a local model can be added later by writing one translator
 * instead of by changing what an app sees.
 */

import type { ToolAttachmentRecord } from "./store/Attachments";
import type { Jsonify } from "../utils/jsonify";

/**
 * Tools reduced to just their payload types.
 *
 * The client needs `{ bash: { input: { command: string }, output: ... } }` to
 * discriminate a tool part by name, but it must not need `execute` — that is
 * server code. Erasing tools to this shape at the Agent boundary is what keeps
 * a tool's implementation out of the browser bundle while its types survive.
 *
 * `progress` is whatever a generator tool yields on its way to that output.
 * Optional here on purpose: `ToolShapesOf` always emits it — `never` for a tool
 * that cannot yield — but a `ToolShapes` written by hand before this field
 * existed is still a valid one, and every `T[K]["progress"]` below resolves for
 * it rather than failing to compile. That is why this is a third member of the
 * existing type and not a second type beside it.
 *
 * `preview` is what the tool's `approvalPreview` returns (#1100), and optional
 * for the same reason: `ToolShapesOf` emits it for every tool (`never` for one
 * without a preview), and a hand-written shape without it types a pending
 * call's `preview` as `unknown`, as before.
 */
export type ToolShape = { input: unknown; output: unknown; progress?: unknown; preview?: unknown };
export type ToolShapes = Record<string, ToolShape>;

/**
 * Tool shapes as the browser receives them (#1107): `output`, `progress` and
 * `preview` in their JSON form (`Jsonify`), since that is how they travel. A
 * `Date` in a tool's output or preview is a `string` here, `undefined` members
 * are optional or gone, and `toJSON` is honoured. `input` is left as the
 * schema types it, which is JSON already.
 *
 * What `useChat` reads off a route (`AgentRouteRPC`'s `tools`) and what
 * `readThread` answers (`ThreadMessage`). Server-side hooks keep the tools'
 * own types, because they get the values themselves.
 */
export type JsonToolShapes<T extends ToolShapes> = {
  [K in keyof T]: JsonToolShape<T[K]>;
};

// Homomorphic over the shape, so a member a hand-written shape leaves out
// (`progress`, `preview`) stays left out, and `PreviewOf` still reads it as
// `unknown`. `preview` is awaited first: the shape carries what
// `approvalPreview` returns, which may be a promise.
type JsonToolShape<S> = {
  [M in keyof S]: M extends "input"
    ? S[M]
    : M extends "preview"
      ? Jsonify<Awaited<S[M]>>
      : Jsonify<S[M]>;
};

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  /** Billed separately by OpenAI and worth surfacing on its own. */
  reasoningTokens?: number;
  /** The part of `inputTokens` read from the provider's prompt cache. */
  cachedInputTokens?: number;
  /**
   * The part of `inputTokens` written to the prompt cache on this call, which
   * Anthropic bills above the normal input price (1.25x for the 5-minute
   * cache). A breakdown like `cachedInputTokens`, not a separate bucket: the
   * provider reports the three apart, and `inputTokens` is their sum. Absent on
   * a provider that does not report writes (OpenAI caches without charging
   * for it).
   */
  cacheWriteInputTokens?: number;
  /**
   * How much of `inputTokens` / `outputTokens` was image rather than text, on a
   * generation or an edit.
   *
   * A BREAKDOWN, NOT A SEPARATE BUCKET — the same relationship `reasoningTokens`
   * has to `outputTokens` and `cachedInputTokens` has to `inputTokens`. This was
   * worth getting right rather than assuming: the design note for this field
   * argued they should be kept *out* of the totals so nothing could price image
   * tokens at a text rate, and the measurement says the vendor does not work
   * that way. An edit reports `input_tokens: 1038` with
   * `input_tokens_details: { image_tokens: 1024, text_tokens: 14 }` — 1038 is
   * the sum, not the text half. Subtracting here to invent a separate bucket
   * would produce a `totalTokens` that disagrees with the provider's own.
   *
   * So the totals stay the provider's, and these say what they are made of. A
   * caller pricing a run can subtract; a caller that does not care is unaffected.
   *
   * MEASURED, `gpt-image-2` on Azure: a generation reports `image_tokens: 0` on
   * the input side and all of `outputTokens` as image — 196 at `low`/1024², 5488
   * at `high`/1536x1024. An edit reports 1024 input image tokens per 1024x1024
   * input image, and 2048 for two.
   *
   * Absent on usage from a text call, exactly like `reasoningTokens`.
   */
  imageInputTokens?: number;
  imageOutputTokens?: number;
  /**
   * How much of `inputTokens` / `outputTokens` was audio, on a realtime (voice)
   * response. A breakdown like `imageInputTokens`, not a separate bucket: the
   * vendor's `input_tokens` already includes them.
   *
   * `cachedAudioInputTokens` is the audio share of `cachedInputTokens`. It is
   * its own field because audio is priced several times higher than text and
   * its cached rate is a small fraction of the uncached one, so a voice
   * session cannot be priced from the totals.
   *
   * Absent on usage from a text or image call.
   */
  audioInputTokens?: number;
  cachedAudioInputTokens?: number;
  audioOutputTokens?: number;
  totalTokens: number;
  /**
   * What this usage cost in USD, at the prices `Usage.configure({ pricing })`
   * (or the innermost `Usage.meter`'s) gives as a table (`ModelPrices`).
   * Set per model call when the call finishes, and summed with the usage, so
   * a run's `usage.costUsd` is its calls' total.
   *
   * - Absent when no table is in effect (no pricing, or a pricing function,
   *   whose unit isn't known to be USD).
   * - `null` when a call's model isn't in the table: gemi has no built-in
   *   prices and never guesses one. A total with an unpriced call in it is
   *   `null` too. The first unpriced call of each model warns once.
   */
  costUsd?: number | null;
};

export type FinishReason =
  | "stop"
  | "length"
  /** `maxSteps` was hit. A run that ends this way is not an error, and it is
   *  also not a finished answer — the UI has to be able to tell them apart. */
  | "max-steps"
  /** The run stopped because a tool call needs something only the client can
   *  give it. The conversation continues with an ordinary turn. */
  | "awaiting-input"
  | "aborted"
  | "error"
  /**
   * The message's run died before it finished it: a restart, a crash, a
   * deploy. Never on a live frame — no run is left to send one. It is set on a
   * message the store kept from a run that is no longer live, when the thread
   * is read (`AgentController.readThread`) or when the next turn starts, and a
   * tool call the message left open gets a `denied` result with
   * `cause: "interrupted"`. See `AgentMessage.runId`.
   */
  | "interrupted";

export type AgentErrorCode =
  | "provider_error"
  | "rate_limited"
  | "context_length_exceeded"
  /** The provider's safety system refused the request or its output: Azure's
   *  content filter, OpenAI's `content_policy_violation`, or an image model's
   *  `moderation_blocked`. Not retryable as is; an app may reword and try
   *  again. */
  | "content_filtered"
  | "tool_error"
  /** A tool declined the call (#1474): it returned or threw a `ToolRefusal`.
   *  On that call's `tool-result`, whose `refusal` carries the tool's own
   *  code. The run carries on. */
  | "tool_refused"
  | "invalid_tool_input"
  /** The model's structured answer did not match the `output` schema, or never
   *  finished — from `generate`, or from an agent's final turn. The message
   *  says what was wrong, worded to be handed back to the model on a retry. */
  | "invalid_output"
  /** A tool result came back for a call the server never made, or with a
   *  signature that does not verify. */
  | "invalid_tool_result"
  /** The `threadId` names a thread the server's store does not have: expired,
   *  mistyped, or on an instance that is gone. Answered before anything runs;
   *  the app starts a new thread or continues stateless. */
  | "thread_not_found"
  /** A time limit ran out: the run's `maxRunDurationMs` (on the run's
   *  `error`), or a tool's `timeoutMs` (on that call's `tool-result`, with
   *  `toolCallId` set, and the run carries on). */
  | "timeout"
  /** A usage limit was reached (#1124): the run's own or a scope's
   *  (`usageLimits`). On the run's `error`, and on the result of a tool call
   *  refused by one. Not retryable until the budget is raised or renewed. */
  | "usage_limit"
  /** A background job was cancelled (`AgentJobs.cancel`), or it waited for
   *  one that was (#1222). */
  | "cancelled"
  /** A background job waited for another (`after`) that failed (#1222). */
  | "dependency_failed"
  | "aborted"
  | "unknown";

/**
 * A tool call the provider cut because its arguments went past
 * `maxToolArgumentChars` (#1259): which call, the limit, and how many
 * characters it had streamed when it was cut. Server-side detail, on
 * `AgentRunFailure.toolArgumentsTooLong` and `ToolArgumentsTooLongError`.
 */
export type ToolArgumentsTooLong = {
  tool: string;
  toolCallId: string;
  limit: number;
  chars: number;
  /**
   * Set when the call was cut because its arguments ran away in white space
   * (#1334) rather than at `maxToolArgumentChars`: the length of the run of
   * white space it ended in. `limit` is then `maxToolArgumentWhitespace`.
   */
  whitespace?: number;
};

/**
 * What the provider said about a failed call, beside gemi's own `AgentError`
 * (#1302): the HTTP `status` and `requestId` of its response, and its own
 * error `type`, `code` and `param` from the error body when it sent them.
 * For Anthropic `providerType` is `authentication_error`,
 * `invalid_request_error`, `overloaded_error` and so on; for OpenAI and Azure
 * `providerType` and `providerCode` are the body's `type` and `code` (Azure's
 * `innererror.code` when it has one). Server-side detail, on
 * `AgentRunFailure`, `onError` and `onProviderRetry`; never written to a
 * client frame.
 */
export type ProviderErrorDetail = {
  /** The provider's HTTP status, when the failure was a non-2xx response. */
  status?: number;
  /** The provider's request id (`x-request-id`), when it sent one. */
  requestId?: string;
  /** The error body's `type`. */
  providerType?: string;
  /** The error body's `code`. */
  providerCode?: string;
  /** The error body's `param`: the request field it objected to. */
  providerParam?: string;
};

export type AgentError = {
  code: AgentErrorCode;
  message: string;
  toolCallId?: string;
  retryable: boolean;
  /** For a retryable `rate_limited`: how long the provider asked to wait, in
   *  milliseconds, from its `Retry-After` header or, failing that, a "retry
   *  after N seconds" in its message. Absent when the provider did not say. */
  retryAfter?: number;
};

// --- content parts -------------------------------------------------------

export type TextPart = { type: "text"; text: string };

/**
 * Reasoning is kept as its own part rather than folded into text: it must be
 * renderable separately (or not at all), and on the next turn it has to be sent
 * back to the provider in its original form for cache hits to survive.
 *
 * `id` is the Responses API's handle on a reasoning item. `providerMetadata`
 * is everything else a provider needs to send the part back (#477): written by
 * the provider that produced the part, under its own key (`{ anthropic: {
 * signature } }`), and passed back untouched. Opaque to everything else, and
 * ignored by a provider that finds no key of its own in it, so a part from one
 * provider's turn is never sent to another as if it were its own.
 *
 * A part that has `providerMetadata` is complete: the provider sends it once a
 * block has ended (a thinking block's signature arrives after its text), so a
 * later reasoning delta starts a new part rather than joining this one.
 */
export type ReasoningPart = {
  type: "reasoning";
  id?: string;
  text?: string;
  providerMetadata?: Record<string, unknown>;
};

/**
 * An uploaded file: the provider's copy, gemi's copy, or both.
 *
 * At least one of `fileId` and `attachmentId` is present, and which ones are is
 * the upload's destination — `provider` has only a `fileId`, `storage` only an
 * `attachmentId`, `both` both. Not expressed as a union because every producer
 * already holds the two as optionals (`attach()`, the upload answer) and the
 * one shape with neither is refused at the door (`toClientTurn`) and again on
 * the way out (`toResponsesInput`).
 */
export type FilePart = {
  type: "file";
  /**
   * The **provider's** file id, and only ever that. It is what the model is
   * shown so it can look at the file, and its meaning did not change when gemi
   * started keeping copies of uploads: `POST /chat/files` answers `fileId` for
   * this field and a separate `attachmentId` for tools. They are two ids for two
   * systems. A gemi attachment id put here is caught by `toResponsesInput` with
   * a message saying so, rather than reaching the vendor as an unknown file.
   *
   * Absent for an upload routed to storage only: the provider never saw it, so
   * the model is told the file exists (by `attachmentId`) and is not shown it.
   */
  fileId?: string;
  name?: string;
  mimeType?: string;
  /**
   * gemi's attachment id — the handle a tool resolves through
   * `ctx.attachments`. A user's upload carries it when the upload was kept (see
   * `ClientTurn.files`), and the run sets it on a file part it injected itself
   * for `ctx.attachments.put(blob, { showModel: true })`.
   *
   * It IS sent to the provider, as a line of text beside the file, so the model
   * has an id to put in a tool's arguments instead of inventing one. That line
   * is rendered when the request is built (`toResponsesInput`), not stored here
   * as a text part, so the transcript stays structured and the wording can
   * change without rewriting anybody's history.
   *
   * It is NOT the marker for "a tool made this". A user's own upload carries one
   * too, so the run's context pruning keys on the injected message's id, which
   * the tool call's `attachments` record names. See `historyForProvider` in
   * `Agent.ts`.
   */
  attachmentId?: string;
  /**
   * Set by the run when the provider refused `fileId` (a deleted or expired
   * file, an id from the wrong upload purpose, #684). From then on the request
   * carries a line saying the attachment could not be read instead of the id,
   * so one bad file costs one turn a retry rather than failing every turn of
   * the thread. `fileId` is kept, as the record of what was refused; a UI can
   * use the flag to show the file as unreadable.
   */
  providerRejected?: true;
};

/**
 * A sub-agent's run, recorded on the tool call that drove it.
 *
 * `messages` is an ordinary transcript, and that is the entire design: a nested
 * run renders with the same reducer and the same components as the outer one,
 * so arbitrary depth costs the client nothing and costs this file one type. It
 * is also what makes resumption possible — a tool that escalated a question is
 * re-entered from the top on the next turn and replays its finished sub-runs
 * out of exactly this, which is why the transcript is persisted on the message
 * instead of held in memory beside the run.
 *
 * The sub-run's tools are the sub-agent's, not the parent's, so `messages` is
 * left at the default `ToolShapes`. A parent's tool shapes say nothing about
 * what its children can call, and pretending otherwise would type a nested
 * transcript with the wrong tool names.
 */
export type NestedRun = {
  runId: string;
  /** The sub-agent's name, so the UI has something to label the block with. */
  agent: string;
  /** Caller-supplied, e.g. "researching pricing". */
  label?: string;
  messages: AgentMessage[];
  finishReason?: FinishReason;
  usage?: Usage;
  /**
   * Present on a record whose sub-run is parked `awaiting-input`, and handed
   * back untouched like a pending call's.
   *
   * The next turn re-enters — runs — the tool this record hangs off because
   * the record says a sub-run under it is waiting on the question being
   * answered. In stateless mode the record arrives from the browser, so
   * without this it is the client deciding which tools run. Signed by the
   * server over where the sub-run parked and which calls it left open; see
   * `signing.ts`.
   */
  signature?: string;
};

export type ToolCallPart<T extends ToolShapes = ToolShapes> = {
  [K in keyof T]: {
    type: "tool-call";
    toolCallId: string;
    name: K;
    input: T[K]["input"];
    /** Set while the model is still streaming the arguments. */
    partial?: boolean;
    /**
     * Everything this tool yielded, in order, typed by the tool's own progress
     * type.
     *
     * Append-only and never rewritten, which is what lets the client apply a
     * `tool-progress` frame by pushing and lean on `seq` for redelivery — the
     * same bargain every other additive event in this file makes. Absent until
     * the first yield, so a tool that never yields adds no field.
     */
    progress?: T[K]["progress"][];
    /**
     * Sub-agent runs this tool drove, in the order they started.
     *
     * In stateless mode this is client-carried and therefore client-editable,
     * and that is not a new hole: the entire parent history is client-carried
     * in stateless mode already. The thing that must be unforgeable is the
     * approval *decision*, and that is what the signature on a `PendingToolCall`
     * covers — a rewritten nested transcript cannot manufacture consent for a
     * call the server never made.
     */
    nested?: NestedRun[];
    /**
     * Attachments this tool call parked, in the order it parked them.
     *
     * The memo for `ctx.attachments.put`, and it lives here for the reason
     * `nested` does: a tool that escalates is re-entered from the top on the
     * next turn, the message history is the only state that crosses that
     * boundary, and a `put` with no record would store the bytes again, upload
     * them again and show the model the same image twice. Indexed by the order
     * of the `put` calls within the tool call — the same key `runAgent` uses,
     * with the same caveat about a body whose calls sit in a branch.
     *
     * Absent until the first `put` that produced something, so a tool that
     * attaches nothing — including one whose every `put` threw — adds no field
     * to the wire or the store. A `put` that threw with a later one that did not
     * leaves `{ failed: true }` at its index rather than a hole, because a hole
     * is `null` after JSON and this list is walked by index; see
     * `ToolAttachmentRecord`.
     */
    attachments?: ToolAttachmentRecord[];
    /**
     * The `ToolNamespace` the model called this tool through, as the provider
     * reported it (`{name: "getOrder", namespace: "crm"}`). Absent for a tool
     * that was listed bare, and on a provider without tool search.
     *
     * Provenance, not identity: `name` is still the registry key. It is kept
     * because the provider needs it back (#776). A namespaced call replayed
     * without it is a call to a top-level function the model's tools do not
     * list, and after one of those the model went off the rails on every
     * later step.
     */
    namespace?: string;
    /**
     * The tool searches the model ran in this step before making this call,
     * in order. Only on the first call after a search, absent everywhere else.
     *
     * Kept so the next request can replay them (#776): a deferred tool is only
     * loaded for the model through a search in its history, and a history
     * holding a call to a deferred tool and no search that loaded it is not
     * one the model wrote. On the call rather than as a part of its own
     * because the content part union is a frozen contract that every client
     * switches on. A search that no call followed is not kept; it changed
     * nothing the model then did.
     */
    toolSearches?: ToolSearchRecord[];
  };
}[keyof T];

/**
 * One tool search the model ran, as stored on the `ToolCallPart` after it.
 *
 * `namespaces` and `loaded` are what it found (as on the `tool-search`
 * provider event), and `arguments` is the query it sent, as the provider
 * reported it (`{paths: ["crm"]}` on the Responses API). The search's output
 * is not stored: it is the schemas of the tools named here, and the provider
 * rebuilds it from the agent's current tools when it replays the search. That
 * keeps a transcript from carrying whole schemas around, and means a history
 * never tells the model about a tool the agent no longer has.
 */
export type ToolSearchRecord = {
  namespaces: string[];
  loaded: string[];
  arguments?: unknown;
};

/**
 * One value a tool yielded, as `useChat`'s `onToolProgress` hands it over.
 *
 * NOT A CONTENT PART — nothing in a transcript has this shape. A tool's yields
 * live as the `progress` array on its `ToolCallPart`; this is the single value
 * that was just appended to one, carrying the call it belongs to and the tool's
 * name so that `name === "buildPage"` narrows `data` to what *that* tool
 * yields. The name is not on the `tool-progress` frame, which carries only an
 * id and an opaque value — the hook reads it off the part the value landed on,
 * which is also why a frame for a call the client does not have announces
 * nothing.
 *
 * `data` is `never` for a tool whose `execute` returns a promise rather than
 * yielding. That is the honest answer — such a tool cannot produce progress —
 * and it is what makes the narrowing worth having over an `unknown` the app
 * would cast.
 *
 * It lives here rather than beside `useChat` so that the name is reachable from
 * both halves of the module, like every other shape the two ends share.
 */
export type ToolProgress<T extends ToolShapes = ToolShapes> = {
  [K in keyof T]: {
    toolCallId: string;
    name: K;
    data: T[K]["progress"];
  };
}[keyof T];

/**
 * The background job behind a tool result (#461): on a `running` result, and
 * kept on the `ok` or `error` result it settled into.
 */
export type AgentJobRef = {
  /** `ajob_…`, the job store's id. */
  id: string;
  /** What the tool said about the job when it started it. */
  summary?: unknown;
  /**
   * What the job spent on model and image calls, once it has settled. Part of
   * the cost of the turn that started it, which had already ended.
   */
  usage?: Usage;
};

/**
 * A person's answer to an approval, as the server accepted it (#1062).
 *
 * On `ToolContext.approval` while an approved call runs, and on the
 * `ToolResultPart` of every call a person answered: the tool's own result when
 * they approved it, the `denied` one when they refused. So the stored thread
 * says who decided and when, and an `onToolResult` hook can audit it.
 */
export type ToolApprovalRecord = {
  approved: boolean;
  /** When the server accepted the answer, as an ISO 8601 string. */
  at: string;
  /**
   * The run's subject the answer was verified against (`runOwner`, so
   * `user:<id>` by default), or `null` for an anonymous run. The signature on
   * the pending call is bound to it, so this is who answered.
   */
  by: string | null;
  /** What the client sent with the answer, if anything. Client-written text. */
  reason?: string;
};

/**
 * An approval a person refused in this run (#1260): the call, with the input
 * the server signed, and the refusal. On `AgentRun.denials` and
 * `AgentHookContext.denials`.
 */
export type ToolDenial = {
  toolCallId: string;
  name: string;
  input: unknown;
  approval: ToolApprovalRecord;
};

/**
 * How a call the thread held for the client was settled (#1473), on its
 * `ToolResultPart.held`. Written by the turn that settled it, so a stored
 * thread says it rather than leaving it to be re-derived.
 */
export type HeldCallRecord = {
  /** The pending call's `kind`, which its message's `pending` no longer lists. */
  kind: "approval" | "question" | "client";
  /**
   * `answered`: the client answered it (a question's or client tool's output,
   * or an approval approved). `refused`: the client refused an approval.
   * `superseded`: a later turn went on without answering it, and the call was
   * refused for that (`status: "denied"`, `cause: "refused"`). `rejected`: a
   * turn answered it and the server did not accept the answer (a bad or
   * expired signature, a rewritten input, an output that failed the tool's
   * schema), and the call was refused for that, as before.
   *
   * For an approval whose tool's sub-agent asked a question of its own, the
   * call is listed under the host tool's id with the question's `kind`.
   */
  state: "answered" | "refused" | "superseded" | "rejected";
  /**
   * The user message of the turn that settled it: the one that carried the
   * answer, or the one that superseded the call. Absent for a turn of answers
   * alone, which adds no message.
   */
  messageId?: string;
  /**
   * The turn that settled it (`AgentMessage.turn`): the settling message's
   * own id, or for a turn of answers alone the turn it carried on, which is
   * the turn that asked.
   */
  turn?: string;
  /** When the server settled it, as an ISO 8601 string. */
  at: string;
};

export type ToolResultPart<T extends ToolShapes = ToolShapes> = {
  [K in keyof T]: {
    type: "tool-result";
    toolCallId: string;
    name: K;
    /**
     * Set on the result of a call a person approved or refused (#1062). See
     * `ToolApprovalRecord`. Absent on calls that never asked.
     *
     * In stateless mode this travels through the browser like the rest of
     * the history, so read it from the server's own copy (`onToolResult`, the
     * store) when it matters.
     */
    approval?: ToolApprovalRecord;
    /**
     * Set on the result of a call the thread held for the client (#1473): a
     * call that was listed in its message's `pending` (an approval, a question
     * or a client tool) and settled since. Says how it settled and which turn
     * did it, so a reader does not have to work that out from the transcript.
     * See `HeldCallRecord` and `pendingCalls`. Absent on every other result,
     * and on results stored before gemi set it.
     *
     * In stateless mode it travels through the browser with the rest of the
     * history, so it is the client's word: read it for display, and decide on
     * the server from the server's own copy (`onToolResult`, the store).
     */
    held?: HeldCallRecord;
  } & (
    | {
        status: "ok";
        output: T[K]["output"];
        /**
         * What the model reads instead of `output` (#1061): the tool's
         * `toModel` projection, such as a summary and the first rows of a
         * large result. Absent for a tool without one, and then the model
         * reads `output`, as before.
         *
         * Computed once, when the result is produced, and kept with it, so
         * every later request sends the model the same text and a stateless
         * client carries it back with the history.
         */
        modelOutput?: unknown;
        job?: AgentJobRef;
      }
    | {
        status: "error";
        error: AgentError;
        job?: AgentJobRef;
        /**
         * Set when the tool declined the call with a `ToolRefusal` (#1474):
         * the tool's own `code`, for an app to branch on. `error.code` is
         * then `"tool_refused"` and `error.message` the refusal's message,
         * which the model reads as a refusal rather than a failure.
         */
        refusal?: { code: string };
      }
    /**
     * The tool started a background job (it returned a `JobHandle`) and the
     * job has not settled yet (#461). Not a pause: the turn goes on and ends
     * as usual, and the thread takes new turns meanwhile. When the job
     * settles, this result becomes `ok` or `error` in place, the next time the
     * controller loads the thread. Only on a threaded conversation.
     */
    | { status: "running"; job: AgentJobRef }
    /**
     * The call did not run. `refused` is the client declining an approval or
     * answering something else instead; `stopped` is a cancel that landed while
     * the call was in flight. `denied-earlier` is a call the user already
     * refused in this run, asked again with the same input (or, for a tool
     * remembering by name, any input), and refused without asking (#1260, see
     * `rememberDenials`): it carries the earlier refusal's `reason` and no
     * `approval`, since nobody answered it.
     *
     * `interrupted` is a call whose run died while it was in flight (see
     * `FinishReason`). Unlike `stopped` it may have run, in part or in full:
     * nobody was left to record its result, not to stop it.
     *
     * All three are told to the model rather than dropped, and for the same reason:
     * a history holding a tool call with no result is one the provider rejects,
     * so an abort has to leave a conversation that can still be continued. It
     * also happens to be true — the model asked for something and did not get
     * it, and the next turn goes better for knowing which.
     */
    | {
        status: "denied";
        cause: "refused" | "stopped" | "interrupted" | "denied-earlier";
        reason?: string;
      }
  );
}[keyof T];

/** The final answer when the agent declares an `output` schema. */
export type OutputPart<O = unknown> = {
  type: "output";
  value: O;
  /**
   * The answer exactly as the model wrote it, which `value` was parsed from.
   * Sent back in place of a re-serialized `value`, so a provider that checks
   * its own history (Anthropic's preserved thinking) sees what it produced.
   * Set by the server; absent on parts a client built.
   */
  text?: string;
  /** True while the object is still being assembled from the token stream. */
  partial?: boolean;
};

export type AgentContentPart<T extends ToolShapes = ToolShapes, O = unknown> =
  | TextPart
  | ReasoningPart
  | FilePart
  | ToolCallPart<T>
  | ToolResultPart<T>
  | OutputPart<O>;

export type AgentMessage<T extends ToolShapes = ToolShapes, O = unknown> = {
  /** Stable and server-assigned, so a reattached stream does not duplicate
   *  messages the client already has. */
  id: string;
  role: "system" | "user" | "assistant";
  content: AgentContentPart<T, O>[];
  createdAt: string;
  /**
   * Absent until the message is complete; lets a UI show a cursor.
   *
   * `aborted` is a complete message too — a stopped turn keeps whatever it had
   * produced, marked as cut short. Dropping it would lose text the user already
   * read, and leave the model unable to tell that it was interrupted from that
   * it simply stopped talking.
   */
  finishReason?: FinishReason;
  /**
   * The model ran out of output budget on this message: the provider stopped it
   * at `length`, whether that was the cap the app set or the model's own.
   *
   * Set for any agent, not only one with an `output` schema — an agent that just
   * writes text is cut short the same way, and this is the flag to render "the
   * answer was cut short" from either way. For an agent that *does* declare an
   * `output` schema it also means there is no `output` part and never will be.
   *
   * Kept on the message rather than only used to drop the part, because dropping
   * it alone left a UI unable to tell "cut off" from "no structured answer here" —
   * and `finishReason` cannot say it: a step that hits the ceiling while also
   * calling a tool closes its message `awaiting-input` or `max-steps`.
   */
  outputTruncated?: true;
  /**
   * What the model call that wrote this assistant message cost — that step
   * alone, not the turn (#467). A run of three steps has three messages, each
   * with its own. Tools' spending (sub-runs, `generate()`, images) is in the
   * run total — `result().usage` and the `usage` frame — and a sub-run's own
   * total is on its `NestedRun`. Absent on user messages and on a message whose
   * call never reported usage (aborted mid-stream).
   */
  usage?: Usage;
  /**
   * The run writing this message, on a copy the controller stored while the
   * run was still going: a threaded turn is written to the store as it runs
   * (the user's message, then each assistant message from its start), so a
   * restart mid-run leaves the turn behind instead of nothing.
   *
   * Only on a message with no `finishReason`, plus the `interrupted` one it may
   * become. The finished message replaces it by id and does not carry it. It is
   * how a reader tells "still being written" from "its run is gone": the
   * controller asks whether this run is live (`isRunLive`), and marks the
   * message `interrupted` when it is not.
   */
  runId?: string;
  /**
   * The calls this assistant message is waiting on, as the `awaiting-input`
   * frame listed them: signatures and `path` included (#1052).
   *
   * On a message that ended `awaiting-input`, so the store keeps what the frame
   * told the client watching at the time, and a page opened later (a reload, a
   * second tab) can answer the question it shows. `useChat` reads it from
   * `initialMessages` and `setMessages` (see `openPending`). The turn that
   * answers or refuses the calls takes it off again, or replaces it with the
   * questions a re-entered tool asked next.
   *
   * The signatures are bound to the run's owner (`runOwner`), so a copy in
   * anyone else's hands answers nothing. Only on top-level messages: a
   * sub-agent's question is listed on the parent's message, with its `path`.
   */
  pending?: PendingToolCall<T>[];
  /**
   * The client's own id for a user message it sent, kept after the server's
   * `message-id` renames `id` to the stored one (#818).
   *
   * `id` changes about one round trip after a send: the hook shows the turn
   * under a `local_…` id and swaps in the server's when it arrives. A UI keyed
   * by `id` remounts that element, and any entrance animation plays twice. Key
   * by `message.localId ?? message.id` instead: the same value for the whole
   * life of the message on this client, and the server id for everything the
   * client never sent.
   *
   * Client-only. Set by `useChat` on the messages it authors, never stored by
   * the server, and left off what the hook posts.
   */
  localId?: string;
  /**
   * What the app attached to this message when it sent it:
   * `sendMessage(text, { metadata })` (#818). Carried over the `message-id`
   * swap, so an app can tell its own kinds of turn apart ("sent on the user's
   * behalf") without matching on ids or timestamps.
   *
   * Client-only, like `localId`: never sent to the server and not stored, so a
   * re-read thread does not have it. What the server must know goes in the
   * per-send `body`.
   */
  metadata?: Record<string, unknown>;
  /**
   * Set on a user message that server code wrote, not a person (#1181): a
   * turn started with `startTurn({ event })` because something happened (a
   * background job finished, a record changed). Its text, if any, is the
   * event's `text`. Stored with the message, so a re-read thread has it.
   *
   * The model reads such a message as `<event name="…">…</event>`, not as
   * the person's words, and a UI can render it as a status line rather than
   * a bubble. Only the server sets it: a client cannot send one.
   */
  event?: TurnEvent;
  /**
   * Set on a user message that joined a turn still going (`ifBusy: "join"`):
   * the id of the message that started that turn. Sent while the run was
   * answering, and read by that run at its next model call. Stored with the
   * message.
   *
   * It belongs to the turn it names, wherever it is stored: with runs side by
   * side (`"parallel"`) another turn's messages can come between. So it is
   * not a turn start, `splitTurns` puts it with its turn, `contextWindow`
   * never cuts between it and its turn, and a tool after it sees the turn's
   * files and its own (`ctx.turn`). A message that came too late to join (its
   * run had just ended) starts a turn of its own and does not carry this.
   *
   * @deprecated Read `turn`: a joined message carries the same id there. Kept
   * for one minor version, for code that reads it (#1339).
   */
  joined?: string;
  /**
   * The turn this message belongs to: the id of the user message that started
   * it, or the message's own id when it starts one (#1339). Set on every
   * message a run writes: the turn's own message, each assistant message, a
   * file a tool showed, a message that joined the turn, and the messages a
   * turn that answers tool calls writes (those belong to the turn that asked).
   * Stored with the message.
   *
   * It is what ties a reply to its message when parallel runs
   * (`ifBusy: "parallel"`) interleave their messages in storage:
   * `splitTurns` groups by it and `contextWindow` never cuts a message off
   * from its turn. A message stored before gemi set it has none, and is grouped by
   * position as before.
   */
  turn?: string;
};

/** What `AgentMessage.event` carries (#1181). */
export type TurnEvent = {
  /** The app's name for what happened: `"job-settled"`, `"order.paid"`. */
  name: string;
  /** Plain data the app attached. JSON; shown to the model after the text. */
  data?: unknown;
};

// --- what the client sends ----------------------------------------------

/**
 * A pending tool call: one the model made and the server will not complete on
 * its own.
 *
 * Three kinds, one mechanism. An approval is a tool the server can run but
 * won't without a human; a question is a tool whose whole answer is the human's;
 * a client tool is one only the browser can execute. They differ in who
 * produces the result, not in how the conversation carries it — which is why
 * none of them needs a second endpoint, and why adding client-executed tools
 * later costs no new protocol.
 */
export type PendingToolCall<T extends ToolShapes = ToolShapes> = {
  [K in keyof T]: {
    toolCallId: string;
    name: K;
    input: T[K]["input"];
    kind: "approval" | "question" | "client";
    /**
     * Signs `runId + toolCallId + input` and is handed back untouched.
     *
     * In stateless mode the history lives in the browser, so without this the
     * client asserts not just *that* a call was approved but *what* was
     * approved — nothing would stop it from returning `approve: true` against
     * an input it rewrote on the way. The signature is what lets the pending
     * call travel through untrusted hands, and it is why approvals need no
     * server-side storage at all. Carries a nonce and an expiry, so a captured
     * one cannot be replayed into a later run.
     */
    signature: string;
    /**
     * The chain of tool-call ids this call is nested under, outermost first.
     * Absent at the top level, which is every call today.
     *
     * A sub-agent's question reaches the user through its *parent's* pending
     * list, so `toolCallId` alone stops being an address: two sub-runs under
     * two different tools can each hold a call the parent never made, and the
     * turn that answers has to say which tool to re-enter. The path is that
     * address, and it is inside the signature rather than beside it — a token
     * minted for a call nested under tool call X cannot be replayed as a
     * top-level call, or as one nested under Y.
     *
     * The client hands it back untouched, exactly like the signature, so an app
     * answering a sub-agent's question writes what it writes for any other one.
     */
    path?: string[];
    /**
     * The turn that asked it (#1355): `AgentMessage.turn` of the message
     * holding the call. A request answering it settles that turn's calls
     * only, so a client keeps the questions of other turns open. Not signed,
     * and absent on calls stored before it.
     */
    turn?: string;
    /**
     * What the tool's `approvalPreview` computed for this call (#1060): the
     * dry run to show next to Approve and Reject, such as the SQL and how many
     * rows it changes. Only on `approval` calls of a tool that has one, and
     * absent when the preview threw.
     *
     * Display data, and not signed: the signature covers the input, so the
     * approval is of the call, not of the preview. Things can change between
     * the preview and the click, and `execute` re-checks what it relies on.
     *
     * Typed by what that tool's `approvalPreview` returns (#1100), so
     * narrowing on `name` types it with no cast. `never` for a tool without
     * one, and `unknown` for a hand-written shape that does not say.
     */
    preview?: PreviewOf<T[K]>;
  };
}[keyof T];

/**
 * A tool shape's `preview`, awaited. `never` stays `never` (a tool with no
 * `approvalPreview`), and a shape with no `preview` member is `unknown`.
 */
type PreviewOf<S> = S extends { preview: infer V } ? ([V] extends [never] ? never : Awaited<V>) : unknown;

/**
 * The client's half of a pending call.
 *
 * `path` is the `PendingToolCall`'s, returned unchanged. It has to come back
 * rather than be looked up because the signature commits to it without
 * carrying it in the clear — verification recomputes the MAC over the claims it
 * is handed, so the server needs the path in front of it to check that the
 * client did not move the answer to a different tool call.
 *
 * Returning a path the server did not issue therefore fails verification rather
 * than redirecting anything, which is the property that makes it safe to let
 * the client carry it at all.
 */
export type ClientToolResult =
  | {
      toolCallId: string;
      signature: string;
      path?: string[];
      approve: boolean;
      reason?: string;
    }
  /** For `question` and `client` kinds: the value itself, checked against the
   *  tool's output schema before the model sees it. */
  | { toolCallId: string; signature: string; path?: string[]; output: unknown };

/**
 * One turn from the client. Text, answers to pending calls, or both.
 *
 * A turn that leaves a pending call unanswered denies it: the provider rejects a
 * history with a dangling tool call, so *something* has to resolve it, and
 * treating "the user said something else" as a refusal is both the honest
 * reading and the one that cannot strand a conversation.
 *
 * Note what is absent: the client cannot author an assistant turn or invent a
 * tool result for a call that was never made. It sends its own words, its own
 * files, and answers to questions the server asked.
 */
export type ClientTurn = {
  text?: string;
  /**
   * The id the client gave its own copy of this turn's message — the one it
   * shows while the run is under way (#466). The server does not take it as the
   * message's id: it mints its own, and answers with a `message-id` event
   * naming both, so the client can rename its copy to the id the store and
   * every later load use. A client-chosen id is never stored, because a store
   * keyed by message id across threads would let a client that names someone
   * else's id write over their message. Ignored on a turn that adds no message
   * (answers only).
   */
  localId?: string;
  /**
   * What `attach()` answered, passed on whole: `fileId` for the model to look
   * at, `attachmentId` for a tool to be handed. Either may be absent (see
   * `FilePart`), never both. The server checks the shape before anything runs,
   * because an entry that is wrong here is stored in the thread and fails every
   * later turn, not just this one.
   */
  files?: { fileId?: string; attachmentId?: string; name?: string; mimeType?: string }[];
  toolResults?: ClientToolResult[];
};

// --- stream events -------------------------------------------------------

/**
 * One SSE frame each. Deltas are additive and never replay, so a client applies
 * them by appending; every event carries the ids needed to attach it to a
 * message without the client tracking "the current" anything, because an
 * attached stream starts mid-message.
 */
export type AgentStreamEvent<T extends ToolShapes = ToolShapes, O = unknown> =
  | { type: "run-start"; runId: string; threadId?: string }
  | {
      type: "message-start";
      messageId: string;
      role: "assistant";
      /**
       * The message's `AgentMessage.turn` (#1344), when the run knows it: the
       * turn a client shows the reply under while it streams.
       */
      turn?: string;
    }
  | { type: "text-delta"; messageId: string; delta: string }
  /**
   * `id` is the provider's own reasoning-item id, and it is carried for one
   * reason: a stateless client posts its `messages` back verbatim, and
   * `providers/request.ts` drops a reasoning item that has no id on purpose —
   * a fabricated one "would look like continuity that is not there". Without
   * the id here the server records it and the browser does not, so a stateless
   * app silently re-derives its reasoning every step and misses the prompt
   * cache, which keys on the literal item. Optional because a provider need
   * not supply one (Azure does not always); such a part still renders, it just
   * cannot be echoed back.
   *
   * `providerMetadata` is the part's `ReasoningPart.providerMetadata` (#477),
   * for the same reason: a stateless client has to post it back. It arrives on
   * the part's last delta (often with an empty `delta`), and closes the part.
   */
  | {
      type: "reasoning-delta";
      messageId: string;
      delta: string;
      id?: string;
      providerMetadata?: Record<string, unknown>;
    }
  /** Emitted only for an agent with an `output` schema: `delta` is raw JSON
   *  text, `snapshot` the best-effort parse so far, so a UI can bind fields
   *  before the object closes. */
  | { type: "output-delta"; messageId: string; delta: string; snapshot: Partial<O> }
  | {
      type: "tool-call";
      messageId: string;
      part: ToolCallPart<T>;
      /**
       * The server sending a call the client already holds, to put its own
       * copy of the part in the client's hands — a parked sub-run's signed
       * record, which the client cannot build from the forwarded events. Not
       * a new call: the reducer merges it like any other frame, and a hook
       * that fires per call skips it, because on a re-park the call it names
       * was made by a previous run altogether.
       */
      resent?: true;
    }
  /**
   * The partial calls named here are void: the model call that was streaming
   * their arguments broke before any of them completed, and the provider is
   * asking again (#1169). The reducer removes those `partial` tool-call parts
   * from the message; the retried answer's calls arrive under new ids. A
   * client that does not know the event keeps the stale partial until it
   * reloads the thread, which the server stored without it.
   */
  | { type: "tool-call-discard"; messageId: string; toolCallIds: string[] }
  /** The model searched for deferred tools and loaded these. A UI can say "…
   *  looking for the right tool" instead of showing an unexplained pause. */
  | { type: "tool-search"; loaded: string[] }
  /** From a tool whose `execute` is an AsyncGenerator. */
  | { type: "tool-progress"; toolCallId: string; data: unknown }
  /**
   * One event from a sub-agent, re-emitted on the parent stream.
   *
   * Its own event rather than a shape of `tool-progress` because the client
   * does something categorically different with it: `tool-progress` appends an
   * opaque datum to an array, while this is applied RECURSIVELY by the same
   * reducer to the nested run's own message list. That recursion is the trick —
   * a nested transcript is built by the code that already builds a transcript,
   * which is why depth costs the client nothing and why overloading
   * `tool-progress` would have cost it a second renderer.
   *
   * Numbered in the parent's `seq` like everything else, so `/attach` replay
   * and the frame buffer stay correct through the nesting. `event` is left at
   * the default `ToolShapes` for the same reason `NestedRun.messages` is: the
   * sub-agent's tools are not the parent's.
   */
  | {
      type: "nested-event";
      /** The parent tool call the sub-run belongs to. */
      toolCallId: string;
      runId: string;
      agent: string;
      label?: string;
      event: AgentStreamEvent;
    }
  | { type: "tool-result"; messageId: string; part: ToolResultPart<T> }
  /**
   * A complete message the run wrote that nobody typed.
   *
   * Today there is exactly one: the input-role message carrying a file a tool
   * produced with `showModel`. It needs an event because the client cannot
   * derive it from anything else on the stream — the user's own turn needs no
   * event precisely because the client already has it, and this is the opposite
   * case: content appears in the middle of an answer that no client authored,
   * and a live watcher that never heard about it renders a conversation the
   * server does not have.
   *
   * WHOLE, NOT STREAMED, and that is the honest shape rather than a shortcut.
   * `message-start` / deltas / `message-end` exist because an assistant message
   * arrives a token at a time; this one is finished the instant it is made, so
   * there is nothing to open and nothing to close, and splitting it into three
   * frames would invent two states it is never in. It also makes redelivery
   * free: the reducer replaces by id with a value that cannot have changed,
   * which is the one case where the wholesale replace `tool-call` warns against
   * is safe — the server is the sole author and the message is immutable.
   */
  | { type: "message"; message: AgentMessage<T, O> }
  /**
   * The id the server gave the user's own message, for the client that sent it
   * (#466). Only on a top-level turn whose `ClientTurn` carried a `localId`,
   * right after the run stored the message.
   *
   * The turn itself is not echoed: the client already holds it, and an echo
   * would show the question twice on any client that does not reconcile the
   * two. What it lacks is the id, and without it the copy it shows never
   * matches the stored one — a reload changes the React key, anything the app
   * keyed on the id (reactions, edits, citations) is lost, and a stateless
   * client posts back a message the server never wrote. So the reducer renames
   * its `localId` message to `messageId`, and a client that never sent a
   * `localId` gets nothing. A sub-run's user turn is not the client's and comes
   * whole, as `message`.
   *
   * `message` is the stored turn itself (#778), for every OTHER client watching
   * the run: a second tab on the same thread that attached with `reattach()`
   * never held the `localId` copy, and without it would show the answer under
   * no question. The reducer appends it only when nothing is under `localId` and
   * nothing is under `messageId` yet, so the client that sent the turn renames
   * its copy exactly as before and never shows it twice. Optional, because a
   * server older than #778 does not send it.
   */
  | { type: "message-id"; localId: string; messageId: string; message?: AgentMessage<T, O> }
  /**
   * Terminal for this stream: the run is finished, not parked. Everything
   * needed to answer is in the event and in the messages already delivered, so
   * the next turn is an ordinary send.
   */
  | { type: "awaiting-input"; runId: string; pending: PendingToolCall<T>[] }
  /**
   * `outputTruncated` says the model ran out of output budget on this message —
   * the provider stopped it at `length` — whatever the message's finish reason
   * turned out to be, and whether or not the agent declares an `output` schema.
   *
   * It needs its own field because `finishReason` cannot carry it: a step that
   * hits the ceiling *and* calls a tool ends the message `awaiting-input` or
   * `max-steps`, and both of those are load-bearing for the UI. The client uses
   * this to drop the partial `output` part rather than complete it — the server
   * withholds its own for the same reason, and the two must not disagree.
   */
  | {
      type: "message-end";
      messageId: string;
      finishReason: FinishReason;
      outputTruncated?: true;
      /**
       * What the model call that wrote this message cost, and only it (#467).
       * The same value as `AgentMessage.usage`. Absent when the provider never
       * reported usage for the call (it was aborted mid-stream).
       */
      usage?: Usage;
    }
  /**
   * The whole turn's usage so far: every step's model call plus what tools
   * spent through sub-runs, `generate()` and image calls. Not any one message's
   * — that is on `message-end` and `AgentMessage.usage`.
   */
  | { type: "usage"; usage: Usage }
  /**
   * A model call failed and is being asked again (#1192): `attempt` failed,
   * and the next one starts after `delayMs`. For a UI that says "still
   * working" instead of showing an unexplained pause. Only the error's `code`
   * is sent; the full detail goes to `onProviderRetry` on the server. Not
   * stored in the thread, and the reducer leaves the state as it is.
   */
  | {
      type: "retry";
      messageId: string;
      attempt: number;
      maxRetries: number;
      code: AgentErrorCode;
      delayMs: number;
      /** With a provider `retry` policy (#1258): what is left of its budget after this wait. */
      remainingMs?: number;
    }
  /**
   * An error after the headers are flushed cannot be an HTTP status, so it is an
   * event. Pre-flight failures — auth, validation, an unknown agent — stay
   * ordinary HTTP errors and never reach this union.
   *
   * `nested` is set when the error is a sub-run's, re-raised on this stream
   * (#468), right after the `nested-event` that carries the original. This
   * copy is what the parent's `useChat.error` and the `onError` hooks see;
   * the wrapped one alone reached none of them. It is not
   * terminal: the parent run goes on, and the tool that started the sub-run
   * decides what its failure means (it gets it on `NestedRunResult.error`).
   * `toolCallId` is the parent's tool call the sub-run hangs off, `runId` and
   * `agent` the sub-run's. A failure two levels down is re-raised at each
   * level, so here it names this stream's tool call and sub-run.
   */
  | {
      type: "error";
      error: AgentError;
      nested?: { toolCallId: string; runId: string; agent: string };
    }
  | { type: "run-end"; runId: string; finishReason: FinishReason };

/**
 * The event plus its position in the run.
 *
 * `seq` exists for reattachment: a client that dropped at 41 asks for 42 and
 * gets the tail rather than the whole run. It goes in the SSE `id:` field, so
 * the cursor is the transport's own and a client that reconnects with
 * `Last-Event-ID` is asking the right question by default.
 */
export type AgentStreamFrame<T extends ToolShapes = ToolShapes, O = unknown> = {
  seq: number;
  event: AgentStreamEvent<T, O>;
};
