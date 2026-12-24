import { Storage } from "../facades/Storage";
import { Controller } from "../http/Controller";
import { refusal, RequestBreakerError } from "../http/Error";
import { HttpRequest } from "../http/HttpRequest";
import { RequestContext } from "../http/requestContext";
import type { User } from "../auth/types";
import { actFor } from "../services/mcp/actingFor";
import { mediaType } from "../http/mediaType";
import { refusalKindForStatus } from "../http/refusal";
import { holdShutdown, shutdownSignal } from "../server/shutdown";
import type { MiddlewareInput } from "../http/middlewareList";
import type { AgentResource } from "../http/ResourcePolicy";
import type {
  AgentContext,
  AgentProviderRetry,
  AgentRun,
  AgentRunFailure,
  AgentRunResult,
  AgentToolShapes,
  AnyAgent,
  ContextOf,
  PrepareStepContext,
  AgentJoinTurn,
  AgentRunJoin,
  AgentRunTurn,
  PrepareStepResult,
  ReasoningEffort,
  SkillDefinition,
  ToolEntry,
  ToolShapesOf,
} from "./Agent";
import { type ContextWindowOptions, splitTurns } from "./contextWindow";
import { modelOutputOf } from "./toolModelOutput";
import { isSummaryStore, type ThreadSummary } from "./contextCompaction";
import { injectedMessageIds, toolCallInputOf, userTurnMessage } from "./Agent";
import {
  type Attachment,
  ATTACHMENT_ID_PREFIX,
  type AttachmentDestination,
  attachmentLifetime,
  attachmentObjectName,
  type AttachmentRetention,
  type AttachmentScope,
  type AttachmentStorage,
  type AttachmentStore,
  defaultAttachmentStore,
  deleteAttachment,
  newAttachmentId,
  ScopedAttachments,
} from "./store/Attachments";
import {
  FrameCursorEvictedError,
  liveRuns as defaultLiveRuns,
  type LiveRunInfo,
  LiveRunNotFoundError,
  MemoryLiveRuns,
} from "./store/LiveRuns";
import {
  defaultFileOwners,
  type FileOwnerRecord,
  type FileOwners,
  MemoryFileOwners,
} from "./store/FileOwners";
import {
  defaultNonceStore,
  MemoryNonceStore,
  type NonceModel,
  type NonceRedisClient,
  type NonceStore,
  PrismaNonceStore,
  type PrismaNonceStoreOptions,
  RedisNonceStore,
  type RedisNonceStoreOptions,
} from "./store/Nonces";
import {
  MemoryReceiptStore,
  type ReceiptClaim,
  type ReceiptRedisClient,
  type ReceiptStore,
  RedisReceiptStore,
  type RedisReceiptStoreOptions,
} from "./store/Receipts";
import { defaultAgentStore, MemoryAgentStore } from "./store/MemoryAgentStore";
import { normalizeProviderError, ProviderHttpError } from "./providers/errors";
import { redactError, unredactedError } from "./redact";
import type { ErrorRedactionInfo } from "./redact";
import { encodeFrame, sseHeaders, sseKeepalive, sseResponse } from "./store/sse";
import type { RelayedRun, RunRelay, ThreadLease } from "./store/RunRelay";
import { decodeSSE } from "./client/sse";
import { repairThread, warnThreadOnce } from "./store/repairThread";
import { isEmptyAnswer, settleInterrupted, TurnJournal } from "./store/TurnJournal";
import { AgentJobs } from "./jobs/AgentJob";
import { markOrphans, overlayJobs } from "./jobs/overlay";
import { DEFAULT_JOBS_CONTEXT_MAX, renderJobsBlock } from "./jobs/contextBlock";
import type { AgentJobRecord } from "./jobs/AgentJobStore";
import type { AgentMemoryScopes } from "./memory/runMemory";
import type { AgentUsageLimits } from "./usageLimits";
import type { Schema } from "./Schema";
import { RealtimeRequestError, type RealtimeSession } from "./providers/realtime";
import type { VoiceConfig } from "./voiceConfig";
import { defaultVoiceStore, type VoiceSessionRecord, type VoiceSessionStore } from "./voiceStore";
import { emptyUsage } from "./runtime";
import { mcpVoiceTools } from "./voiceMcp";
import { DEFAULT_DELEGATE_NAME, VoiceBridge, type VoiceLiveRuns, voiceTools } from "./VoiceBridge";
import type { VoiceStartResponse } from "./voice/wire";
import type {
  AgentError,
  AgentMessage,
  AgentStreamEvent,
  AgentStreamFrame,
  ClientTurn,
  JsonToolShapes,
  PendingToolCall,
  ToolDenial,
  ToolResultPart,
  ToolShapes,
} from "./types";

// --- storage -------------------------------------------------------------

/**
 * Where conversations live.
 *
 * Stateless is the default and nothing here is required to hold a conversation:
 * the client can carry its own history, and a pending approval travels in it
 * safely because the server signed it. What a store buys is a conversation that
 * survives the browser — and, with `/attach`, one whose interrupted turn is
 * still there after a refresh.
 */
/**
 * What `AgentStore.createThread` takes. `ttlMs` and `expiresAt` (#1312) are
 * honoured by `MemoryAgentStore` and by a `DatabaseAgentStore` with `ttlMs`;
 * a store of the app's own may ignore them, or refuse them.
 */
export type CreateThreadParams = {
  userId?: string | number;
  /**
   * This thread's lifetime in place of the store's `ttlMs` (#1312); `null`
   * keeps it until it is deleted. Slides with the store's `slidingTtl`.
   */
  ttlMs?: number | null;
  /** A fixed expiry, epoch milliseconds or a `Date`, in place of any `ttlMs`. It never slides. */
  expiresAt?: number | Date;
};

/** What `sweepExpired` answers. */
export type ThreadSweepResult = {
  /** Expired threads deleted, with their messages and summaries. */
  deleted: number;
};

export interface AgentStore {
  /**
   * Where a `threadId` comes from. `ApiRouter.agent()` mounts no route for
   * this: the app writes one, calls it here, and hands the id to `useChat` —
   * the mount is the app's because it is where ownership gets recorded, and a
   * store that holds no user cannot do that for it. An id that did not come out
   * of here is `null` from `loadThread` and a 404 from the controller, unless
   * the store's ids are the client's by design (`MemoryAgentStore`'s
   * `clientOwnedIds`).
   */
  createThread(params: CreateThreadParams): Promise<{ threadId: string }>;
  /**
   * The history, or `null` for a thread the store does not have.
   *
   * `null` and `[]` are different answers and the controller acts on the
   * difference: an empty array is a conversation with nothing in it yet, and a
   * turn on it runs; `null` is a 404 before anything runs. A store that answers
   * `[]` for an id it has never seen turns an expired or mistyped thread into a
   * fresh conversation with no signal, and persists the next turn under the
   * dead id. Only a store whose ids are minted by the client should do that,
   * and then on purpose — see `MemoryAgentStore`'s `clientOwnedIds`.
   */
  loadThread(threadId: string): Promise<AgentMessage[] | null>;
  /**
   * Upsert by message id: replace a message the thread already holds, append
   * one it does not, and keep the order the thread had. Called with a thread
   * `loadThread` just found; must not create one.
   *
   * The name says append because that is what almost every call is, but a
   * turn that resolves a pending call reports the earlier assistant message
   * again — same id, now with the result attached — and a store that only
   * appends ends up with both versions. A table keyed by message id has the
   * lookup already but still needs an insert-or-update rather than a plain
   * insert, which would fail on the key; a store that is a list has to look
   * before it pushes.
   *
   * It is also called while a turn runs, not only when it ends (#617): with the
   * user's message as the run starts, with the assistant message in progress
   * (no `finishReason`, the run's id in `runId`) as it opens and at each tool
   * call and result, and with each message again once it is finished. The
   * same message arrives several times, and the last write is the one to
   * keep. Calls for one run never overlap: each waits for the one before.
   */
  appendMessages(threadId: string, messages: AgentMessage[]): Promise<void>;
  /**
   * Delete these messages from the thread; ids it does not hold are ignored.
   *
   * What a threaded `regenerate` needs (#451): the server owns the history,
   * so the answer being replaced has to leave the store, or the model reads
   * `user: X, assistant: A, user: X` and writes a follow-up instead of a new
   * answer. The controller calls it under the thread's lock with the messages
   * of the last turn a person started (its message and its answer; other
   * turns' messages stay, #1405), then runs that turn again.
   *
   * Optional so a store written before it still compiles; without it a turn
   * with `regenerate: true` on a thread is a 501 `regenerate_unsupported`.
   */
  removeMessages?(threadId: string, messageIds: string[]): Promise<void>;
  /**
   * Optional: where `contextWindow.compact` keeps the thread's summaries
   * (#782), so they live, and are deleted, with the thread. Implement both to
   * opt in; without them summaries go to `defaultSummaryStore`, in memory.
   * Same contract as `SummaryStore`.
   */
  loadSummaries?(threadId: string): Promise<ThreadSummary[]>;
  saveSummary?(threadId: string, summary: ThreadSummary): Promise<void>;
  /** Optional cross-process lock for one cut. See `SummaryStore.lockSummary`. */
  lockSummary?(
    threadId: string,
    cutMessageId: string,
    ttlMs: number,
  ): Promise<(() => Promise<void>) | null>;
  /**
   * Optional (#1177): the same store bound to one scope (a tenant key). Every
   * read and write of the returned store is inside that scope, and a thread of
   * another scope is one it does not have. What `storeScope()` needs.
   */
  forScope?(scope: string): AgentStore;
}

/** The default: conversations last as long as the process. */
export { defaultAgentStore, MemoryAgentStore };

/** The attachment half of the same story. See `store/Attachments.ts`. */
export {
  type Attachment,
  type AttachmentDestination,
  AttachmentNotFoundError,
  type AttachmentRetention,
  type AttachmentScope,
  type AttachmentStorage,
  type AttachmentStore,
  defaultAttachmentStore,
  InvalidAttachmentScopeError,
  MemoryAttachmentStore,
  type PutAttachmentParams,
  ScopedAttachments,
  type ToolAttachmentPut,
  type ToolAttachmentRecord,
  type ToolAttachments,
} from "./store/Attachments";

/**
 * The runs currently in flight, and their frames.
 *
 * A run outlives the request that started it, so something has to hold it while
 * no one is listening, and hold what it emitted meanwhile so a returning client
 * can catch up rather than start over. That is all this is: a per-process map
 * plus a bounded buffer.
 *
 * Per-process is not an implementation shortcut that a better store fixes — a
 * running generator lives in one process, and a second server cannot attach to
 * it. Reattachment therefore needs the request to land where the run is: one
 * server, sticky routing, or a proxy that forwards by `runId`. Worth saying out
 * loud, because the failure mode behind a round-robin load balancer is a
 * refresh that usually works.
 *
 * This is the read side, which is all `attach` and `stop` need. Registering a
 * run and replaying its buffer are on `MemoryLiveRuns`, the only implementation
 * there can be — see the note there for why a second one would not help.
 */
export interface LiveRuns {
  /** What the client asks after a refresh: is anything still going here? */
  find(params: { threadId: string }): Promise<{ runId: string; seq: number } | null>;
  get(runId: string): AgentRun | null;
  /** Kept for a short while after `run-end`, so a refresh a second late still
   *  sees the tail instead of an empty screen. */
  ttlMs: number;
}

export {
  FrameCursorEvictedError,
  LiveRunNotFoundError,
  MemoryLiveRuns,
  defaultLiveRuns as liveRuns,
};

/** Who uploaded each provider file id (#443). See `store/FileOwners.ts`. */
export { defaultFileOwners, type FileOwnerRecord, type FileOwners, MemoryFileOwners };
/** Where approved tools' executions are recorded (#458). See `store/Receipts.ts`. */
export {
  MemoryReceiptStore,
  type ReceiptClaim,
  type ReceiptRedisClient,
  type ReceiptStore,
  RedisReceiptStore,
  type RedisReceiptStoreOptions,
};
/** Where answered calls' nonces are spent (#445). See `store/Nonces.ts`. */
export {
  defaultNonceStore,
  MemoryNonceStore,
  type NonceModel,
  type NonceRedisClient,
  type NonceStore,
  PrismaNonceStore,
  type PrismaNonceStoreOptions,
  RedisNonceStore,
  type RedisNonceStoreOptions,
};

// --- controller ----------------------------------------------------------

export type AgentHookContext = {
  /**
   * The request that started the turn. Its `state` is the turn's own typed
   * state (#887): a value set in `authorizeRequest()`, `instructions()` or
   * `context()` (`req.state.set(key, value)`) is read here with
   * `ctx.req.state.get(key)`, instead of a `WeakMap` keyed on the request.
   * A request answering an approval is a new turn and starts with none.
   */
  req: HttpRequest<any, any>;
  runId: string;
  threadId?: string;
  /**
   * The approvals the user refused in this turn's run so far (#1260): read
   * live from the run, so `onToolResult` for a refusal already sees it. See
   * `CreateAgentParams.rememberDenials`.
   */
  readonly denials: readonly ToolDenial[];
  /**
   * The turn the run answers (#1339): `id` is `AgentMessage.turn` on every
   * message it writes; `continues` is set when the request added no message
   * of its own (answers to tool calls, or a bare continuation) and carries on
   * that earlier turn; `answers` lists the tool calls it answered. Read live
   * from the run: `undefined` before the run has taken its turn in.
   */
  readonly turn: AgentRunTurn | undefined;
};

/**
 * The call a tool result answers, as `onToolResult` gets it (#1079): the same
 * shape `onToolCall` gets. `input` is what the model sent, before the tool's
 * schema parsed it, so a call refused for a mis-typed argument has it too.
 */
export type ToolResultCall = {
  toolCallId: string;
  name: string;
  input: unknown;
};

/**
 * What `AgentController.startTurn` takes (#839).
 */
export type AgentTurnParams<Body extends object = Record<string, unknown>> = {
  /** The thread the turn is stored on, as a turn from `useChat` would be. */
  threadId: string;
  /** The user's message. Shorthand for `turn: { text }`, and wins over `turn.text`. */
  text?: string;
  /**
   * The whole turn, for files or answers: `{ text, files, toolResults }`, as
   * `useChat` sends it. Neither `text` nor `turn` is a turn with nothing in
   * it, which lets the model continue the thread.
   */
  turn?: ClientTurn;
  /**
   * Who the turn runs as: `req.ctx().user` for `authorizeRequest`, `runOwner`,
   * `context()`, the hooks and every tool, as the authentication middleware
   * would have set it. Absent or `null` is an anonymous turn.
   */
  user?: unknown;
  /** What `useChat`'s `body` option would send: `instructions()`, `context()` and `ctx.body` read it. */
  body?: Body;
  /**
   * The store scope (tenant key) the turn's thread is in (#1177), for a
   * controller whose store is scoped. Wins over `storeScope()`, which still
   * answers when this is absent: it gets the request built for the turn, with
   * `user` and `body`.
   */
  scope?: string;
  /**
   * What to do when the thread already has a run going (#1178). See
   * `AgentTurnBusyPolicy`. Defaults to `"supersede"`, what a resend from the
   * chat does. The controller's `busyPolicy` hook is asked with it as
   * `requested`, and its answer is what happens; the default answers it.
   */
  ifBusy?: AgentTurnBusyPolicy;
  /**
   * Something that happened, in place of a person's message (#1181): a job
   * finished, a record changed. Stored as a user message with
   * `message.event` set (`{ name, data }`) and `text` as its text; the model
   * reads it as `<event name="…">`, and a UI can render it apart from what
   * the person wrote. Not with `text` or `turn`.
   */
  event?: AgentTurnEvent;
};

/** What `startTurn({ event })` takes (#1181). */
export type AgentTurnEvent = {
  /** Letters, digits and `.`, `_`, `:`, `-`, at most 64: `"job-settled"`. */
  name: string;
  /** What the model is told happened. */
  text?: string;
  /** Plain JSON data, stored with the message and shown to the model after `text`. */
  data?: unknown;
};

/** What `AgentTurnEvent.name` may be. */
const EVENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/**
 * What a turn does on a thread that is busy: a run still going, or a turn
 * setting up on it (#1178). A client sends it as `ifBusy` (`useChat`'s
 * `ifBusy` option), server code passes it to `startTurn`, and the
 * controller's `busyPolicy` hook has the last word.
 *
 * - `"supersede"` (the default) stops the running run and starts once its
 *   transcript is stored, as a resend from the chat does.
 * - `"queue"` lets the running run finish, then starts, so the turn sees that
 *   run's messages. Queued turns start in the order they were queued, each
 *   after the one before has ended. A queued turn holds nothing while it
 *   waits: a person who sends meanwhile still supersedes the running run, and
 *   the queued turn then waits for theirs too. Per process, like the thread's
 *   lock.
 * - `"join"` adds the message to the running turn: the run reads it at its
 *   next model call, and stores it after the message it was writing, marked
 *   `AgentMessage.joined`. Nothing waits and nothing is cut off. The turn's
 *   answer is that run's stream (`useChat` keeps showing the reply it was
 *   showing). A run that cannot take it any more (it has just ended, or is on
 *   its last step) is let finish, and the message starts a turn of its own
 *   after it. Only a message joins: a turn with no text, files or event, or
 *   one answering tool calls, is started after the run as `"queue"` would.
 * - `"parallel"` starts a second run on the thread at once, beside the one
 *   going. Each has its own `runId` and stream; their messages are stored in
 *   the order they arrive. A parallel run reads the thread as it is when it
 *   starts, without the messages another run is still writing, plus its own.
 *   Each run counts against `maxConcurrentRuns`, and a thread takes at most
 *   `maxThreadRuns` at once (a 429 `too_many_runs` past it).
 * - `"skip"` starts nothing: `startTurn` answers `{ skipped: true }`, a client
 *   turn a 409 `thread_busy`.
 */
export type AgentTurnBusyPolicy = "supersede" | "queue" | "join" | "parallel" | "skip";

/** The busy policies a client turn may ask for (`ifBusy` in its body). */
export type AgentClientBusyPolicy = "supersede" | "queue" | "join" | "parallel";

/** One run going on the thread, as `AgentController.busyPolicy` is told about it. */
export type AgentRunningTurn = {
  runId: string;
  /** When the run started. */
  startedAt: Date;
  /** Who started it (`runOwner`), `null` for an unowned run. A caller may join or supersede only a run it may access. */
  owner: string | null;
  /** What started the turn: the person's text and files, or a server turn's event. Empty for a turn with neither (answers, a continuation). */
  turn: AgentRunningTurnMessage;
  /**
   * The turn the run answers (#1339): the id of the message that started it,
   * `AgentMessage.turn` on everything the run writes. For a run that answers
   * tool calls, the turn that asked them. `undefined` until the run has taken
   * its turn in, a moment after it starts.
   */
  messageId: string | undefined;
  /** The `body` the request that started the run carried, as `instructions()` got it. */
  body: unknown;
  /** The messages that joined it so far, oldest first. */
  joined: AgentRunningTurnMessage[];
};

/** A message of a running turn, as `AgentRunningTurn` carries it. */
export type AgentRunningTurnMessage = {
  text?: string;
  files?: ClientTurn["files"];
  event?: { name: string };
};

/**
 * What `AgentController.busyPolicy` is told about the turn arriving.
 *
 * `running` describes every run on the thread, other users' included, with
 * their messages' text and files: server-side data to decide with, not to
 * echo to the client.
 */
export type BusyPolicyParams<Body extends object = Record<string, unknown>> = {
  threadId: string;
  /** The runs going on the thread in this process, oldest first. Never empty: the hook is asked only when the thread is busy. */
  running: AgentRunningTurn[];
  /** What the turn asked for: the client's `ifBusy`, or `startTurn`'s. `undefined` when it asked nothing. */
  requested: AgentTurnBusyPolicy | undefined;
  /** Where the turn came from: a request to the route, or `startTurn`. */
  source: "client" | "server";
  /** The turn arriving: its text, files and answers, as `useChat` sends them. */
  turn: ClientTurn | undefined;
  /** The client's `body` option, as `instructions()` gets it. */
  body: Body;
  /** Who is sending (`runOwner`). */
  owner: string | null;
};

/** What `startTurn({ ifBusy: "skip" })` answers when the thread was busy. */
export type AgentTurnSkipped = {
  skipped: true;
  threadId: string;
};

/** A turn `AgentController.startTurn` started. */
export type AgentTurn = {
  runId: string;
  threadId: string;
  /** The run: iterate it (or its `frames()`) to follow the turn as it goes. */
  run: AgentRun;
  /**
   * The turn's message joined a run already going (`ifBusy: "join"`): `run`
   * is that run, and `result()` is its outcome. If the run ended before it
   * took the message, `result()` is the outcome of the turn started for it
   * after.
   */
  joined: boolean;
  /** What the chat's stop button does. */
  stop(params?: { reason?: string }): void;
  /**
   * Settles when the run has ended, its transcript is stored and the
   * controller's hooks have run (or `hookHoldMs` has passed). Rejects only if
   * the run itself does; a failed model call resolves with `finishReason:
   * "error"` and `error`, as `AgentRun.result()` does.
   */
  result(): Promise<AgentTurnResult>;
};

/**
 * A message of the controller's threads, as `readThread` answers it (#1100):
 * typed by the agent's tools, so it goes into the route's
 * `useChat({ initialMessages })` with no cast. The tools' outputs, progress
 * and previews are in their JSON form (`JsonToolShapes`, #1107), as the
 * thread store hands them back and as `useChat` types them.
 *
 * A controller whose agent is not known (`AgentController`, or the
 * `AgentController<any, any>` bound the route helpers use, or an agent whose
 * tools have no literal names) answers `AgentMessage<any>`. `AgentMessage` is invariant in its tool shapes (a
 * message of an agent with more tools has parts a narrower one does not
 * expect), so a typed answer fits neither `AgentMessage<ToolShapes>` nor
 * `AgentMessage<AgentToolShapes<AnyAgent>>`, and a concrete controller would
 * no longer fit those bounds.
 */
export type ThreadMessage<A> = 0 extends 1 & A
  ? AgentMessage<any>
  : A extends AnyAgent
    ? // `AnyAgent`'s shapes (and an untyped tool list's) are an index signature.
      string extends keyof AgentToolShapes<A>
      ? AgentMessage<any>
      : // Re-checked against `ToolShapes` because the mapping over a generic
        // agent's shapes cannot show it keeps `input` and `output`.
        JsonToolShapes<AgentToolShapes<A>> extends infer J extends ToolShapes
        ? AgentMessage<J>
        : never
    : AgentMessage<any>;

/** What `AgentTurn.result()` answers: the run's result, and what a caller reads off it. */
export type AgentTurnResult = AgentRunResult<ToolShapes, unknown> & {
  threadId: string;
  /** The text of the run's last assistant message; `""` when it wrote none. */
  text: string;
  /**
   * The calls waiting for an answer when `finishReason` is
   * `"awaiting-input"`, and `[]` otherwise. They stay on the thread, signed
   * for the turn's `runOwner`: that user can answer them in the chat, or the
   * caller can with another `startTurn({ turn: { toolResults } })`.
   */
  pending: PendingToolCall[];
};

/**
 * A turn `startTurn` could not start: what the route would have answered,
 * thrown. `status` and `code` are the route's (`404` `thread_not_found`,
 * `429` `too_many_runs`, `403` for another owner's run or file...).
 */
export class AgentTurnError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly kind?: string;

  constructor(message: string, params: { status: number; code?: string; kind?: string }) {
    super(message);
    this.name = "AgentTurnError";
    this.status = params.status;
    this.code = params.code;
    this.kind = params.kind;
  }

  /** @internal Reads a refusal `stream` answered. */
  static async from(response: Response): Promise<AgentTurnError> {
    let error: Record<string, unknown> = {};
    try {
      const parsed = (await response.json()) as { error?: Record<string, unknown> };
      if (parsed?.error && typeof parsed.error === "object") error = parsed.error;
    } catch {
      // Not a JSON refusal: the status says what there is to say.
    }
    const text = (key: string) => (typeof error[key] === "string" ? (error[key] as string) : undefined);
    return new AgentTurnError(
      text("message") ?? `The agent turn was refused with status ${response.status}.`,
      { status: response.status, code: text("code"), kind: text("kind") },
    );
  }
}

/** `Body` of a controller instance type, as `AgentRouteRPC` reads it. */
type ControllerBody<C> = C extends { [BODY]?: infer B }
  ? B extends object
    ? B
    : Record<string, unknown>
  : Record<string, unknown>;

/** The text of the last assistant message among `messages`, or `""`. */
function lastAssistantText(messages: AgentMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    return message.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
  }
  return "";
}

/** The `AgentTurn` for a run `startTurn` started (or joined, with `joined`). */
function serverTurnHandle(
  threadId: string,
  run: AgentRun,
  hooks: Promise<void>,
  joined = false,
): AgentTurn {
  let pending: PendingToolCall[] = [];
  // The pending calls are on the `awaiting-input` event, not on the result.
  // The run's frames are buffered from the start, so this misses nothing.
  const watched = (async () => {
    for await (const event of run) {
      if (event.type === "awaiting-input") pending = event.pending as PendingToolCall[];
    }
  })().catch(noop);

  let result: Promise<AgentTurnResult> | undefined;
  return {
    runId: run.runId,
    threadId,
    run,
    joined,
    stop: (stopParams) => stopByCaller(run, stopParams),
    result: () =>
      (result ??= (async () => {
        const outcome = await run.result();
        // After the transcript is stored and the hooks are done (or
        // `hookHoldMs` passed), so a caller that reads the thread next sees
        // this turn in it.
        await Promise.all([hooks, watched]);
        const messages = outcome.messages as AgentMessage[];
        return {
          ...outcome,
          threadId,
          text: lastAssistantText(messages),
          pending: outcome.finishReason === "awaiting-input" ? pending : [],
        };
      })()),
  };
}

/**
 * The `AgentTurn` for a `startTurn` whose message joined a running run: that
 * run's, and `result()` is the outcome of the run that answered the message.
 * That is the joined run when it took it, the turn started for it when it did
 * not (or the run it joined in turn), and the joined run's own outcome when a
 * stop dropped it. A message no run could take, because the turn started for
 * it was refused, rejects `result()` with that refusal.
 */
function joinedServerTurn(
  threadId: string,
  joined: { run: AgentRun; answer: Promise<JoinAnswer> },
): AgentTurn {
  // The running run's own request holds its hooks; the transcript being
  // stored is what this caller can wait for.
  const own = serverTurnHandle(
    threadId,
    joined.run,
    persisted.get(joined.run) ?? joined.run.result().then(noop, noop),
    true,
  );
  let result: Promise<AgentTurnResult> | undefined;
  return {
    ...own,
    stop: (stopParams) => {
      stopByCaller(joined.run, stopParams);
      void joined.answer.then((answer) => {
        if ("run" in answer) stopByCaller(answer.run, stopParams);
      }, noop);
    },
    result: () =>
      (result ??= (async () => {
        const answer = await joined.answer;
        if (answer.kind === "refused") {
          await own.result();
          throw answer.error;
        }
        if (answer.kind === "dropped" || answer.run === joined.run) return own.result();
        return serverTurnHandle(threadId, answer.run, answer.hooks).result();
      })()),
  };
}

/** Every value `ifBusy` may be. */
const BUSY_POLICIES: readonly AgentTurnBusyPolicy[] = [
  "supersede",
  "queue",
  "join",
  "parallel",
  "skip",
];

/**
 * What a turn hands `AgentRun.join`: its text and files, or a server turn's
 * event. `null` for a turn that has nothing to join with: no message, or
 * answers to tool calls, which belong to the end of a run, not its middle.
 */
function joinTurnOf(
  turn: ClientTurn | undefined,
  event: AgentTurnEvent | undefined,
): AgentJoinTurn | null {
  if (event) {
    return {
      event: {
        name: event.name,
        ...(event.text !== undefined ? { text: event.text } : {}),
        ...(event.data !== undefined ? { data: event.data } : {}),
      },
    };
  }
  if (!turn || (turn.toolResults && turn.toolResults.length > 0)) return null;
  if (!turn.text && !(turn.files && turn.files.length > 0)) return null;
  return {
    ...(turn.text ? { text: turn.text } : {}),
    ...(turn.files && turn.files.length > 0 ? { files: turn.files } : {}),
    ...(turn.localId ? { localId: turn.localId } : {}),
  };
}

/** A turn's message as `AgentRunningTurn` describes it. */
function runningTurnMessage(turn: ClientTurn | AgentJoinTurn | undefined): AgentRunningTurnMessage {
  if (!turn) return {};
  const event = "event" in turn ? turn.event : undefined;
  const text = event ? event.text : turn.text;
  return {
    ...(text ? { text } : {}),
    ...(!event && turn.files && turn.files.length > 0 ? { files: turn.files } : {}),
    ...(event ? { event: { name: event.name } } : {}),
  };
}

/** What a client may send as `ifBusy`: `"skip"` is `startTurn`'s alone. */
const CLIENT_BUSY_POLICIES: readonly AgentClientBusyPolicy[] = [
  "supersede",
  "queue",
  "join",
  "parallel",
];

/** What `AgentController.attachmentLimits` answers. Both optional. */
export type AttachmentLimits = {
  /** The largest file accepted, in bytes. */
  maxBytes?: number;
  /** `<input accept>` entries: `".pdf"`, `"image/*"`, `"text/csv"`. */
  accept?: string[];
};

/** The file `AgentController.checkUpload` is asked about: what it is, not its bytes. */
export type UploadCheckFile = {
  /** The file's name as the client sent it, `"upload"` when it sent none. */
  name: string;
  /** In bytes. */
  size: number;
  /** As the client sent it, `"application/octet-stream"` when it sent none. */
  mimeType: string;
};

/**
 * What an upload hook is told beyond the request (#836): the client's `body`
 * option (what `attachmentScope` gets) and the thread the upload is for, when
 * the store knows it.
 */
export type UploadContext<Body extends object = Record<string, unknown>> = {
  body: Body;
  /** Only a thread the store found; an id it has never seen is left out. */
  threadId?: string;
};

/**
 * What `AgentController.checkUpload` returns to refuse a file. Answered **422**
 * with `{ error: { code, message } }`, which `useChat().attach()` rejects with
 * as an `AttachError` carrying the same `code` and `message`.
 */
export type UploadRefusal = {
  /** A code the composer can switch on. `"upload_refused"` when left out. */
  code?: string;
  /** The sentence the person reads. */
  message: string;
};

/**
 * What `POST /<path>/files` answers.
 *
 * TWO IDS, AND THEY ARE NOT INTERCHANGEABLE. `fileId` is the *provider's* id and
 * means exactly what it always meant — the value a `FilePart` carries so the
 * model can see the file. `attachmentId` is *gemi's*, and is the handle a tool
 * resolves through `ScopedAttachments` to get the bytes back. A file can have
 * both, and usually does.
 *
 * `fileId` stays first and stays named that on purpose: `useChat.uploadFile`
 * already reads it, apps already put it in a `FilePart`, and renaming it or
 * folding the two into one id would break vision for every existing app while
 * looking like a tidier API. The two ids exist because there are two systems
 * holding the file.
 *
 * Both are optional, and `destination` says which to expect: `provider` has no
 * `attachmentId` (nothing was kept), `storage` has no `fileId` (the provider
 * never saw it, so there is nothing for a `FilePart` to point at), `both` has
 * both.
 *
 * `destination` ALONE IS NOT ENOUGH TO SAY WHY AN ID IS MISSING, which is why
 * `downgraded` is here. An upload that reached a route with no authentication
 * and no `threadId` answers `destination: "provider"` — truthfully, that is
 * where the bytes went — and so does a controller that deliberately returns
 * `"provider"` from `attachmentDestination`. Those two answers were byte
 * identical, and they are the opposite situations: one is the app's policy
 * working, the other is the app's policy silently not applying because the
 * server could not tell who was calling. The server logs the second one once
 * per process; the client saw nothing at all. `downgraded` is the difference,
 * carried in the answer so a client — or an integration test — can assert on
 * it.
 */
export type UploadResult = {
  /** The provider's id, for a `FilePart`. Absent when the file never went there. */
  fileId?: string;
  /** gemi's id, for a tool. Absent when nothing was kept — see `attachmentScope`. */
  attachmentId?: string;
  name: string;
  mimeType: string;
  size: number;
  destination: AttachmentDestination;
  /**
   * Set only when the app's policy asked for a copy and the request had no
   * subject to file it under, so the upload fell back to the provider alone.
   * Absent when `destination` is what the app actually chose.
   *
   * A string rather than `true` because there is exactly one reason today and
   * there will be more (a store that refused the write, say), and a boolean
   * that later needs a reason beside it is two fields where one would have
   * done.
   */
  downgraded?: "no_scope";
};

/**
 * `Controller.kind` is typed as the literal `"controller"`, so a subclass that
 * declares a `kind` of its own fails the static-side check (TS2417). Widening
 * it belongs in `http/Controller.ts`, which this slice does not own; erasing
 * the static side of the base here is the smaller change and costs nothing —
 * `Controller.kind` has no reader, in this package or out of it.
 */
const ControllerBase = Controller as new () => Controller;

/**
 * The thread a `stream` is setting up on, to the setup ahead of it. Module
 * level because the controller is constructed per request, so nothing on it
 * can be seen by the next request; keyed by thread rather than held on
 * `liveRuns` because it guards the controller's protocol, not the frames. An
 * entry is removed once the last setup queued on it releases.
 */
const threadLocks = new Map<string, Promise<void>>();

/**
 * Each run to the promise that its transcript has been stored. Weak, so a run
 * the map has evicted is not kept alive here for a promise nobody will ask for.
 */
const persisted = new WeakMap<AgentRun, Promise<void>>();

/**
 * The run a `startTurn` request started, by that request (#839). `stream`
 * answers a `Response`, which is what a route needs; `startTurn` needs the run
 * itself and the promise that its hooks are done, and this is how it gets them
 * without `stream` growing a second return shape. Weak, so a request nobody
 * reads back leaves nothing behind.
 */
const serverTurns = new WeakMap<
  HttpRequest<any, any>,
  { run: AgentRun; hooks: Promise<void> } | null
>();

/** The `scope` each `startTurn` was given, by the request it built (#1177). */
const serverTurnScopes = new WeakMap<HttpRequest<any, any>, string>();
/** `startTurn`'s busy policy, by the request it built (#1178). A route's turn reads the client's `ifBusy` instead. */
const busyPolicies = new WeakMap<HttpRequest<any, any>, AgentTurnBusyPolicy>();

/** Whether `response` is a run's stream rather than a refusal. */
function isEventStream(response: Response): boolean {
  return response.headers.get("Content-Type")?.startsWith("text/event-stream") ?? false;
}

/** What `busyPolicy` is told about each run a controller started. Weak, like `persisted`. */
const runRecords = new WeakMap<
  AgentRun,
  {
    startedAt: Date;
    owner: string | null;
    turn: AgentRunningTurnMessage;
    joined: AgentRunningTurnMessage[];
    body: unknown;
  }
>();

/** Each threaded run's journal, so a parallel run can wait for what another has written. */
const journals = new WeakMap<AgentRun, TurnJournal>();

/**
 * A joined turn's answer (`"join"`), by the response `withThread` built for
 * it: settles once the stream it answers has ended, including the turn
 * started after when the run did not take the message. What the turn's
 * `maxConcurrentRuns` slot is held for.
 */
const joinHolds = new WeakMap<Response, Promise<unknown>>();

/** The run each request started, once it has, with the promise its hooks are done. */
const turnRuns = new WeakMap<HttpRequest<any, any>, { run: AgentRun; hooks: Promise<void> }>();

/** How `stream`'s turn is started: alone on its thread, or beside the runs going (`"parallel"`). */
type StartMode = {
  parallel: boolean;
  /** Frees the parallel run's own `maxConcurrentRuns` slot. */
  release?: () => void;
};
const SOLO: StartMode = { parallel: false };

/** What `withThread` needs to decide a busy thread's policy. */
type BusyTurn = {
  req: HttpRequest<any, any>;
  requested: AgentTurnBusyPolicy | undefined;
  /** Whether `busyPolicy` is asked; a regenerate is not. */
  decide: boolean;
  source: "client" | "server";
  turn: ClientTurn | undefined;
  body: any;
  /** `runLimitKey`'s answer, for a parallel run's own slot. */
  limitKey: string | null;
  /**
   * Set once a parallel turn has waited, outside the lock, for the runs going
   * to take their turns in: the policy it was given, and the runs it waited
   * for, which it does not wait for again (see `PARALLEL_INTAKE_WAIT_MS`).
   */
  intake?: { policy: AgentTurnBusyPolicy; waited: WeakSet<AgentRun> };
};

/**
 * How long a parallel turn waits for a run going on its thread to take its
 * own turn in before it reads the thread anyway. The wait is outside the
 * thread's lock, so it holds up no other turn; the limit is for a run that
 * takes long to reach its first model call (a slow tool it re-enters, a slow
 * limiter).
 */
const PARALLEL_INTAKE_WAIT_MS = 5_000;

/** Each run's intake (see `intakeOf`), once a parallel turn has asked. */
const intakes = new WeakMap<AgentRun, { done: boolean; promise: Promise<void> }>();

/** A `startTurn` that joined a run, by the request it built. See `AgentTurn.joined`. */
const serverJoins = new WeakMap<
  HttpRequest<any, any>,
  { run: AgentRun; answer: Promise<JoinAnswer> }
>();

/**
 * What became of a joined message (`"join"`):
 *
 * - `answered`: a run took it, the one it joined or, after that one ended
 *   without it, the turn started for it (or a run that turn joined).
 * - `dropped`: the run it joined was stopped by a caller (`/stop`,
 *   `AgentTurn.stop`) before reading it. Nothing is started or stored for it:
 *   a stop stops the conversation, messages sent into it included.
 * - `refused`: the turn started for it was refused (a limit, another user's
 *   run, `"skip"`). The message is stored, unanswered, so it is not lost, and
 *   the refusal is reported: an `error` frame on the stream, and `result()`
 *   rejecting for `startTurn`.
 */
type JoinAnswer =
  | { kind: "answered"; run: AgentRun; hooks: Promise<void> }
  | { kind: "dropped" }
  | { kind: "refused"; error: AgentTurnError; stored: AgentMessage | null };

/** By the response `joinResponse` answered: what became of its message. */
const joinAnswers = new WeakMap<Response, Promise<JoinAnswer>>();

/**
 * Runs a caller stopped (`/stop`, `AgentTurn.stop`), as against runs stopped
 * by a supersede or a time limit: their untaken joined messages are dropped
 * rather than handed on to a turn of their own.
 */
const stoppedByCaller = new WeakSet<AgentRun>();

function stopByCaller(run: AgentRun, params?: { reason?: string }): void {
  stoppedByCaller.add(run);
  run.stop(params);
}

/** What a stand-in for a run another instance holds stands for (#1416). See `remoteRun`. */
const remoteRuns = new WeakMap<AgentRun, RelayedRun>();
/**
 * The stand-ins, by relay and run id, while their runs go: one object per
 * run, so what is kept by run (`intakes`, a parallel turn's `waited`, a
 * memoized end) holds across a turn's passes through the lock.
 */
const standIns = new WeakMap<RunRelay, Map<string, AgentRun>>();
/** The thread's shared lease a turn holds while it starts its run, by its request. */
const threadLeases = new WeakMap<HttpRequest<any, any>, ThreadLease>();

/**
 * A stand-in for a run another instance holds, as `withThread` handles runs:
 * `stop` asks its holder through the relay, `result` settles once it has
 * ended and its messages are stored, `frames` reads it from the relay, and
 * it has no `join`, so a turn that would join it waits for it instead.
 */
function remoteRun(relay: RunRelay, info: RelayedRun): AgentRun {
  let byId = standIns.get(relay);
  if (!byId) {
    byId = new Map();
    standIns.set(relay, byId);
  }
  const known = byId.get(info.runId);
  if (known) return known;
  // Rejects when the relay stays unreachable: a supersede waiting on it fails
  // rather than hangs.
  const ended = relay.ended(info.runId);
  const run = {
    runId: info.runId,
    denials: [],
    stop(params?: { reason?: string }) {
      void relay.stop(info.runId, { reason: params?.reason, byCaller: false }).catch(noop);
    },
    result: () => ended,
    async *frames(from?: number) {
      yield* await relay.replay(info.runId, from);
    },
  } as unknown as AgentRun;
  remoteRuns.set(run, info);
  byId.set(info.runId, run);
  const forget = () => {
    if (byId.get(info.runId) === run) byId.delete(info.runId);
  };
  ended.then(forget, forget);
  return run;
}

/**
 * Settles once `run` has taken its own turn in (its first model call has
 * started, it asked a question, or it ended) and its journal has written
 * what that changed. Watched from the first time a parallel turn asks.
 */
function intakeOf(
  run: AgentRun,
  journal: TurnJournal | undefined,
): { done: boolean; promise: Promise<void> } {
  const known = intakes.get(run);
  if (known) return known;
  const watched = (async () => {
    for await (const frame of run.frames()) {
      const type = frame.event.type;
      if (type === "message-start" || type === "awaiting-input" || type === "run-end") return;
    }
  })().catch(noop);
  const intake = { done: false, promise: Promise.resolve() };
  intake.promise = Promise.race([watched, run.result().then(noop, noop)])
    .then(() => journal?.settled())
    .then(noop, noop)
    .then(() => {
      intake.done = true;
    });
  intakes.set(run, intake);
  return intake;
}

/**
 * `startTurn`'s event, by the request it built (#1181). Kept off the request's
 * body on purpose: a client posting to the route cannot write one.
 */
const serverEvents = new WeakMap<HttpRequest<any, any>, AgentTurnEvent>();

/** What `withThread` answers a `"skip"` turn on a busy thread. Never sent: `startTurn` reads it. */
const THREAD_BUSY = "thread_busy";

/** The URL of the request `startTurn` builds. Nothing routes to it. */
const SERVER_TURN_URL = "http://gemi.internal/__gemi/agent-turn";

/**
 * Turns read but not yet registered, by the client's name for them.
 *
 * A run can be stopped from `register` on, and named from `run-start` on. What
 * `/stop` could not reach was a turn still waiting its place on the thread —
 * which is where a user who sent twice and thought better of it presses stop,
 * and the wait is now as long as the old run's unwind. Falling through to
 * `threadId` there found the old run, already stopping, said `stopped: true`,
 * and the queued turn started anyway: unwatched, billing, and with no handle
 * left on the client that had let go of it. The entry is marked rather than
 * removed, because the turn itself is what answers once its wait is over.
 */
const pendingTurns = new Map<string, { cancelled: boolean; owner: string | null }>();

// --- limits (#444) -------------------------------------------------------

/** `AgentController.maxBodyBytes`'s default. */
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** `AgentController.maxHistoryMessages`'s default. */
export const DEFAULT_MAX_HISTORY_MESSAGES = 1000;
/** `AgentController.maxConcurrentRuns`'s default. */
export const DEFAULT_MAX_CONCURRENT_RUNS = 5;
/**
 * What `maxThreadRuns` answers: how many runs one thread may have going, and
 * what a parallel turn past that does. A bare number refuses it (429
 * `too_many_runs`); `overflow: "queue"` holds it until one of the runs ends,
 * then starts it as a parallel run.
 */
export type ThreadRunLimit = number | { max: number; overflow: "queue" | "reject" };

/**
 * `maxThreadRuns`'s answer, checked: a typo must not turn the limit off
 * (`NaN` is never reached) or turn a queue into a refusal. Throws, which
 * fails the turn, as a `busyPolicy` answer it does not know does.
 */
function threadRunLimit(limit: ThreadRunLimit): { max: number; overflow: "queue" | "reject" } {
  const { max, overflow } =
    typeof limit === "number" ? { max: limit, overflow: "reject" as const } : (limit ?? ({} as never));
  const whole = max === Infinity || (Number.isInteger(max) && max > 0);
  if (!whole || (overflow !== "queue" && overflow !== "reject")) {
    throw new TypeError(
      `AgentController.maxThreadRuns answers a positive whole number (or Infinity), or { max, overflow: "queue" | "reject" }; got ${JSON.stringify(limit)}.`,
    );
  }
  return { max, overflow };
}

/** `AgentController.maxThreadRuns`'s default. */
export const DEFAULT_MAX_THREAD_RUNS = 3;
/** The cap on `attach` and `stop` bodies, which carry ids and nothing else. */
const SMALL_BODY_BYTES = 64 * 1024;

const noop = () => {};

/**
 * The runs each `runLimitKey` has going, by lane: a thread is one lane however
 * many turns are queued or superseding on it, and a stateless turn is a lane
 * of its own. A lane is held from the moment its turn is admitted until its
 * last run ends.
 */
class RunSlots {
  private byKey = new Map<string, Map<string, number>>();

  /**
   * Admits a turn in `lane` for `key`, or answers `null` when `key` already
   * holds `limit` other lanes. Synchronous, so two turns arriving together
   * cannot both see the last free slot. The function it returns frees the
   * turn's hold; calling it twice is harmless.
   */
  take(key: string, lane: string, limit: number): (() => void) | null {
    let lanes = this.byKey.get(key);
    if (!lanes?.has(lane) && (lanes?.size ?? 0) >= limit) {
      return null;
    }
    if (!lanes) {
      lanes = new Map();
      this.byKey.set(key, lanes);
    }
    lanes.set(lane, (lanes.get(lane) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.byKey.get(key);
      const count = (current?.get(lane) ?? 1) - 1;
      if (!current) return;
      if (count > 0) {
        current.set(lane, count);
      } else {
        current.delete(lane);
        if (current.size === 0) this.byKey.delete(key);
      }
    };
  }
}

/**
 * Slots are counted per `liveRuns` registry rather than per process: the
 * registry is what holds the runs being counted, and an app (or a test) with
 * two registries has two sets of runs.
 */
const runSlots = new WeakMap<object, RunSlots>();
/**
 * Who is watching each thread (`POST /<path>/watch`, #1180), per `liveRuns`
 * registry like `runSlots`: a run is announced to the watchers of the
 * registry it was registered in. Per process, like the runs themselves.
 */
const threadWatchers = new WeakMap<object, Map<string, Set<(runId: string) => void>>>();

function watchersFor(liveRuns: object): Map<string, Set<(runId: string) => void>> {
  let watchers = threadWatchers.get(liveRuns);
  if (!watchers) {
    watchers = new Map();
    threadWatchers.set(liveRuns, watchers);
  }
  return watchers;
}

/** Tells the thread's watchers a run started on it. Never throws: a watcher is a stream that may be gone. */
function announceRun(liveRuns: object, threadId: string, runId: string): void {
  const listeners = threadWatchers.get(liveRuns)?.get(threadId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener(runId);
    } catch {
      // A closed stream; its cancel removes it.
    }
  }
}

function runSlotsFor(liveRuns: object): RunSlots {
  let slots = runSlots.get(liveRuns);
  if (!slots) {
    slots = new RunSlots();
    runSlots.set(liveRuns, slots);
  }
  return slots;
}

/**
 * The key that carries `Body` on the instance type.
 *
 * A `declare const` unique symbol, so it exists only in the type layer — the
 * same device `Schema.ts` uses for its output type, and for the same reason: a
 * real property would be one an app could see, serialise or depend on.
 */
declare const BODY: unique symbol;

/**
 * What `authorizeRequest` is told about the request, per route.
 *
 * A union on `route` because `body` exists on only two of them: `stream` and
 * `upload` carry the client's `body` option, `attach` and `stop` carry none.
 * Typing it optional everywhere would make every reader of `body.pageId` on
 * `stream` write a check for a case that cannot happen there; narrowing on
 * `route` says which case it is. An override written against the older
 * `{ route; threadId? }` shape still accepts every member.
 */
export type AuthorizeRequestParams<Body extends object = Record<string, unknown>> =
  | { route: "stream" | "upload"; threadId?: string; body: Body }
  | { route: "attach" | "stop"; threadId?: string; body?: undefined };

/**
 * What `AgentController.attachmentRetention` is told (#1307): which route asks
 * (`upload` for an upload, `stream` for a turn and what its tools store), the
 * thread when there is one the store knows, and the client's `body` option.
 */
export type AttachmentRetentionParams<Body extends object = Record<string, unknown>> = {
  route: "stream" | "upload";
  threadId?: string;
  body: Body;
};

/** What `AgentController.sweepAttachments` answers. */
export type AttachmentSweepResult = {
  /** Attachments and provider-only files deleted. */
  deleted: number;
  /** Ones that could not be deleted; each was passed to `reportHookFailure`, and is tried again next sweep. */
  failed: number;
};

/**
 * What `AgentController.runTools()` answers for a turn (#1123): tools added to
 * the agent's for this run, and which tools the model is offered. Both are
 * optional; see `AgentStreamParams.tools` and `AgentStreamParams.activeTools`.
 */
export type AgentRunTools = {
  tools?: readonly ToolEntry[];
  activeTools?: readonly string[];
};

/**
 * HOOKS SHARED BY SEVERAL AGENT CONTROLLERS (#989), assigned to a controller's
 * `hooks`. Each one stands in for gemi's default of the controller method with
 * the same name, and takes the same arguments. See `AgentController.hooks`.
 *
 * Plain functions, not methods: they get no `this`. What one hook leaves for
 * another in the same turn (a charge made in `context`, settled in
 * `onStreamComplete`) goes on `req.state`, which every hook reaches
 * (`ctx.req.state` in the event hooks).
 */
export type AgentControllerHooks<Body extends object = object, Ctx = AgentContext> = {
  authorizeRequest?: (
    req: HttpRequest<any, any>,
    params: AuthorizeRequestParams<Body>,
  ) => void | Promise<void>;
  runOwner?: (req: HttpRequest<any, any>) => string | null | Promise<string | null>;
  runLimitKey?: (
    req: HttpRequest<any, any>,
    params: { owner: string | null; threadId?: string },
  ) => string | null | Promise<string | null>;
  busyPolicy?: (
    req: HttpRequest<any, any>,
    params: BusyPolicyParams<Body>,
  ) => AgentTurnBusyPolicy | Promise<AgentTurnBusyPolicy>;
  maxThreadRuns?: (
    req: HttpRequest<any, any>,
    params: { threadId: string; owner: string | null; body: Body },
  ) => ThreadRunLimit | Promise<ThreadRunLimit>;
  instructions?: (
    req: HttpRequest<any, any>,
    extra: { body: Body },
  ) => string | Promise<string> | void;
  reasoning?: (
    req: HttpRequest<any, any>,
    extra: { body: Body },
  ) => ReasoningEffort | void | Promise<ReasoningEffort | void>;
  skills?: (
    req: HttpRequest<any, any>,
    extra: { body: Body },
  ) => readonly SkillDefinition[] | void | Promise<readonly SkillDefinition[] | void>;
  runTools?: (
    req: HttpRequest<any, any>,
    extra: { body: Body; context: Ctx },
  ) => AgentRunTools | void | Promise<AgentRunTools | void>;
  usageLimits?: (
    req: HttpRequest<any, any>,
    extra: { body: Body; context: Ctx },
  ) => AgentUsageLimits | void | Promise<AgentUsageLimits | void>;
  trailingContext?: (
    req: HttpRequest<any, any>,
    extra: { body: Body; context: Ctx },
  ) => string | void | Promise<string | void>;
  /** Builds the run's context. `Ctx` is the agents' (see `defineAgentHooks`). */
  context?: (req: HttpRequest<any, any>, extra: { body: Body }) => Ctx | Promise<Ctx>;
  memoryScopes?: (
    req: HttpRequest<any, any>,
    extra: { body: Body },
  ) => AgentMemoryScopes | Promise<AgentMemoryScopes>;
  prepareStep?: (
    step: PrepareStepContext<Ctx>,
    ctx: AgentHookContext,
  ) => PrepareStepResult | void | Promise<PrepareStepResult | void>;
  attachmentScope?: (
    req: HttpRequest<any, any>,
    threadId?: string,
    extra?: { body: Body },
  ) => AttachmentScope | null | Promise<AttachmentScope | null>;
  attachmentLimits?: (
    req: HttpRequest<any, any>,
  ) => AttachmentLimits | null | Promise<AttachmentLimits | null>;
  checkUpload?: (
    file: UploadCheckFile,
    req: HttpRequest<any, any>,
    ctx: UploadContext<Body>,
  ) => UploadRefusal | null | void | Promise<UploadRefusal | null | void>;
  prepareUpload?: (
    file: File,
    req: HttpRequest<any, any>,
    ctx: UploadContext<Body>,
  ) => File | UploadRefusal | null | void | Promise<File | UploadRefusal | null | void>;
  attachmentDestination?: (
    file: File,
    req: HttpRequest<any, any>,
    extra?: UploadContext<Body>,
  ) => AttachmentDestination | Promise<AttachmentDestination>;
  attachmentRetention?: (
    req: HttpRequest<any, any>,
    params: AttachmentRetentionParams<Body>,
  ) => AttachmentRetention | null | Promise<AttachmentRetention | null>;
  onMessage?: (message: AgentMessage, ctx: AgentHookContext) => void | Promise<void>;
  onToolCall?: (
    call: { toolCallId: string; name: string; input: unknown },
    ctx: AgentHookContext,
  ) => void | Promise<void>;
  onToolResult?: (
    result: ToolResultPart,
    ctx: AgentHookContext,
    call: ToolResultCall,
  ) => void | Promise<void>;
  onAwaitingInput?: (pending: PendingToolCall[], ctx: AgentHookContext) => void | Promise<void>;
  redactError?: (error: AgentError, info: ErrorRedactionInfo, ctx: AgentHookContext) => AgentError;
  onError?: (error: AgentRunFailure, ctx: AgentHookContext) => void | Promise<void>;
  onProviderRetry?: (info: AgentProviderRetry, ctx: AgentHookContext) => void | Promise<void>;
  onStreamComplete?: (
    result: AgentRunResult<any, any>,
    ctx: AgentHookContext,
  ) => void | Promise<void>;
  reportHookFailure?: (error: unknown) => void;
};

/**
 * Types an `AgentControllerHooks` object for the `Body` its controllers take,
 * so each hook's parameters are typed without annotating them (#989). It
 * returns the object unchanged.
 *
 * ```ts
 * export const chatHooks = defineAgentHooks<{ pageId: string }>({
 *   runOwner: (req) => teamOwner(req),
 *   async onStreamComplete(result, ctx) {
 *     await settle(result, ctx.req.state.get(charge));
 *   },
 * });
 * ```
 *
 * A controller whose `Body` has at least these fields can use it.
 *
 * `Ctx` types a shared `context` hook (and `prepareStep`'s `step.context`) for
 * agents with a context of their own (#1019): `defineAgentHooks<PageBody,
 * PageContext>({ context: ... })`. It defaults to the app's `AgentContext`.
 * Hooks that build no context fit any controller, whatever its agent's.
 */
export function defineAgentHooks<Body extends object = object, Ctx = AgentContext>(
  hooks: AgentControllerHooks<Body, Ctx>,
): AgentControllerHooks<Body, Ctx> {
  return hooks;
}

export abstract class AgentController<
  A extends AnyAgent = AnyAgent,
  /**
   * The extra fields `useChat`'s `body` option sends with every turn, as they
   * arrive in `instructions()` and on `ctx.body`.
   *
   * Declaring it also types the client: `useChat` reads it back off the route
   * through `AgentRouteRPC`, so a `body` the controller does not expect is a
   * compile error at the call site rather than an `undefined` three layers
   * into a tool. It types the shape, not the contents — see `instructions`.
   *
   * Constrained to `object`, not `Record<string, unknown>`: an `interface` gets
   * no implicit index signature, so the tighter bound refused
   * `interface PageBody { pageId: string }` with a `TS2344` that names the
   * constraint and not the reason. An interface is how most apps write a request
   * shape, and turning that into a puzzle about `type` versus `interface` is a
   * poor first impression of the feature.
   */
  Body extends object = Record<string, unknown>,
> extends ControllerBase {
  static kind = "agent-controller" as const;

  /**
   * `Body`, in a position nothing can shorten away.
   *
   * It has to appear on the instance type for `AgentRouteRPC` to infer it, and
   * `instructions`'s second parameter is not a safe place to leave that job:
   * TypeScript's parameter-wise inference stops at the shorter signature, so a
   * controller overriding `instructions(req)` — which is every override written
   * before this existed, since that was the only signature — supplied no
   * candidate and silently fell back to the open record. The client-side
   * checking then vanished on the most ordinary upgrade path, with nothing to
   * read.
   *
   * `declare` so it emits no field: there is no value here, only a type for
   * `infer B` to find. Optional and never assigned, so no subclass has to
   * mention it.
   */
  declare readonly [BODY]?: Body;

  /** The agent this controller serves. A property rather than a constructor
   *  argument so `Router.agent(ChatController)` can take the class, matching how
   *  every other controller is mounted. */
  abstract agent: A;

  /**
   * HOOKS SHARED WITH OTHER CONTROLLERS (#989), so an app's chats can share
   * their authorization, run owner, upload rules and billing without an
   * app-level base class between them and this one. Assign a module-level
   * object made with `defineAgentHooks`:
   *
   *   export const chatHooks = defineAgentHooks<{ pageId: string }>({
   *     authorizeRequest: (req, params) => authorizePage(req, params),
   *     runOwner: (req) => teamOwner(req),
   *   });
   *
   *   class PageChatController extends AgentController<typeof pageAgent, PageBody> {
   *     agent = pageAgent;
   *     hooks = chatHooks;
   *   }
   *
   * Each hook stands in for gemi's default of the method with the same name.
   * A method the controller overrides itself wins over the hook, and reaches
   * it with `super.method(...)`, exactly as it would reach a base class's.
   * Unset (the default), every method is gemi's own.
   *
   * Hooks of any `Ctx` are accepted, so a controller whose agent has a
   * context of its own (#1019) can share hooks that build none. Such a
   * controller builds its context in its own `context()`, which is checked
   * against the agent; a shared `context` hook is checked only against the
   * `Ctx` its `defineAgentHooks` names.
   */
  protected hooks?: AgentControllerHooks<Body, any>;

  /**
   * Defaults to the process-wide `MemoryAgentStore`.
   *
   * Whatever you put here, make it something that outlives the request: this
   * controller is constructed fresh for every call, so `store = new
   * MemoryAgentStore()` written here is an empty store on every turn and a
   * threaded conversation silently reads back nothing. Assign a module-level
   * instance, or a store whose state is somewhere else entirely.
   */
  store: AgentStore = defaultAgentStore;

  /**
   * THE STORE SCOPE OF THIS REQUEST (#1177): a tenant key (an organisation,
   * workspace or app id) that keeps the tenant's threads apart from every
   * other's. When it answers one, `stream` and `upload` use
   * `store.forScope(scope)` instead of `store`, so a thread of another scope
   * is a 404 like an unknown id, and `attach` and `watch` answer 404 for a
   * thread not in the scope (they carry no `body`: it is `{}` there). `null`
   * (the default) uses `store` as it is.
   *
   * ```ts
   * protected storeScope(req, { body }) {
   *   return `org:${req.ctx().user.orgId}`;
   * }
   * ```
   *
   * Called once per request, before the store is first read, with the
   * client's `body` (the same unchecked claim `authorizeRequest()` gets): derive
   * the scope from the authenticated user where you can. Server-started turns
   * (`startTurn`, voice) come through here too, with the turn's `user` and
   * `body`; `startTurn({ scope })` passes one explicitly, which wins. The store
   * must implement `forScope` (`DatabaseAgentStore` and `MemoryAgentStore`
   * do); one that does not is an error.
   */
  protected storeScope(
    req: HttpRequest<any, any>,
    params: { body: Body },
  ): string | null | Promise<string | null> {
    void req;
    void params;
    return null;
  }

  /**
   * The scope this instance's `store` was bound to by its request, `null` for
   * an unscoped one, `undefined` before any. The scoped view lives on the
   * instance because everything a run does after the request (the journal,
   * the transcript, a queued turn) reads `this.store`. That is safe because
   * gemi builds a controller per request: the router, `startTurn` and the
   * voice bridge (which calls `startTurn`) all construct a fresh one.
   */
  private boundScope: string | null | undefined = undefined;

  /**
   * For the routes that do not read the store (`attach`, `watch`): whether
   * the thread is in this request's scope. Always true when the request has
   * none, so an unscoped controller still never consults the store there.
   */
  private async threadInScope(req: HttpRequest<any, any>, threadId: string): Promise<boolean> {
    // Neither route carries the app's `body`.
    await this.scopeStore(req, {} as Body);
    if (this.boundScope === null) return true;
    return (await this.store.loadThread(threadId)) !== null;
  }

  /**
   * Swaps `store` for its scoped view, once per request. An instance reused
   * for a request in another scope (app code calling `stream` twice on one
   * controller) is refused rather than handed the first request's view, or
   * left to rescope the store under a run that is still going.
   */
  private async scopeStore(req: HttpRequest<any, any>, body: Body): Promise<void> {
    const explicit = serverTurnScopes.get(req);
    const scope = explicit ?? (await this.storeScope(req, { body })) ?? null;
    if (this.boundScope !== undefined) {
      if (this.boundScope !== scope) {
        throw new Error(
          "This AgentController instance already served a request in another store scope. Build a controller per request (the router and startTurn do).",
        );
      }
      return;
    }
    if (scope !== null) this.store = scopedStore(this.store, scope);
    this.boundScope = scope;
  }

  /**
   * Defaults to the process-wide map. Overridable so a test — or an app running
   * two agents that must not see each other's runs — can hold its own; not so
   * that it can be moved off the process, which is not a thing that can be
   * done. See `MemoryLiveRuns`.
   */
  liveRuns: MemoryLiveRuns = defaultLiveRuns;

  /**
   * MORE THAN ONE INSTANCE (#1416): what the other instances see of this one's
   * runs. `null` (the default) keeps runs, `watch`, `attach`, `stop` and the
   * thread's lock in the process, as `liveRuns` does. Assign one shared
   * relay (a `DatabaseRunRelay`, module-level like `voiceStore`) and:
   *
   * - `watch` on any instance announces runs started on any other, and
   *   `attach` streams them (their frames are relayed as they go);
   * - `stop` reaches a run held elsewhere;
   * - the thread's lock is taken across instances, and the busy policy sees
   *   every instance's runs: `supersede` stops them, `queue` and `skip` wait
   *   for or skip them. `join` cannot put a message into a run in another
   *   process, so it waits for that run like `queue`.
   */
  runRelay: RunRelay | null = null;

  /**
   * VOICE (#921): what `this.voice(Controller)` needs to run voice calls in
   * front of this agent. Absent, the voice routes answer 404. See
   * `VoiceConfig` and `docs/ai-voice.md`.
   */
  voice?: VoiceConfig<Body>;

  /**
   * Where voice sessions are recorded, so a `PATCH` or `DELETE` that lands on
   * another instance finds the call. Defaults to the process-wide
   * `MemoryVoiceSessionStore`: assign a shared one when more than one instance
   * serves the route.
   */
  voiceStore: VoiceSessionStore = defaultVoiceStore;

  /**
   * Where attachment *records* live — the row that says which bytes, whose, and
   * under what id. Defaults to the process-wide `MemoryAttachmentStore`, with
   * the same warning `store` carries: assign something that outlives the
   * request, because this controller is constructed per call.
   */
  attachments: AttachmentStore = defaultAttachmentStore;

  /**
   * Where an attachment's *bytes* live. Defaults to the app's configured
   * `FileStorage` through the `Storage` facade, which resolves the driver per
   * call out of the container — so an app that configured S3 gets S3 here
   * without saying so twice.
   *
   * Overridable mostly for tests and for an app that keeps user uploads in a
   * different bucket from everything else.
   */
  attachmentStorage: AttachmentStorage = Storage;

  /**
   * How long an attachment kept for a `"turn"` (`attachmentRetention`) may wait
   * for its turn (#1307). An upload no turn ever names, or one whose turn never
   * completed in this process, stops resolving after this and is deleted by
   * `sweepAttachments`. One hour by default.
   */
  turnAttachmentMaxAgeMs = 60 * 60 * 1000;

  /**
   * Who uploaded each provider file id (#443). `upload` records the id under
   * `runOwner(req)`, and `stream` refuses a turn whose files name an id
   * recorded for another owner with a 403 `{ error: { kind: "permission",
   * message, status } }`. Defaults to the process-wide `MemoryFileOwners`; the
   * same warning as `store` applies — assign something that outlives the
   * request. An app with several processes, or that wants the binding to
   * survive a restart, gives it a table (see `FileOwners`).
   */
  fileOwners: FileOwners = defaultFileOwners;

  /**
   * Where the nonce of each answered approval or question is spent, which is
   * what makes a signed answer single-use (#445). On a stateless chat the
   * client carries its history and can rewind it to before a result existed;
   * the spent nonce is then the only thing that refuses the replayed answer.
   *
   * Defaults to the process-wide `MemoryNonceStore`, which is exact for one
   * instance and forgets on restart. An app running several instances (or
   * behind a load balancer whose affinity is best effort) assigns a shared
   * store, built once at module scope like `store`:
   *
   *   const nonces = new RedisNonceStore();
   *   class ChatController extends AgentController<typeof chat> {
   *     nonces = nonces;
   *   }
   *
   * or its own `NonceStore` over a table keyed by the nonce. In production a
   * stateless turn served with the in-memory default logs a warning once.
   */
  nonces: NonceStore = defaultNonceStore;

  /**
   * Where approved tools' executions are claimed and their results recorded,
   * so that an approval runs its tool at most once (#458). Off by default.
   *
   * The nonce makes an answer single-use; it does not remember what the tool
   * did. So a retried submit whose response was lost is refused ("already
   * used") although the tool acted, and an answer that reaches two instances
   * with unshared nonce stores runs the tool twice. With a receipt store the
   * first presentation claims the execution and records its result; a later
   * one gets that result back without running anything, and one that arrives
   * while the first is still running gets a `tool_error` result for the model.
   *
   * Assign one built at module scope, like `nonces`, shared by every instance:
   *
   *   const receipts = new RedisReceiptStore();
   *   class ChatController extends AgentController<typeof chat> {
   *     receipts = receipts;
   *   }
   *
   * or your own `ReceiptStore` over a table (see `store/Receipts.ts`).
   * `MemoryReceiptStore` is exact for one instance only.
   */
  receipts?: ReceiptStore;

  /**
   * Whether a turn may name a provider file id that `fileOwners` has no record
   * of. `false` by default, which is what keeps the change additive: an id
   * uploaded before the upgrade, before a restart (with the in-memory default),
   * on another process, or by the app outside `upload` still works, as every id
   * did before. An id that IS recorded for someone else is refused either way.
   *
   * Set it to `true` once `fileOwners` is durable and shared, to make the
   * binding complete: then an id is usable only by the owner it was recorded
   * for, or by anyone when it was recorded as anonymous. On a stateless chat
   * the client carries its history, so this also refuses a file a tool attached
   * earlier in the conversation; a strict app keeps its chats on a thread.
   */
  protected requireKnownFiles = false;

  /**
   * How long the request that started a run is held open for its hooks, in
   * milliseconds, once the run has settled. The run itself is not bounded
   * here — the request is held for as long as it runs — only the app's code
   * still going after it, from `onMessage` to an `onAwaitingInput` queued
   * behind a slow `onToolCall`.
   *
   * The hooks read the user from that request (`ctx.req.ctx().user`,
   * `Auth.user()`, a policied query), so the request stays open until they are
   * done; but a hook that never settles — a `fetch` with no timeout — would
   * then hold the store, the user and `onRequestEnd` forever, one per turn. Past
   * this the request ends anyway: `onRequestEnd` runs, the user is released,
   * and the hook runs on without one. Thirty seconds is far past a healthy
   * write or notification, so a hook that reaches it is hung rather than slow.
   * Raise it for a hook that is legitimately longer; `Infinity` holds the
   * request until the hooks are done, however long that is.
   */
  protected hookHoldMs = 30_000;

  /**
   * Appended to the agent's static instructions for this request — the user's
   * name, tenant, today's date.
   *
   * `body` is what `useChat`'s `body` option sent, with the four keys the wire
   * format owns removed. It is the only way to read it here: this controller
   * consumes the request body itself, so `await req.input()` answers `Body
   * already used` and takes the whole turn down with it.
   *
   * It is client-controlled, exactly like any request body. `Body` types what
   * arrives, it does not check it — a client can send anything, and a tenant id
   * read from here is the client's claim about which tenant it wants, not the
   * middleware's finding about who it is.
   */
  instructions(req: HttpRequest<any, any>, extra: { body: Body }): string | Promise<string> | void {
    return this.hooks?.instructions?.(req, extra);
  }

  /**
   * The reasoning effort for this turn's run (#975), when it should differ
   * from the agent's: a turn the app knows is small, say. Answer nothing to
   * keep the agent's. `prepareStep` can still change it for one model call,
   * and sees this as `step.reasoning`.
   *
   *   protected reasoning(req, { body }) {
   *     return body.selection ? "low" : undefined;
   *   }
   *
   * Called once per turn, after `authorizeRequest()`, beside `instructions()`.
   * `body` is client-controlled, as there.
   */
  protected reasoning(
    req: HttpRequest<any, any>,
    extra: { body: Body },
  ): ReasoningEffort | void | Promise<ReasoningEffort | void> {
    return this.hooks?.reasoning?.(req, extra);
  }

  /**
   * Skills for this turn's run only (#950), beside the agent's own: the
   * designer's pack of the page being edited, when one agent serves every
   * page. Lowered like the agent's skills, so the model sees each one's name
   * and description and loads the body when it needs it, instead of the whole
   * pack riding in `instructions()` on every turn.
   *
   *   protected async skills(req, { body }) {
   *     const page = await Page.find(body.pageId); // authorized in authorizeRequest()
   *     return page.skillPacks.map((pack) =>
   *       Skill.create({ name: pack.slug, description: pack.summary, instructions: () => pack.body() }),
   *     );
   *   }
   *
   * Called once per turn, after `authorizeRequest()`, beside `instructions()`.
   * Answer nothing for none. A name already used by one of the agent's tools
   * or skills fails the turn. `body` is client-controlled, as there.
   */
  protected skills(
    req: HttpRequest<any, any>,
    extra: { body: Body },
  ): readonly SkillDefinition[] | void | Promise<readonly SkillDefinition[] | void> {
    return this.hooks?.skills?.(req, extra);
  }

  /**
   * THE TURN'S TOOLS (#1123): tools added to the agent's for this run, and
   * which of them the model is offered, decided per turn from the request and
   * the run's context.
   *
   * ```ts
   * protected async runTools(req, { context }) {
   *   const tenant = context.tenant;
   *   return {
   *     // The tenant's own tools, built from its configuration.
   *     tools: tenant.integrations.map((integration) => integrationTool(integration)),
   *     // A feature that is off is not offered at all.
   *     activeTools: tenant.billingEnabled ? undefined : everythingBut("billing"),
   *   };
   * }
   * ```
   *
   * Called once per turn, after `context()` (whose answer it is handed) and
   * before anything is asked of the model, on turns from `useChat`,
   * `startTurn` and voice alike. Answer nothing for the agent's own tools,
   * all offered: the default. A name that clashes with the agent's, or an
   * `activeTools` entry naming no tool, fails the turn. A turn that answers a
   * pending call of a run tool has to return that tool again. `body` is
   * client-controlled, as in `instructions()`.
   */
  protected runTools(
    req: HttpRequest<any, any>,
    extra: { body: Body; context: ContextOf<A> },
  ): AgentRunTools | void | Promise<AgentRunTools | void> {
    return this.hooks?.runTools?.(req, extra);
  }

  /**
   * TEXT AFTER THE CONVERSATION (#1345): what the model should know on this
   * turn that is not part of it (the screen the person is on, the time, a
   * small note on the app's state), sent after the last message on every
   * model call of the run.
   *
   * ```ts
   * protected trailingContext(req, { body }) {
   *   return `The person is looking at the page "${body.pageTitle}".`;
   * }
   * ```
   *
   * Unlike `instructions()`, it is not part of the prompt the provider
   * caches, so it can change on every turn without a cache miss; and unlike a
   * message, it is never stored, so the thread does not fill up with notes.
   * Called once per turn, after `context()`, on turns from `useChat`,
   * `startTurn` and voice alike. Answer nothing to send none (the default).
   * `prepareStep` can change it for one call
   * (`PrepareStepResult.trailingContext`). `body` is client-controlled, as
   * in `instructions()`: treat it as what the client says, not as fact.
   */
  protected trailingContext(
    req: HttpRequest<any, any>,
    extra: { body: Body; context: ContextOf<A> },
  ): string | void | Promise<string | void> {
    return this.hooks?.trailingContext?.(req, extra);
  }

  /**
   * THE TURN'S USAGE LIMITS (#1124): budgets on what its run may spend, its
   * own and shared ones under keys this decides (the user, the tenant, the
   * month), and `onUsage` to hear what was spent.
   *
   * ```ts
   * protected usageLimits(req, { context }) {
   *   const month = new Date().toISOString().slice(0, 7);
   *   return {
   *     run: { tokens: 200_000, toolCalls: 50 },
   *     scopes: [{ key: `tenant:${context.tenantId}:${month}`, limit: { tokens: 5_000_000 } }],
   *     store: this.usageStore, // shared across instances
   *     onUsage: (report) => Billing.record(context.tenantId, report.delta.tokens),
   *   };
   * }
   * ```
   *
   * Called once per turn, after `context()` (whose answer it is handed), on
   * turns from `useChat`, `startTurn` and voice alike. A run over a limit
   * ends with the error code `"usage_limit"` (`onError` and `result().error`
   * carry `usageLimit`, which says which limit); a scope already spent ends
   * the turn before the model is called. Answer nothing for no limits: the
   * default. See `AgentUsageLimits`.
   */
  protected usageLimits(
    req: HttpRequest<any, any>,
    extra: { body: Body; context: ContextOf<A> },
  ): AgentUsageLimits | void | Promise<AgentUsageLimits | void> {
    return this.hooks?.usageLimits?.(req, extra);
  }

  /**
   * What every tool of this turn's run gets as `ctx.context` — the user, the
   * tenant, functions the tools call back into. See `AgentContext`.
   *
   * TYPED BY THE AGENT (#1019): it returns `ContextOf<A>`, the context the
   * agent declares (`withContext`), or what its tools need. A field or a
   * function the agent needs and this leaves out is a compile error on the
   * override. This is where the controller's injected services become the
   * functions the tools call:
   *
   * ```ts
   * constructor(private pages = PageEditor.inject()) { super(); }
   *
   * context(req, { body }) {
   *   return {
   *     pageId: body.pageId,
   *     edit: (instruction: string) => this.pages.edit(body.pageId, instruction),
   *   };
   * }
   * ```
   *
   * The same method builds the context of a chat turn, a `startTurn`, and a
   * voice call's delegated turns, so all of them are typed by it.
   *
   * The run is not given the request, so this is where the request's facts
   * become the run's: read the user the middleware authenticated here, and a
   * tool reads it from `ctx.context` instead of reaching for `req`. Runs after
   * `authorizeRequest()`, once per turn, and before anything is asked of the
   * model.
   *
   * The default is `{}`. An agent whose context has a required field needs
   * this overridden (or a `context` hook): TypeScript cannot make an inherited
   * method abstract for some agents only, so not overriding it at all is a
   * tool that finds the field missing, not a compile error. What an override
   * returns is checked.
   *
   * Values from `body` are the client's claim, exactly as in `instructions()`;
   * putting one here does not make it any more trustworthy, only easier to
   * mistake for something the server decided.
   */
  context(
    req: HttpRequest<any, any>,
    extra: { body: Body },
  ): ContextOf<A> | Promise<ContextOf<A>> {
    const hook = this.hooks?.context;
    if (hook) return hook(req, extra);
    return {} as ContextOf<A>;
  }

  /**
   * THE MEMORY SCOPES THIS TURN MAY USE (#936): the labels the agent declares
   * in `memory.scopes`, each resolved to the app's scope key for this caller.
   *
   * ```ts
   * protected async memoryScopes(req, { body }) {
   *   const user = req.ctx().user;
   *   const project = await Project.forPage(body.pageId); // authorized in authorizeRequest()
   *   return {
   *     project: project.memoryOff ? null : `project:${project.publicId}`,
   *     user: user && !user.memoryOff ? `user:${user.publicId}` : null,
   *   };
   * }
   * ```
   *
   * The model only ever names a label; the key is decided here, on the
   * server, from the request — the same defence `attachmentScope()` gives
   * attachments. A label answered with `null`, or left out, is OFF for the
   * turn: it is not in the `<memory>` block and the tools cannot name it, so
   * a per-account or per-project "memory off" switch is a `null` here. A
   * declared `thread` label is the turn's thread (`thread:<threadId>`) unless
   * this answers it.
   *
   * Runs after `authorizeRequest()` and `context()`, once per turn, on turns
   * from `useChat`, `startTurn` and voice alike. The default is `{}`: memory
   * stays off until a controller resolves something. Not called for an agent
   * without `memory`. Values read from `body` are the client's claim, as in
   * `context()`: check them (in `authorizeRequest()` or here) before turning
   * one into a key.
   */
  protected memoryScopes(
    req: HttpRequest<any, any>,
    extra: { body: Body },
  ): AgentMemoryScopes | Promise<AgentMemoryScopes> {
    const hook = this.hooks?.memoryScopes;
    if (hook) return hook(req, extra);
    return {};
  }

  /**
   * The `<memory>` block's budget, in tokens, for this controller's turns.
   * `undefined` (the default) uses the agent's `memory.maxTokens` (1,500
   * unless it says otherwise); `0` leaves the block out.
   */
  protected memoryMaxTokens: number | undefined = undefined;

  /**
   * Refuse a turn that arrives without a `threadId`, with a 400
   * `thread_required`, before anything runs.
   *
   * A stateless turn is otherwise open to any caller the route's middleware
   * lets through: the client carries the history, so the model runs, and is
   * billed, as a general-purpose chat. An app whose tools resolve their subject
   * from the thread can make them refuse such a turn, but the model has still
   * been paid for by then.
   *
   * It governs `stream` only. `upload` can still reach the provider without a
   * thread (a `provider` destination); refuse that in `authorizeRequest`.
   */
  protected requireThread = false;

  /**
   * The largest JSON body `stream` reads, in bytes (#444). Default 4 MB.
   *
   * A turn is a few kilobytes; even a long stateless chat carrying its whole
   * history is well under a megabyte, since files travel by id and not inline.
   * Without a cap the route read whatever arrived (the production server
   * accepts up to 10 GB), parsed it, and sent it to the provider at the app's
   * expense. A body over it is refused with a 413 `{ error: { kind, message,
   * status, code: "body_too_large" } }` before it is parsed, and before
   * `authorizeRequest`. Checked against `Content-Length` when there is one and
   * against the bytes read otherwise, so a chunked body cannot get past it.
   * `attach` and `stop` carry only ids and are held to 64 KB. `Infinity` turns
   * it off.
   */
  protected maxBodyBytes = DEFAULT_MAX_BODY_BYTES;

  /**
   * The most messages a stateless turn's client-carried history may hold
   * (#444). Default 1000. A longer one is a 413 `history_too_long` before
   * anything runs. Only `body.messages` counts: a threaded turn reads its
   * history from the store, which the client does not write. Every message is
   * sent to the model on every step, so this bounds what one turn can be billed
   * for as much as `maxBodyBytes` does. `Infinity` turns it off.
   */
  protected maxHistoryMessages = DEFAULT_MAX_HISTORY_MESSAGES;

  /**
   * Bounds what each model call of this controller's turns is sent (#473):
   * the latest turns of the thread that fit, cut at a turn start, the cut
   * moving `step` turns at a time so the prompt cache keeps hitting. See
   * `ContextWindowOptions`. `undefined` (the default) uses the agent's own
   * `contextWindow`, if it has one; `false` sends the whole history.
   *
   * The store is untouched: `loadThread` still answers the whole thread, every
   * message is still appended, and `readThread` shows all of it. Unlike
   * `maxHistoryMessages`, which refuses a stateless turn, this applies to
   * threaded and stateless turns alike and refuses nothing.
   *
   *   protected contextWindow = { maxTurns: 40, maxTokens: 100_000 };
   */
  protected contextWindow: ContextWindowOptions | false | undefined = undefined;

  /**
   * Called before every model call of a turn's run, after the agent's own
   * `prepareStep`, with the request it hands over (`step.messages`,
   * `step.instructions`) and the turn's hook context. Answer `{ messages }`,
   * `{ instructions }`, `{ reasoning }` or `{ maxOutputTokens }` to send
   * something else for that call alone; nothing answered is stored. Not called for a sub-agent's model calls.
   *
   *   protected prepareStep(step: PrepareStepContext) {
   *     return { messages: windowMessages(step.history, { maxTurns: 20 }).messages };
   *   }
   */
  protected prepareStep(
    step: PrepareStepContext<ContextOf<A>>,
    ctx: AgentHookContext,
  ): PrepareStepResult | void | Promise<PrepareStepResult | void> {
    return this.hooks?.prepareStep?.(step, ctx);
  }

  /**
   * How many runs one caller may have going at once in this process (#444).
   * Default 5. A run outlives the request that started it (so `attach` can
   * find it), which means a client can post a turn and disconnect and the run
   * still bills up to `maxSteps` model calls; without a cap, a thousand posts
   * were a thousand runs.
   *
   * Counted per `runLimitKey` (by default `runOwner`, the authenticated user),
   * and per conversation rather than per request: every turn on one thread is
   * one slot, because a new turn there supersedes, joins or waits for the run
   * going rather than adding to it. So a user resending mid-answer is never
   * refused; a user with five chats answering at once and starting a sixth
   * is, with a 429 `{ error: { kind: "rate_limit", message, status, code:
   * "too_many_runs" } }`, after `authorizeRequest` and before the model is
   * asked anything. The exception is a parallel run (`ifBusy: "parallel"`),
   * which adds a run to the thread and takes a slot of its own; how many one
   * thread may have going is `maxThreadRuns`. A slot is freed when the run
   * ends (stopped, timed out, or finished). `Infinity` turns it off.
   */
  protected maxConcurrentRuns = DEFAULT_MAX_CONCURRENT_RUNS;

  /**
   * How many runs one thread may have going at once, with parallel turns
   * (`ifBusy: "parallel"`). Asked per turn, so it can differ per thread (a
   * plan, a kind of conversation): default `DEFAULT_MAX_THREAD_RUNS` (3). A
   * parallel turn on a thread that already has this many going is refused
   * with a 429 `too_many_runs` before anything runs; `busyPolicy` sees
   * `running.length` and can join instead. Answer `{ max, overflow: "queue" }`
   * to hold such a turn until one of the runs ends instead (#1339), as a
   * queued turn waits: it then starts as one more parallel run. Only parallel
   * turns are counted here: the other policies never add a run to the thread.
   */
  protected maxThreadRuns(
    req: HttpRequest<any, any>,
    params: { threadId: string; owner: string | null; body: Body },
  ): ThreadRunLimit | Promise<ThreadRunLimit> {
    const hook = this.hooks?.maxThreadRuns;
    if (hook) return hook(req, params);
    return DEFAULT_MAX_THREAD_RUNS;
  }

  /**
   * What a turn does on a thread that already has a run going (see
   * `AgentTurnBusyPolicy`): asked under the thread's lock, after
   * `authorizeRequest`, for every turn that finds the thread busy, a client's
   * and `startTurn`'s alike. Not asked on a free thread, nor for a regenerate,
   * which always supersedes.
   *
   * `requested` is what the turn asked for (the client's `ifBusy`, or
   * `startTurn`'s), and the default answers it, `"supersede"` when it asked
   * nothing. `running` lists the runs going, oldest first, with what started
   * each and what joined it, so an app can decide by what the new message is
   * about:
   *
   *   protected async busyPolicy(req: HttpRequest, { running, turn }: BusyPolicyParams) {
   *     const current = running.at(-1)!;
   *     return (await sameTopic(current.turn.text, turn?.text)) ? "join" : "parallel";
   *   }
   *
   * A client sends `ifBusy` only when asked (`useChat`'s `ifBusy` option), and
   * a client that asks for anything but `"supersede"` leaves the running
   * reply alone itself, so whatever this answers is what it shows.
   */
  protected busyPolicy(
    req: HttpRequest<any, any>,
    params: BusyPolicyParams<Body>,
  ): AgentTurnBusyPolicy | Promise<AgentTurnBusyPolicy> {
    const hook = this.hooks?.busyPolicy;
    if (hook) return hook(req, params);
    return params.requested ?? "supersede";
  }

  /**
   * Who `maxConcurrentRuns` counts a turn against (#444). The default is
   * `runOwner`'s answer, the authenticated user; `null` is not counted.
   *
   * An anonymous turn is therefore not limited by default, because there is
   * nothing sound to count it under: a client address is the proxy's unless
   * `GEMI_TRUST_PROXY` is set, which would put every visitor in one bucket, and
   * the session cookie is the visitor's to drop. An app that serves anonymous
   * chats returns its own key here (`ip:${clientAddress(req)}` behind a trusted
   * proxy, say), sets `requireThread`, or puts `RateLimitMiddleware` on the
   * route.
   */
  protected runLimitKey(
    req: HttpRequest<any, any>,
    params: { owner: string | null; threadId?: string },
  ): string | null | Promise<string | null> {
    const hook = this.hooks?.runLimitKey;
    if (hook) return hook(req, params);
    return params.owner;
  }

  /**
   * Decides whether this caller may use this route, on every one of the four:
   * `stream`, `attach`, `stop` and `upload` (#542). Throw a request breaker
   * (`InsufficientPermissionsError`, say) to refuse; return to let it through.
   *
   * It runs before the route does any work of its own: on `stream`, ahead of
   * the thread's lock and load, `instructions()` and the provider, so a refused
   * turn is not charged for, waits behind no run and does not learn whether its
   * thread exists; on `attach`, before a live run's frames are read.
   *
   * `threadId` is the one the client sent, taken on trust and not yet checked
   * against the store — which is what makes this the place to check that the
   * caller owns it. A thread-scoped app that checks it here on every route
   * keeps a thread's live answer, its stop button and its attachments to its
   * owner. It is `undefined` when the request names no thread: a stateless
   * turn, an upload without one, a stop by `runId` or `clientRunId`.
   *
   * `body` is the client's `body` option — the same object `instructions()`,
   * `context()` and `attachmentScope()` get — on the two routes that carry it,
   * `stream` and `upload` (#603). A chat with no thread and no user names its
   * subject there (a page id, say), and this is where to check that the caller
   * may touch it. `attach` and `stop` carry no body, so it is absent on them;
   * narrow on `route` to read it. Like `threadId` it is the client's claim,
   * unchecked.
   *
   * THE DEFAULT CHECKS `resource`, when there is one, and lets everything
   * through otherwise. An override that also wants it calls
   * `super.authorizeRequest(req, params)`.
   */
  protected authorizeRequest(
    req: HttpRequest<any, any>,
    params: AuthorizeRequestParams<Body>,
  ): void | Promise<void> {
    const hook = this.hooks?.authorizeRequest;
    if (hook) return hook(req, params);
    return this.resource?.authorize(req, params);
  }

  /**
   * THE RESOURCE THIS CHAT IS ABOUT, checked on every route by the default
   * `authorizeRequest` (#726): a resource policy's `forAgent`, which names the
   * resource's id in the `body` and the resource a thread belongs to.
   *
   * ```ts
   * resource = PagePolicy.forAgent({
   *   body: (body: PageBody) => body.pageId,
   *   thread: (threadId) => ChatThread.pageIdOf(threadId),
   * });
   * ```
   *
   * `stream` and `upload` are refused unless the caller may use the resource
   * the body names, and, when they name a thread, unless it is that
   * resource's. `attach` and `stop` are refused unless the caller may use the
   * thread's resource. A refusal is the policy's (a 404 by default), the same
   * for a resource or thread that does not exist. A live run still answers
   * only its `runOwner`.
   */
  protected resource?: AgentResource<Body>;

  /**
   * WHO OWNS A RUN THIS REQUEST STARTS, and who a request to `attach` or `stop`
   * one is (#442). An opaque key, compared with `===`; `null` is nobody.
   *
   * `stream` records it on the run, and from then on the run answers only that
   * key: `attach` to it, `stop` of it (by `runId`, `threadId` or `clientRunId`,
   * including a turn still waiting its place), and a turn on its thread that
   * would supersede it while it is still going are each refused with a 403
   * `{ error: { kind: "permission", message, status } }` for any other caller.
   * That holds whatever `authorizeRequest` says, which is the point: every
   * handle on a run is one a third party can come to hold (a shared link, a
   * log line, a guessable `clientRunId`), and none of them says whose it is.
   *
   * THE DEFAULT IS THE AUTHENTICATED USER, `user:<id>`, and `null` without one.
   * A `null` owner records an unowned run, which answers whoever holds a
   * handle — exactly what every run did before this existed. So:
   *
   * - an anonymous turn starts an unowned run; its `threadId` stays the
   *   capability. `sessionId()` is not used as a fallback: it is a cookie the
   *   visitor writes, it can be minted between the turn and the reattach (a
   *   view visited in between), and a mismatch would lock a visitor out of
   *   their own run. An app with its own anonymous identity returns it here.
   * - a run started by an authenticated user cannot be read or stopped by an
   *   anonymous request, nor by another user.
   * - a run the server starts itself (registered on `liveRuns` with no
   *   `owner`) is unowned.
   *
   * Override it for anything wider than a user — a thread shared by a team
   * returns `team:<id>` (from the user, never from the body) — or `null` to
   * turn the check off. Whatever it reads must be present on all of `stream`,
   * `attach` and `stop`, the same rule `attachmentScope` states: guard the three
   * routes with the same middleware.
   *
   * It is also the `subject` every pending call of the run is signed for
   * (#447): an approval or answer is accepted only on a turn whose `runOwner`
   * is the one the question was asked of. So it must answer the same on the
   * turn that asks and the turn that answers.
   */
  protected runOwner(req: HttpRequest<any, any>): string | null | Promise<string | null> {
    const hook = this.hooks?.runOwner;
    if (hook) return hook(req);
    const user = req.ctx?.()?.user;
    const userId = user?.id ?? user?.publicId;
    if (userId !== undefined && userId !== null && String(userId) !== "") {
      return `user:${String(userId)}`;
    }
    return null;
  }

  /**
   * STARTS A TURN FROM SERVER CODE (#839): a queue job, a command, an MCP
   * tool, a webhook. No browser and no route: the turn goes through this
   * controller's `stream` as a `useChat` turn would, on a request built here,
   * so the agent, the store, `authorizeRequest` and `resource`, `runOwner`,
   * `maxConcurrentRuns`, the thread's lock, `instructions()`, `context()`,
   * the hooks and the tools' `ctx` (`threadId`, `ctx.jobs`, `ctx.generate`)
   * are the same as for a turn from the chat.
   *
   * ```ts
   * const turn = await ChatController.startTurn({
   *   threadId,
   *   text: "Make the hero darker",
   *   user,                 // req.ctx().user for the turn
   *   body: { siteId },     // what useChat's `body` option would send
   * });
   * const { text, finishReason, pending } = await turn.result();
   * ```
   *
   * The route's middleware does not run: the caller is server code and names
   * the user itself (`null` or absent is an anonymous turn). A turn the route
   * would refuse throws an `AgentTurnError` with the status and code it would
   * have answered; a request breaker thrown by `authorizeRequest` is thrown
   * as it is.
   *
   * The run lives in the process that called this, like every run. From a
   * queue job, await `result()` so the worker does not move on without it.
   *
   * On a thread that already has a run going, the turn supersedes it, as a
   * resend from the chat does. Server code reacting to an event usually
   * should not cut off the answer a person is reading: pass
   * `ifBusy: "queue"` to start after it instead, `"join"` to hand the running
   * turn the message (or event) to read at its next step, `"parallel"` to
   * run beside it, or `"skip"` to start nothing (answered
   * `{ skipped: true }`). See `AgentTurnBusyPolicy`; the controller's
   * `busyPolicy` decides, and answers `ifBusy` by default. A queued turn's
   * `startTurn` settles once the turn has started; a joined one's at once,
   * with `joined: true` and the running run as `run`.
   */
  static startTurn<C extends AgentController<any, any>>(
    this: new () => C,
    params: AgentTurnParams<ControllerBody<C>> & { ifBusy: "skip" },
  ): Promise<AgentTurn | AgentTurnSkipped>;
  static startTurn<C extends AgentController<any, any>>(
    this: new () => C,
    params: AgentTurnParams<ControllerBody<C>> & {
      ifBusy?: "supersede" | "queue" | "join" | "parallel";
    },
  ): Promise<AgentTurn>;
  static startTurn<C extends AgentController<any, any>>(
    this: new () => C,
    params: AgentTurnParams<ControllerBody<C>>,
  ): Promise<AgentTurn | AgentTurnSkipped>;
  static async startTurn<C extends AgentController<any, any>>(
    this: new () => C,
    params: AgentTurnParams<ControllerBody<C>>,
  ): Promise<AgentTurn | AgentTurnSkipped> {
    const { threadId } = params;
    if (typeof threadId !== "string" || threadId === "") {
      throw new TypeError(
        "AgentController.startTurn needs a `threadId`: a server turn is stored on a thread. Create one with the store's `createThread`.",
      );
    }
    const ifBusy = params.ifBusy;
    if (ifBusy !== undefined && !BUSY_POLICIES.includes(ifBusy)) {
      throw new TypeError(
        `AgentController.startTurn's \`ifBusy\` is "supersede", "queue", "join", "parallel" or "skip"; got ${JSON.stringify(params.ifBusy)}.`,
      );
    }
    const event = params.event === undefined ? undefined : checkTurnEvent(params);
    const turn: ClientTurn = {
      ...params.turn,
      ...(params.text !== undefined ? { text: params.text } : {}),
    };
    // The app's fields first, so none of them can take the place of the
    // envelope's.
    const payload = { ...(params.body as object | undefined), threadId, turn };
    const req = new HttpRequest<any, any>(
      new Request(SERVER_TURN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      {},
      "api",
      new URL(SERVER_TURN_URL).pathname,
    );
    const controller = new this();
    // Marks the request as `startTurn`'s, so only its run is kept here.
    serverTurns.set(req, null);
    if (params.scope !== undefined) serverTurnScopes.set(req, params.scope);
    if (ifBusy !== undefined) busyPolicies.set(req, ifBusy);
    if (event) serverEvents.set(req, event);
    // Its tools' calls to the app's routes run as its user (#1075): the
    // request carries no credentials of theirs to copy.
    if (params.user) actFor(req, params.user as User);
    // A request scope of its own, carrying the caller's user, whether or not
    // this is called from inside another request: the run is not that
    // request's, and must not end with it or read its user.
    const response = await RequestContext.run(req, () => controller.stream(req), {
      user: params.user ?? null,
    });

    const joined = serverJoins.get(req);
    const started = serverTurns.get(req);
    if (!started && !joined) {
      const error = await AgentTurnError.from(response);
      if (ifBusy === "skip" && error.code === THREAD_BUSY) {
        return { skipped: true, threadId };
      }
      throw error;
    }
    serverTurns.delete(req);
    serverJoins.delete(req);
    // Nobody reads the stream; the run goes on without it (see `toResponse`).
    response.body?.cancel().catch(noop);

    if (joined) return joinedServerTurn(threadId, joined);

    const { run, hooks } = started!;
    return serverTurnHandle(threadId, run, hooks);
  }

  /**
   * `POST /<path>` — one route for every client turn. A first message, an
   * approval, an answer to a question and a client tool's result are all just
   * the next turn, so none of them gets an endpoint of its own.
   */
  async stream(req: HttpRequest<any, any> = new HttpRequest()): Promise<Response> {
    const parsed = await readJsonBody(req, this.maxBodyBytes);
    if (parsed.error) {
      // Before anything is registered or charged for. A run started off a body
      // we could not read would answer nothing, at the user's expense.
      return invalidRequest(parsed);
    }
    const body = parsed.body;
    const threadId = typeof body.threadId === "string" ? body.threadId : undefined;
    const parsedTurn = toClientTurn(body);
    if (parsedTurn.error) {
      return invalidRequest({ body: {}, error: parsedTurn.error });
    }
    // Reassigned by a regenerate: the turn run again is the one the store holds.
    let turn = parsedTurn.turn;
    // Replace the thread's last answer rather than answer after it (#451). Only
    // meaningful on a thread: a stateless client trims its own history.
    const regenerate = threadId !== undefined && body.regenerate === true;
    const clientRunId = typeof body.clientRunId === "string" ? body.clientRunId : undefined;
    // What the turn asks to do on a busy thread: `startTurn`'s, or the
    // client's `ifBusy`. `busyPolicy` has the last word. See `withThread`.
    let requested: AgentTurnBusyPolicy | undefined = busyPolicies.get(req);
    if (!serverTurns.has(req) && body.ifBusy !== undefined) {
      if (!CLIENT_BUSY_POLICIES.includes(body.ifBusy)) {
        return invalidRequest({
          body: {},
          error: `\`ifBusy\` is "supersede", "queue", "join" or "parallel"; got ${JSON.stringify(body.ifBusy)}.`,
        });
      }
      requested = body.ifBusy as AgentClientBusyPolicy;
    }
    // The app's fields, separated once and handed to every method that reads
    // them — `authorizeRequest`, `instructions`, `context`, `attachmentScope` —
    // so none of them can disagree about what the client sent. They cannot read
    // it themselves: `readJsonBody` has consumed the request's body by now.
    const extraBody = appBody<Body>(body);

    // Before `pendingTurns`, so a refused turn leaves nothing for `/stop` to
    // find. It does not yield, unlike `authorizeRequest` below.
    if (this.requireThread && !threadId) {
      return jsonResponse(400, {
        code: "thread_required",
        message: "This agent takes a turn only on a thread: send a threadId.",
      });
    }

    // Before the first read of the store: every one below is inside the scope.
    await this.scopeStore(req, extraBody);

    if (regenerate && !this.store.removeMessages) {
      return jsonResponse(501, {
        code: "regenerate_unsupported",
        message:
          "This agent's store cannot remove messages, so a thread's answer cannot be regenerated. Implement `removeMessages` on the AgentStore.",
      });
    }

    // The client's history is the only part of a stateless turn whose size the
    // client chooses and the model is billed for on every step (#444). A
    // threaded turn's `messages` are ignored, so they are not counted.
    if (
      !threadId &&
      Array.isArray(body.messages) &&
      body.messages.length > this.maxHistoryMessages
    ) {
      return limitResponse(
        413,
        "history_too_long",
        `The conversation has ${body.messages.length} messages; this agent takes at most ${this.maxHistoryMessages}.`,
      );
    }

    // Who this run will belong to. Read before `pending` exists, so a stop that
    // finds the pending turn can already be checked against it. See `runOwner`.
    const owner = await this.runOwner(req);

    // From here until `register`, the only thing `/stop` can find this turn by.
    // See `pendingTurns`.
    const pending = clientRunId ? { cancelled: false, owner } : null;
    if (pending) {
      pendingTurns.set(clientRunId, pending);
    }

    // The whole of the stateless/threaded difference, in one expression: with a
    // thread the server owns the history, without one the client carries it.
    // Nothing else below branches on it, which is why stateless keeps working
    // even for an app that never configures a store.
    //
    // The `threadId` is the client's, and nothing here checks that this caller
    // owns it — `AgentStore` cannot, since it holds no user. A `threadId` is
    // therefore a capability and has to be unguessable (`createThread` mints a
    // uuid) and, for anything that matters, checked: override `authorizeRequest()`
    // or give it a `store` that scopes by `req.user`. The framework's job is to make
    // sure the route is behind the router's middleware in the first place,
    // which `ApiRouter.agent()` now does.
    //
    // Everything from the load on happens inside `start`, which on a thread
    // runs under the thread's lock once the previous run's transcript is in the
    // store — the load has to come after that, or it reads a history the old
    // answer is missing from. `instructions()` follows the load in there rather
    // than running ahead of the lock, so that a dead thread is still a 404
    // before the app's own work is spent on it; the cost is that a turn queued
    // behind this one waits for `instructions()` as well.
    // The run `start` registered, if it got that far: its end is what frees
    // this turn's `maxConcurrentRuns` slot.
    let started: AgentRun | null = null;
    // What a regenerate took out of the thread, kept until the run replacing
    // it has started.
    let removed: AgentMessage[] = [];
    const start = async (mode: StartMode = SOLO): Promise<Response> => {
      try {
        return await startRun(mode);
      } finally {
        // A regenerate that never started its run — stopped while it waited,
        // or a throw from the app's hooks — puts back what it took out, since
        // no new answer is coming to replace it. Still under the thread's lock,
        // and appended at the end: where it was when it was the tail, and
        // otherwise after the turns stored since, which `splitTurns` still
        // groups by `turn`.
        if (threadId && removed.length > 0 && (started as AgentRun | null) === null) {
          await this.store
            .appendMessages(threadId, removed)
            .catch((err) => this.reportHookFailure(err));
        }
        // A parallel turn's own slot, when it did not get as far as a run.
        if (mode.release && (started as AgentRun | null) === null) mode.release();
      }
    };
    const startRun = async (mode: StartMode): Promise<Response> => {
      let messages: AgentMessage[];
      // The `<jobs>` block for this turn's system prompt (#461), on a thread
      // that has background jobs.
      let jobsBlock: string | null = null;
      if (threadId) {
        const history = await this.store.loadThread(threadId);
        if (!history) {
          // Before `instructions()` and before the run: nothing has been
          // charged for, and the client has to learn that its thread is gone —
          // expired, mistyped, or on an instance that no longer exists — rather
          // than see it answered as an empty conversation and have this turn
          // persisted under the dead id.
          //
          // That ordering is deliberate. An ownership check belongs in
          // `authorizeRequest()`, which has already run; one left in
          // `instructions()` has not, so a caller holding a uuid learns whether
          // it is live here without the app's say. The id is unguessable, so
          // the load stays above `instructions()`, whose own work (a database
          // read, typically) would otherwise be spent on a thread that is gone.
          // Move it below and that work is spent on every dead id instead.
          return jsonResponse(404, {
            code: "thread_not_found",
            message: `Thread ${threadId} does not exist here, or has expired.`,
          });
        }
        // A message a dead run left unfinished is closed here, and written
        // back, before the run is handed the history: the model then reads it
        // as interrupted, and its open calls have results. Under the thread's
        // lock and after the previous run's transcript is stored, so the only
        // unfinished message left is one no run in this process owns.
        const thread = await this.settleThread(threadId, history, { write: true });
        // Without what another run on the thread is still writing (a parallel
        // run, `ifBusy: "parallel"`): an unfinished message is no history to
        // answer from, and a tool call in it with no result yet is one the
        // provider refuses. This run reads the thread as it was when it
        // started, plus its own.
        messages = thread.messages.filter(
          (message) =>
            !(
              message.role === "assistant" &&
              message.finishReason === undefined &&
              message.runId &&
              this.liveRuns.isRunning(message.runId)
            ),
        );
        jobsBlock = this.jobsBlock(thread.jobs);
        if (regenerate) {
          const cut = regenerationCut(messages);
          if (!cut) {
            return jsonResponse(409, {
              code: "nothing_to_regenerate",
              message: `Thread ${threadId} has no user turn to answer again.`,
            });
          }
          // The last turn a person started leaves the store, with its answer,
          // and the turn is run again from what the store held — not from the client's
          // copy, which may be stale or carry local ids. The user message comes
          // back under a new id when the run reports it. Under the thread's
          // lock and after the previous run's transcript is stored, so nothing
          // writes the removed answer back. Each removed message takes its
          // `usage` with it: the thread never holds both answers' costs.
          // Other turns' messages stay, also those stored after it (#1405).
          removed = cut.removed;
          const gone = new Set(removed.map((message) => message.id));
          await this.store.removeMessages!(threadId, [...gone]);
          messages = messages.filter((message) => !gone.has(message.id));
          // The stored turn, under the client's `localId` for it: the message
          // is minted again, and the client has to be told the new id (#466).
          turn = turn?.localId ? { ...cut.turn, localId: turn.localId } : cut.turn;
        }
      } else {
        messages = Array.isArray(body.messages) ? (body.messages as AgentMessage[]) : [];
        warnInMemoryNonces(this.nonces);
      }

      const instructions =
        [(await this.instructions(req, { body: extraBody })) || undefined, jobsBlock ?? undefined]
          .filter(Boolean)
          .join("\n\n") || undefined;
      const context = await this.context(req, { body: extraBody });
      const reasoning = (await this.reasoning(req, { body: extraBody })) || undefined;
      const skills = (await this.skills(req, { body: extraBody })) || undefined;
      const runTools = (await this.runTools(req, { body: extraBody, context })) || undefined;
      const usageLimits = (await this.usageLimits(req, { body: extraBody, context })) || undefined;
      const trailingContext = (await this.trailingContext(req, { body: extraBody, context })) || undefined;
      // Above the cancel check, not below it, and that placement is the whole
      // reason this is a separate statement rather than an argument on the call
      // below: the comment on that check says nothing yields between it and
      // `register`, and an `await` for the app's `attachmentScope()` — a
      // database read, in any app that has one — is exactly the yield a stop
      // would land in and be missed.
      const scopedAttachments = await this.attachmentsFor(req, threadId, { body: extraBody });
      // How long what this turn's tools store lives (#1307). Validated here,
      // before the run, so a bad answer fails the turn rather than a tool.
      const retention = await this.attachmentRetention(req, {
        route: "stream",
        threadId,
        body: extraBody,
      });
      attachmentLifetime(retention, this.turnAttachmentMaxAgeMs);
      const made: Attachment[] = [];
      const attachments =
        scopedAttachments && retention
          ? scopedAttachments.withLifetime({
              next: () => attachmentLifetime(retention, this.turnAttachmentMaxAgeMs)!,
              onPut: (attachment) => made.push(attachment),
            })
          : scopedAttachments;
      // For the same reason as `attachments`: an `await` on the app's code,
      // which has to come before the cancel check below.
      const memoryScopes = (this.agent as AnyAgent).memory
        ? await this.memoryScopes(req, { body: extraBody })
        : undefined;

      if (pending?.cancelled) {
        // Stopped while it waited. Nothing has been asked of the model and
        // nothing registered, so there is no run to end and nothing charged
        // for. Checked after the last `await` above, so that a stop landing
        // during it is not missed: from here to `register` nothing yields.
        return stoppedBeforeStart();
      }

      // Only a threaded turn has anywhere to be written as it runs. See
      // `TurnJournal`.
      const journal = threadId
        ? new TurnJournal(this.store, threadId, messages, (err) => this.reportHookFailure(err))
        : null;

      // Chosen here rather than by the run, so the hook context exists before
      // the run does: `redactError` below is handed it, and the run may call
      // it for its first frame.
      const runId = `run_${crypto.randomUUID()}`;
      let denials: readonly ToolDenial[] = [];
      let ofRun: AgentRun | undefined;
      const ctx: AgentHookContext = {
        req,
        runId,
        threadId,
        get denials() {
          return denials;
        },
        get turn() {
          return ofRun?.turn;
        },
      };

      // The app's `onMessage` for the turn's user message, called while the
      // run goes rather than after it (#806). See `EarlyTurn`.
      const early: EarlyTurn = { id: null, notified: Promise.resolve() };

      const run = this.agent.stream({
        runId,
        messages,
        turn,
        threadId,
        // Beside other runs, a new message leaves their questions open
        // (#1355): a run started parallel, or a turn that asked to be one
        // and found the thread free (the other turns parked on questions).
        // A server turn (`startTurn`: a scheduled report, an event, a job's
        // result) always does, queued or not (#1371): the person said
        // nothing, so nobody moved on from a question. Nor does a regenerate
        // (#1405): it runs an earlier message again, which moves on from
        // nothing another turn asked.
        ...(mode.parallel || requested === "parallel" || serverTurns.has(req) || regenerate
          ? { keepOtherTurnsOpen: true }
          : {}),
        // The run reports each message as it finishes it, the user's turn
        // first and before the model is asked anything. Only the store hears
        // about most of them here: the app's `onMessage` runs after the run,
        // in `notifyRun`, except for the turn's own message (below).
        ...(journal ? { onMessage: (message: AgentMessage) => journal.finish(message) } : {}),
        // The turn's user message, once the journal has written it: the app's
        // `onMessage` for it is called now, so whatever the app keeps beside
        // a stored message (where it was sent from, say) is there for a read
        // of the thread while the run is still going (#806). Off the run's
        // path, as the journal is: neither the store nor the hook holds up
        // the model. `notifyRun` waits for it and does not call it again.
        onTurn: (message: AgentMessage) => {
          if (early.id !== null) return;
          early.id = message.id;
          const written = journal ? journal.settled() : Promise.resolve();
          early.notified = written.then(() => this.safely(() => this.onMessage(message, ctx)));
        },
        instructions,
        // A server turn's event (#1181), never the client's: see `serverEvents`.
        ...(serverEvents.has(req) ? { event: serverEvents.get(req)! } : {}),
        // A server turn's message is in no client's copy, so a chat watching
        // the thread is sent it.
        ...(serverTurns.has(req) ? { echoTurn: true } : {}),
        // Only when answered, so the agent's own applies otherwise.
        ...(reasoning ? { reasoning } : {}),
        ...(skills && skills.length > 0 ? { skills } : {}),
        // The turn's own tools and which tools are offered (#1123).
        ...(runTools?.tools && runTools.tools.length > 0 ? { tools: runTools.tools } : {}),
        ...(runTools?.activeTools ? { activeTools: runTools.activeTools } : {}),
        ...(trailingContext ? { trailingContext } : {}),
        // Budgets on what the run may spend (#1124).
        ...(usageLimits ? { usageLimits } : {}),
        // Built from this request once, here, and the only thing the run knows
        // about who asked. The run has no request of its own — see
        // `AgentContext` — so a tool that needs the user reads it from this.
        context,
        // Resolved once, above, and handed to every tool of the run as
        // `ctx.attachments`. It is derived from the request — the user the
        // middleware authenticated, or the thread — and never from anything the
        // model can write, which is the property that makes an attachment id
        // safe to give a model at all. `null` for a request with no subject:
        // tools still get an object, and it throws with a sentence naming
        // `attachmentScope()`.
        attachments,
        // The same object `instructions()` was handed, so the two cannot
        // disagree about what the client sent — and carried on the run
        // because a run outlives the request that started it. By the time a
        // tool executes, the body is long gone.
        // Cast because `Body` is constrained to `object` so an `interface` can be
        // used, and an interface has no index signature to satisfy
        // `Record<string, unknown>`. The value is a parsed JSON object either
        // way; the constraint is about what an app may declare, not about what
        // arrives.
        body: extraBody as Record<string, unknown>,
        // What the client, and for a tool's exception the model, is told about
        // a failure. See `redactError`.
        redactError: (error, info) => this.redactError(error, info, ctx),
        // Each model-call attempt that is asked again (#1192). See
        // `onProviderRetry`.
        onProviderRetry: (info) => this.onProviderRetry(info, ctx),
        // Where answers' nonces are spent. See `nonces`.
        nonces: this.nonces,
        // Where approved tools' executions are recorded. See `receipts`.
        receipts: this.receipts,
        // The principal its pending calls are bound to (#447): an answer is
        // only accepted from the same `runOwner` the question was asked of.
        subject: owner,
        // The memory scopes the server resolved for this caller (#936). The
        // model only ever sees their labels.
        ...(memoryScopes
          ? {
              memory: {
                scopes: memoryScopes,
                ...(this.memoryMaxTokens !== undefined ? { maxTokens: this.memoryMaxTokens } : {}),
              },
            }
          : {}),
        // Background jobs (#461) settle into the thread, so only a threaded
        // turn can start one. The job records who started it.
        ...(threadId ? { jobs: { owner } } : {}),
        // What each model call is sent (#473). Only the request: the store
        // still gets every message through `journal` above.
        ...(this.contextWindow !== undefined ? { contextWindow: this.contextWindow } : {}),
        // Where `contextWindow.compact` keeps this thread's summaries, when
        // the store holds them (#782).
        ...(threadId && isSummaryStore(this.store) ? { summaryStore: this.store } : {}),
        // Only when overridden, so a controller without one adds no call.
        ...(this.prepareStep !== AgentController.prototype.prepareStep || this.hooks?.prepareStep
          ? {
              prepareStep: (step: PrepareStepContext) =>
                this.prepareStep(step as PrepareStepContext<ContextOf<A>>, ctx),
            }
          : {}),
      }) as AgentRun;
      denials = run.denials;
      ofRun = run;

      // Registered before the response is built: the run is now owned by the
      // process rather than by this request, which is the property `/attach`
      // depends on and the reason a dropped connection no longer cancels
      // anything.
      const eventHooks = this.liveRuns.register(run, {
        threadId,
        // Who may attach to it and stop it from now on. See `runOwner`.
        owner,
        // The client's handle on a run it started, which is the only one that
        // exists before `run-start` reaches it. See `RegisterParams`.
        clientRunId,
        onEvent: (event) => this.dispatchEvent(event, ctx),
        onInternalError: (err) => this.reportHookFailure(err),
        // So the registry's age ceiling never cuts short a run its agent
        // allowed to be longer. See `MemoryLiveRuns.maxAgeMs`.
        maxRunDurationMs: this.agent.maxRunDurationMs,
      });

      started = run;
      // What `busyPolicy` is told about this run while it goes.
      const event = serverEvents.get(req);
      runRecords.set(run, {
        startedAt: new Date(),
        owner,
        turn: event
          ? { ...(event.text ? { text: event.text } : {}), event: { name: event.name } }
          : runningTurnMessage(turn),
        joined: [],
        body: extraBody,
      });
      if (journal) {
        journals.set(run, journal);
        this.follow(run, journal);
      }
      // After `register`, so a watcher that attaches on hearing it finds it.
      if (threadId) announceRun(this.liveRuns, threadId, run.runId);

      // Kept, not just fired: the next turn on this thread has to know when
      // this one's transcript is in the store. See `withThread`. The request
      // waits for more than the thread does — the hooks as well — so that
      // `onMessage` still finds the user who sent the message; the thread
      // waits only for the store, so a slow hook is not a slow next turn.
      // The turn's short-lived attachments are deleted once it has completed
      // (#1307). Only for a controller that answers `attachmentRetention`, so
      // every other turn costs no lookups.
      const turnFiles = turn?.files ?? [];
      const afterTurn =
        this.definesRetention() && (turnFiles.length > 0 || retention === "turn")
          ? () => this.expireTurn({ scoped: scopedAttachments, files: turnFiles, made, owner })
          : null;
      const { stored, hooks } = this.persistRun(run, ctx, eventHooks, journal, early, afterTurn);
      persisted.set(run, stored);
      turnRuns.set(req, { run, hooks });
      if (serverTurns.has(req)) serverTurns.set(req, { run, hooks });
      // A parallel run's own `maxConcurrentRuns` slot, held until it ends.
      if (mode.release) run.result().then(mode.release, mode.release);
      // Registered now, while the request is certainly open: `waitUntil` is
      // ignored once it has ended, and the run settling can end it before a
      // single hook has been called.
      req.ctx?.()?.waitUntil(hooks);
      // A graceful shutdown waits for the run, its transcript and its hooks
      // (#1417), as it waits for a request in flight. A route's run is held by
      // its streaming response only while the client reads it, and a
      // `startTurn` run (a job, a voice bridge) by no request at all.
      holdShutdown(hooks);
      // Seen by every instance (#1416) before the thread's lock is let go, so
      // the next turn on any of them finds it.
      const relay = this.runRelay;
      if (relay && threadId) {
        // The lease ran out while the turn set up (a long `context()`, a
        // database that stopped answering renewals): another instance may
        // have started a run on the thread meanwhile. This one is stopped,
        // and still published, so the others wait for its end.
        const lease = threadLeases.get(req);
        if (lease && !(await lease.held().catch(() => false))) {
          run.stop({ reason: "The thread's lock was lost before the run could start." });
          this.reportHookFailure(new Error(`The run relay's lock on thread ${threadId} was lost.`));
        }
        try {
          const { mirrored } = await relay.publish(run, {
            threadId,
            owner,
            clientRunId,
            stored,
            onStop: ({ reason, byCaller }) =>
              byCaller ? stopByCaller(run, { reason }) : run.stop({ reason }),
            onError: (err) => this.reportHookFailure(err),
          });
          holdShutdown(mirrored);
        } catch (error) {
          // The run goes on, seen by this instance only.
          this.reportHookFailure(error);
        }
      }

      return run.toResponse();
    };

    try {
      // After `pending` is registered, not before: the app's check is a yield —
      // a database read, typically — and a stop pressed during it has to find
      // this turn. Before the thread's lock, which ends the thread's previous
      // run, so a refused or stopped turn does not end it either.
      await this.authorizeRequest(req, { route: "stream", threadId, body: extraBody });
      // After the app's check, so a caller it refuses does not learn which ids
      // are someone's; before the thread's lock, so a refused turn supersedes
      // nothing. The client's history only counts without a thread: with one,
      // `body.messages` is ignored and the history comes from the store.
      const foreign = await this.foreignFile(
        [...(turn?.files ?? []), ...(threadId ? [] : clientHistoryFiles(body.messages))],
        owner,
      );
      if (foreign) {
        return foreign;
      }
      if (pending?.cancelled) {
        return stoppedBeforeStart();
      }
      // After the app's check, so a refused caller spends no slot; before the
      // thread's lock, so a turn over the limit waits behind nothing. No yield
      // between the count and the take: see `RunSlots.take`.
      const limitKey = await this.runLimitKey(req, { owner, threadId });
      const release =
        limitKey === null
          ? noop
          : runSlotsFor(this.liveRuns).take(
              limitKey,
              threadId ? `thread:${threadId}` : `run:${crypto.randomUUID()}`,
              this.maxConcurrentRuns,
            );
      if (!release) {
        return limitResponse(
          429,
          "too_many_runs",
          `You already have ${this.maxConcurrentRuns} conversations answering. Wait for one to finish, or stop it, and send again.`,
        );
      }
      let response: Response | undefined;
      try {
        response = threadId
          ? await this.withThread(threadId, owner, start, {
              req,
              // A regenerate replaces the thread's last answer, so it always
              // supersedes: there is no answer to join or run beside.
              requested: regenerate ? "supersede" : requested,
              decide: !regenerate,
              source: serverTurns.has(req) ? "server" : "client",
              turn,
              body: extraBody,
              limitKey,
            })
          : await start();
        return response;
      } finally {
        // A turn that never started a run (a dead thread, stopped while it
        // waited, a throw) frees its slot now; one that did, when the run ends;
        // one that joined a run, when the stream it answers has ended.
        const run = started as AgentRun | null;
        const held = response ? joinHolds.get(response) : undefined;
        if (run) {
          run.result().then(release, release);
        } else if (held) {
          held.then(release, release);
        } else {
          release();
        }
      }
    } finally {
      if (pending && pendingTurns.get(clientRunId) === pending) {
        pendingTurns.delete(clientRunId);
      }
    }
  }

  /**
   * A thread holds one run at a time; a new turn on it ends the old one first.
   *
   * Since a dropped connection no longer stops a run, a user who sends again
   * mid-answer used to leave the first run going. It could not see the new
   * turn, the new run's `loadThread` could not see its answer, and both
   * appended when they finished — in whichever order the model returned them,
   * so the thread read `user2, assistant2, user1, assistant1`. `byThread` then
   * named the second run while the first was still live and unstoppable by
   * `threadId`.
   *
   * Stopping the old run and waiting for its transcript to land is chosen over
   * refusing the new turn with a 409, because sending again *is* the stop: it
   * is what `useChat.send` means, and a client that has to poll `/stop` until
   * the run is really gone before it may post the turn it has already shown is
   * a worse client for no better thread. The cost is that the new turn waits
   * for the old run to unwind, which is as long as its slowest tool in flight —
   * and that wait is the thing that puts `assistant1` before `user2`.
   *
   * The wait is on `persistRun`'s `stored`, not on `run.result()`. `result()`
   * settling is the transcript being final, not stored: `appendMessages` runs
   * after it, and a `loadThread` in that gap reads a history the old answer is
   * missing from, which is the original bug by a shorter route. It is also
   * *only* that: `stored` settles once the transcript is stored, and the app's
   * hooks run on in `hooks`, which holds the old run's request and not the
   * thread, so a slow `onMessage` is not a slow thread and a hung one is not a
   * hung thread.
   *
   * The lock around it is what makes a *third* turn wait for the second rather
   * than for the first. Two turns arriving together both see the same live
   * run, both stop it, both wait for it, and both start — the same race, one
   * message later. Under the lock the later one finds the earlier one
   * registered and stops that instead. Per process, like `LiveRuns`, and for
   * the same reason: the run it guards lives here.
   *
   * `startTurn`'s `ifBusy` (#1178) is the one way out of superseding: a
   * `"queue"` turn waits for the running run to end (outside the lock, so it
   * holds no one up) and looks again; a `"skip"` turn answers `thread_busy`.
   */
  private async withThread(
    threadId: string,
    owner: string | null,
    fn: (mode: StartMode) => Promise<Response>,
    busy: BusyTurn,
  ): Promise<Response> {
    if (busy.requested === "skip" && threadLocks.has(threadId)) {
      // A turn is setting up on the thread, or superseding its run: busy.
      return threadBusy(threadId);
    }
    for (;;) {
      const outcome = await this.underThreadLock(threadId, owner, fn, busy);
      if (!("waitFor" in outcome)) return outcome.response;
      // A queued turn (#1178) waits for the run outside the lock, so a person
      // who sends meanwhile is not held up behind it: their turn takes the
      // lock and supersedes the run as usual. Then it takes its own place in
      // the lock's line and looks again, which is what keeps queued turns in
      // order: the first to get the lock starts, and the next finds its run.
      await outcome.waitFor;
    }
  }

  /** One pass of `withThread` under the thread's lock: start, join, or name the runs a waiting turn waits for. */
  private async underThreadLock(
    threadId: string,
    owner: string | null,
    fn: (mode: StartMode) => Promise<Response>,
    busy: BusyTurn,
  ): Promise<{ response: Response } | { waitFor: Promise<unknown> }> {
    const previous = threadLocks.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => held);
    threadLocks.set(threadId, tail);
    await previous;
    // With a relay (#1416), the thread's lock is also taken across instances,
    // after this process's: one turn per process waits on the shared one.
    let lease: ThreadLease | null = null;
    // A lease lost while this turn looked (renewals that failed through a
    // database blip, or found another holder): another instance may be
    // starting a run on the thread, so this turn takes the lock again and
    // looks again rather than start beside it.
    const lost = async () => lease !== null && !(await lease.held());
    const again = { waitFor: Promise.resolve() };
    try {
      const relay = this.runRelay;
      if (relay) {
        lease = await relay.lockThread(threadId);
        threadLeases.set(busy.req, lease);
      }
      const running = this.liveRuns
        .running({ threadId })
        .map((info) => ({ info, run: this.liveRuns.get(info.runId) }))
        .filter((entry): entry is { info: LiveRunInfo; run: AgentRun } => entry.run !== null);
      if (relay) {
        // Runs other instances hold. Under the shared lock, so none starts
        // meanwhile; this process's own are in `liveRuns` already.
        for (const info of await relay.running(threadId)) {
          if (this.liveRuns.get(info.runId)) continue;
          running.push({
            info: { runId: info.runId, seq: -1, startedAt: info.startedAt },
            run: remoteRun(relay, info),
          });
        }
      }

      if (running.length === 0) {
        // A run that already ended is still `find`-able for `ttlMs`, and may
        // still be appending its transcript: the load below has to come after.
        const live = await this.liveRuns.find({ threadId });
        const ended = live ? this.liveRuns.get(live.runId) : null;
        if (ended) await persisted.get(ended);
        if (await lost()) return again;
        return { response: await fn(SOLO) };
      }

      const policy =
        busy.intake?.policy ??
        (busy.decide
          ? await this.decideBusy(threadId, owner, running, busy)
          : (busy.requested ?? "supersede"));
      // Its transcript stored, as for a supersede; a run of another
      // process's registry has no `persisted`, and its end is enough.
      const ended = (run: AgentRun) => (persisted.get(run) ?? run.result()).then(noop, noop);

      if (policy === "skip") return { response: threadBusy(threadId) };
      if (policy === "queue") {
        return { waitFor: Promise.all(running.map(({ run }) => ended(run))) };
      }

      if (policy === "join") {
        const mine = running.filter(({ run }) => this.mayAccessRun(run, owner));
        // Joining puts a message into a run, which is someone else's to
        // allow (#442), as superseding is.
        if (mine.length === 0) return { response: notYourRun() };
        // The newest run this caller may reach: the reply it is most likely
        // reading.
        const target = mine[mine.length - 1]!;
        const joinTurn = joinTurnOf(busy.turn, serverEvents.get(busy.req));
        const accepted = joinTurn ? (target.run.join?.(joinTurn) ?? null) : null;
        // The run is ending (or this turn has nothing to join with): it is
        // let finish, and the turn looks again after it, when the thread is
        // most likely free.
        if (!accepted) return { waitFor: ended(target.run) };
        runRecords.get(target.run)?.joined.push(runningTurnMessage(joinTurn!));
        return {
          response: this.joinResponse(threadId, owner, target.run, accepted, joinTurn!, fn, busy),
        };
      }

      if (policy === "parallel") {
        // A parallel run reads the thread once the runs going on it have
        // taken their own turns in: a turn that answers (or refuses) a
        // question amends the message that asked it, and a parallel run that
        // read the thread before that write would refuse it a second time.
        // Waited for outside the lock, like a queued turn, then looked at
        // again: a person who supersedes meanwhile is not held up by it.
        const intake = (busy.intake ??= { policy, waited: new WeakSet() });
        const behind = running.filter(
          ({ run }) => !intakeOf(run, journals.get(run)).done && !intake.waited.has(run),
        );
        if (behind.length > 0) {
          for (const { run } of behind) intake.waited.add(run);
          const all = Promise.all(behind.map(({ run }) => intakeOf(run, journals.get(run)).promise));
          let timer: ReturnType<typeof setTimeout> | undefined;
          const limit = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, PARALLEL_INTAKE_WAIT_MS);
          });
          return { waitFor: Promise.race([all, limit]).finally(() => clearTimeout(timer)) };
        }
        const { max, overflow } = threadRunLimit(
          await this.maxThreadRuns(busy.req, { threadId, owner, body: busy.body }),
        );
        if (running.length >= max) {
          // Looked at again once one has ended: another turn may have taken
          // the slot by then, and this one waits again.
          if (overflow === "queue") return { waitFor: Promise.race(running.map(({ run }) => ended(run))) };
          return {
            response: limitResponse(
              429,
              "too_many_runs",
              `This conversation already has ${running.length} answers going. Wait for one to finish, or stop it, and send again.`,
            ),
          };
        }
        if (await lost()) return again;
        const slot =
          busy.limitKey === null
            ? noop
            : runSlotsFor(this.liveRuns).take(
                busy.limitKey,
                `run:${crypto.randomUUID()}`,
                this.maxConcurrentRuns,
              );
        if (!slot) {
          return {
            response: limitResponse(
              429,
              "too_many_runs",
              `You already have ${this.maxConcurrentRuns} conversations answering. Wait for one to finish, or stop it, and send again.`,
            ),
          };
        }
        return { response: await fn({ parallel: true, release: slot }) };
      }

      // "supersede"
      if (running.some(({ run }) => !this.mayAccessRun(run, owner))) {
        // Superseding is a stop, and someone else's run is not this caller's to
        // stop (#442). Only while it is still going: an ended run is kept for
        // `ttlMs` but a turn after it touches nothing of it. Whether this caller
        // may post on the thread at all is `authorizeRequest`'s question.
        return { response: notYourRun() };
      }
      for (const { run } of running) {
        run.stop({ reason: "superseded by a later turn on this thread" });
      }
      // Another instance's run is waited for until its messages are stored.
      await Promise.all(
        running.map(({ run }) => (remoteRuns.has(run) ? run.result() : persisted.get(run))),
      );
      if (await lost()) return again;
      return { response: await fn(SOLO) };
    } finally {
      if (lease) {
        threadLeases.delete(busy.req);
        try {
          await lease.release();
        } catch (error) {
          // Its lease runs out by itself.
          this.reportHookFailure(error);
        }
      }
      release();
      if (threadLocks.get(threadId) === tail) {
        threadLocks.delete(threadId);
      }
    }
  }

  /**
   * `/stop` for runs another instance holds (#1416), by the same handles and
   * the same rule: the caller's own, every one on the thread when it names
   * only the thread.
   */
  private async stopRelayed(
    body: Record<string, unknown>,
    caller: string | null,
  ): Promise<{ stopped: boolean } | Response> {
    const relay = this.runRelay!;
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    let runs: RelayedRun[] = [];
    if (typeof body.runId === "string") {
      const run = await relay.get(body.runId);
      if (run) runs = [run];
    } else if (typeof body.clientRunId === "string") {
      const run = await relay.findByClientRunId(body.clientRunId);
      if (run) runs = [run];
    }
    if (runs.length === 0 && typeof body.threadId === "string" && typeof body.runId !== "string") {
      runs = await relay.running(body.threadId);
    }
    runs = runs.filter((run) => !run.ended && !this.liveRuns.get(run.runId));
    if (runs.length === 0) return { stopped: false };
    const mine = runs.filter((run) => run.owner === null || run.owner === caller);
    if (mine.length === 0) return notYourRun();
    await Promise.all(mine.map((run) => relay.stop(run.runId, { reason, byCaller: true })));
    return { stopped: true };
  }

  /**
   * Where the voice bridge looks for a run already going on the thread: this
   * process's, then, with a relay, every instance's (#1416).
   */
  private voiceLiveRuns(): VoiceLiveRuns {
    const liveRuns = this.liveRuns;
    const relay = this.runRelay;
    if (!relay) return liveRuns;
    const remote = new Map<string, AgentRun>();
    return {
      async find({ threadId }) {
        const here = await liveRuns.find({ threadId });
        if (here && liveRuns.isRunning(here.runId)) return here;
        const going = (await relay.running(threadId)).filter((run) => !liveRuns.get(run.runId));
        const newest = going.at(-1);
        if (!newest) return here;
        remote.set(newest.runId, remoteRun(relay, newest));
        return { runId: newest.runId };
      },
      get: (runId) => liveRuns.get(runId) ?? remote.get(runId) ?? null,
    };
  }

  /** The run `attach` asks for, held by another instance: the one named, or the thread's newest. */
  private async relayedRunFor(threadId: string, named: string | undefined): Promise<RelayedRun | null> {
    const relay = this.runRelay!;
    if (named) {
      const run = await relay.get(named);
      if (run && !run.ended && run.threadId === threadId) return run;
    }
    return relay.find(threadId);
  }

  /** Who started `run`, here or, for a stand-in, on its instance. See `runOwner`. */
  private runOwnerOf(run: AgentRun): string | null {
    const remote = remoteRuns.get(run);
    return remote ? remote.owner : this.liveRuns.ownerOf(run.runId);
  }

  /** `MemoryLiveRuns.mayAccess` for a run here or another instance's stand-in. */
  private mayAccessRun(run: AgentRun, caller: string | null): boolean {
    const owner = this.runOwnerOf(run);
    return owner === null || owner === caller;
  }

  /** `busyPolicy`, asked about the runs going on the thread, its answer checked. */
  private async decideBusy(
    threadId: string,
    owner: string | null,
    running: { info: LiveRunInfo; run: AgentRun }[],
    busy: BusyTurn,
  ): Promise<AgentTurnBusyPolicy> {
    const policy = await this.busyPolicy(busy.req, {
      threadId,
      owner,
      requested: busy.requested,
      source: busy.source,
      turn: busy.turn,
      body: busy.body,
      running: running.map(({ info, run }) => {
        const record = runRecords.get(run);
        return {
          runId: info.runId,
          startedAt: record?.startedAt ?? new Date(info.startedAt),
          owner: this.runOwnerOf(run),
          turn: record?.turn ?? {},
          messageId: run.turn?.id,
          body: record?.body,
          joined: [...(record?.joined ?? [])],
        };
      }),
    });
    if (!BUSY_POLICIES.includes(policy)) {
      throw new TypeError(
        `AgentController.busyPolicy answers "supersede", "queue", "join", "parallel" or "skip"; got ${JSON.stringify(policy)}.`,
      );
    }
    return policy;
  }

  /**
   * The answer to a turn that joined `run`: that run's stream, from its first
   * frame, so a client that was not following it gets the whole reply, and
   * one that was drops what it already has (`seq`). The joined message shows
   * on it as the run takes it in (a `message-id` frame, or `message`).
   *
   * If the run ends without taking the message (`taken` is `null`: it asked
   * a question, failed, was superseded, ran into a limit), the message starts
   * a turn of its own, as it would have a moment later, and the stream goes
   * on with that run's frames. That turn starts whether or not anyone is
   * still reading, so the message is answered either way. A run a caller
   * stopped drops the message instead, and a turn that is refused stores it
   * and reports the refusal: see `JoinAnswer`.
   */
  private joinResponse(
    threadId: string,
    owner: string | null,
    run: AgentRun,
    accepted: AgentRunJoin,
    joinTurn: AgentJoinTurn,
    fn: (mode: StartMode) => Promise<Response>,
    busy: BusyTurn,
  ): Response {
    const answered = (target: AgentRun): JoinAnswer => ({
      kind: "answered",
      run: target,
      hooks: persisted.get(target) ?? target.result().then(noop, noop),
    });
    // The second attempt's response, when the run did not take the message.
    const followUp = accepted.taken.then(async (message): Promise<Response | null> => {
      if (message || stoppedByCaller.has(run)) return null;
      return this.withThread(threadId, owner, fn, busy);
    });
    const answer: Promise<JoinAnswer> = followUp.then(
      async (next) => {
        if (!next) return stoppedByCaller.has(run) ? { kind: "dropped" } : answered(run);
        // It joined another run in turn: that one's answer is this one's.
        const nested = joinAnswers.get(next);
        if (nested) return nested;
        const started = turnRuns.get(busy.req);
        if (started && isEventStream(next)) return { kind: "answered", ...started };
        const error = await AgentTurnError.from(next);
        return { kind: "refused", error, stored: await this.storeUnanswered(threadId, run, joinTurn) };
      },
      async (err) => {
        this.reportHookFailure(err);
        const error = new AgentTurnError("The turn started for a joined message failed.", {
          status: 500,
        });
        return { kind: "refused", error, stored: await this.storeUnanswered(threadId, run, joinTurn) };
      },
    );
    if (serverTurns.has(busy.req)) serverJoins.set(busy.req, { run, answer });

    async function* frames(): AsyncGenerator<AgentStreamFrame, void, void> {
      let last = -1;
      for await (const frame of run.frames()) {
        last = frame.seq;
        yield frame;
      }
      const next = await followUp.catch(() => null);
      const outcome = await answer;
      if (outcome.kind === "refused") {
        next?.body?.cancel().catch(noop);
        // On the joined run's stream, after its end: the client's copy is
        // renamed to what was stored, and the refusal is its error.
        if (outcome.stored && joinTurn.localId) {
          yield {
            seq: ++last,
            event: {
              type: "message-id",
              localId: joinTurn.localId,
              messageId: outcome.stored.id,
              message: outcome.stored,
            },
          };
        }
        const limited = outcome.error.status === 429;
        yield {
          seq: ++last,
          event: {
            type: "error",
            error: {
              code: limited ? "rate_limited" : "unknown",
              message: `Your message was not answered: ${outcome.error.message}`,
              retryable: limited,
            },
          },
        };
        return;
      }
      if (!next?.body) return;
      try {
        for await (const frame of decodeSSE(next.body)) yield frame as AgentStreamFrame;
      } finally {
        // A reader that went away; the turn goes on without it.
        next.body.cancel().catch(noop);
      }
    }

    const finished = (async () => {
      await run.result().catch(noop);
      const outcome = await answer;
      if (outcome.kind === "answered") await outcome.run.result().catch(noop);
    })();
    const response = sseResponse(frames());
    joinHolds.set(response, finished);
    joinAnswers.set(response, answer);
    return response;
  }

  /**
   * Stores a joined message no run answered, once the run it joined has
   * stored its own transcript, so it lands after it. A turn start, not
   * `joined`: it joined nothing in the end.
   */
  private async storeUnanswered(
    threadId: string,
    run: AgentRun,
    turn: AgentJoinTurn,
  ): Promise<AgentMessage | null> {
    await persisted.get(run);
    const message = userTurnMessage(turn.event ? turn.event.text : turn.text, turn.files, turn.event);
    message.turn = message.id;
    try {
      await this.store.appendMessages(threadId, [message]);
      return message;
    } catch (err) {
      this.reportHookFailure(err);
      return null;
    }
  }

  /**
   * `POST /<path>/attach` — subscribe to a run already in progress, from a
   * cursor. This is a read of a live run, not a continuation of a stopped one:
   * the work never paused, the listener changed.
   *
   * The cursor is `from`, else the client's `cursor`, else `Last-Event-ID`,
   * else the oldest frame still buffered — and it is honoured only for the run
   * the client's `runId` names. A cursor the buffer has dropped is a 410 naming
   * what survives; *no* cursor is the tail, because a page reattaching on mount
   * has no transcript to leave a hole in. See `resolveCursor`.
   */
  async attach(req: HttpRequest<any, any> = new HttpRequest()): Promise<Response> {
    const parsed = await readJsonBody(req, SMALL_BODY_BYTES);
    if (parsed.error) {
      return invalidRequest(parsed);
    }
    const body = parsed.body;
    const threadId =
      typeof body.threadId === "string" ? body.threadId : searchParam(req, "threadId");

    if (!threadId) {
      return jsonResponse(400, {
        code: "invalid_request",
        message: "attach needs a threadId: it is the handle that survives a refresh.",
      });
    }

    // Before the lookup: a refused caller learns neither whether a run is live
    // on the thread nor any frame of it.
    await this.authorizeRequest(req, { route: "attach", threadId });
    // A scoped controller (#1177) answers only for its scope's threads: a run
    // on another tenant's thread is a miss here, as no run at all is.
    // `emptyMiss` is the client asking for the miss as a 204 (#1211): a 404 is
    // logged as a red console error on every page load of a chat that probes on
    // mount. Without it the miss stays the 404 older clients check for.
    const emptyMiss = body.emptyMiss === true;
    if (!(await this.threadInScope(req, threadId))) return noLiveRun(threadId, emptyMiss);

    // Unscoped, the store is not consulted. This route answers whether a run is in
    // flight here, and a run it finds was started on a thread `stream` had
    // already loaded; a miss is `no_live_run` whether or not the thread exists,
    // because a client that gets one re-reads the thread anyway (see
    // `onAttachMiss`) and learns there. The thread's own 404 is `stream`'s,
    // where a turn would otherwise be persisted under it.
    // A run the client names that is still going on this thread is the one it
    // asks for: with parallel runs (`ifBusy: "parallel"`) the thread has more
    // than one, and `watch` announces each by id. Otherwise the thread's
    // newest, as before.
    const named = typeof body.runId === "string" ? body.runId : undefined;
    const live =
      named && this.liveRuns.isRunning(named) && this.liveRuns.threadOf(named) === threadId
        ? { runId: named }
        : await this.liveRuns.find({ threadId });
    if (live && !this.liveRuns.mayAccess(live.runId, await this.runOwner(req))) {
      // Another caller's run (#442): none of its frames, ended or not.
      return notYourRun();
    }
    if (this.runRelay && (!live || !this.liveRuns.isRunning(live.runId))) {
      // Held by another instance (#1416): its frames come through the relay.
      // Also over a run here that has ended, when another instance has one
      // going on the thread now.
      const found = await this.relayedRunFor(threadId, named);
      const remote =
        found && !this.liveRuns.get(found.runId) && (!live || !found.ended) ? found : null;
      if (remote) {
        if (remote.owner !== null && remote.owner !== (await this.runOwner(req))) return notYourRun();
        const cursor = named && named !== remote.runId ? undefined : resolveCursor(req, body);
        try {
          // Ended at shutdown like `watch`: it reads another instance's run,
          // and would hold this one's drain until that run ends. The client
          // attaches again, elsewhere.
          return sseResponse(
            await this.runRelay.replay(remote.runId, cursor, { signal: shutdownSignal() }),
          );
        } catch (err) {
          if (!(err instanceof LiveRunNotFoundError)) throw err;
        }
      }
    }
    if (!live) {
      // An explicit miss, not a 200 with an empty stream. See `MemoryLiveRuns`:
      // behind a round-robin load balancer this is the common case, and it has
      // to be visible as one: a 404, or the 204 the client asked for.
      return noLiveRun(threadId, emptyMiss);
    }

    // A cursor is only a number if you know which run it counts within: `seq`
    // restarts at zero in every run, so honouring a cursor from run_1 against a
    // live run_2 would skip that many frames off the head of a run this client
    // has seen nothing of. `runId` is the client saying which run its cursor
    // means; naming one that is not live forfeits the cursor and takes the
    // tail, which is as close to the start as the buffer can offer.
    //
    // Only a MISMATCH forfeits. An absent `runId` is not a wrong answer, it is
    // an older question: `from` and `Last-Event-ID` predate the pairing and
    // carry no run, and an `EventSource` reconnecting on its own will never
    // grow one. Those keep resuming exactly as before.
    const cursorRunId = typeof body.runId === "string" ? body.runId : undefined;
    const cursor = cursorRunId && cursorRunId !== live.runId ? undefined : resolveCursor(req, body);

    try {
      return sseResponse(this.liveRuns.replay(live.runId, cursor));
    } catch (err) {
      if (err instanceof FrameCursorEvictedError) {
        // 410 rather than 404: the run is there, the position is not. A client
        // that gets this reloads the thread instead of resuming into a hole.
        return jsonResponse(410, {
          code: err.code,
          message: err.message,
          oldestSeq: err.oldest,
        });
      }
      if (err instanceof LiveRunNotFoundError) {
        // Lost the race with eviction between `find` and `replay`.
        return jsonResponse(404, { code: err.code, message: err.message });
      }
      throw err;
    }
  }

  /**
   * `POST /<path>/watch` — follow a thread (#1180): an SSE stream that sends
   * `{ type: "run-start", runId }` for each run that starts on the thread
   * from now on, whoever started it (another tab, `startTurn` from a job),
   * and once on connect for a run already going. The client attaches to the
   * run with `/attach`; this stream carries no frames of it. `useChat`'s
   * `watch: true` opens it.
   *
   * Authorized as `attach` is (`authorizeRequest` with `route: "attach"`), and
   * a run is announced only to a caller `attach` would let read it
   * (`runOwner`). Per process, like `LiveRuns`, unless the controller has a
   * `runRelay` (#1416): then runs other instances hold are announced too, and
   * `attach` streams them. The stream stays open until the
   * client closes it, with keepalive comments while it is quiet, or until
   * this process starts shutting down (#1417): then it ends, so a drain does
   * not wait on it, and the client follows the thread again on an instance
   * that stays.
   */
  async watch(req: HttpRequest<any, any> = new HttpRequest()): Promise<Response> {
    const parsed = await readJsonBody(req, SMALL_BODY_BYTES);
    if (parsed.error) {
      return invalidRequest(parsed);
    }
    const body = parsed.body;
    const threadId =
      typeof body.threadId === "string" ? body.threadId : searchParam(req, "threadId");
    if (!threadId) {
      return jsonResponse(400, {
        code: "invalid_request",
        message: "watch needs a threadId: it is the thread whose runs are announced.",
      });
    }
    // Before anything is said about the thread's runs, as for `attach`.
    await this.authorizeRequest(req, { route: "attach", threadId });
    // Another scope's thread (#1177) is one this caller cannot follow.
    if (!(await this.threadInScope(req, threadId))) {
      return jsonResponse(404, {
        code: "thread_not_found",
        message: `Thread ${threadId} does not exist here, or has expired.`,
      });
    }
    const owner = await this.runOwner(req);
    const liveRuns = this.liveRuns;
    const watchers = watchersFor(liveRuns);
    const relay = this.runRelay;
    let unwatch: (() => void) | null = null;

    let listener: ((runId: string) => void) | null = null;
    let keepalive: ReturnType<typeof sseKeepalive> | null = null;
    let seq = 0;
    const shutdown = shutdownSignal();
    let end: (() => void) | null = null;
    // A stream that never ends by itself would hold the shutdown's drain to
    // its timeout. Ended, not cancelled: the client sees a clean end and
    // reconnects, to an instance that is staying.
    const onShutdown = () => end?.();
    const close = () => {
      keepalive?.stop();
      shutdown.removeEventListener("abort", onShutdown);
      unwatch?.();
      unwatch = null;
      if (!listener) return;
      const set = watchers.get(threadId);
      set?.delete(listener);
      if (set && set.size === 0) watchers.delete(threadId);
      listener = null;
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        end = () => {
          close();
          try {
            controller.close();
          } catch {
            // Cancelled by the client already.
          }
        };
        keepalive = sseKeepalive(controller);
        const send = (runId: string) => {
          // Someone else's run (#442): `attach` would refuse it, so it is not named.
          if (!liveRuns.mayAccess(runId, owner)) return;
          try {
            controller.enqueue(
              new TextEncoder().encode(
                encodeFrame({ seq: ++seq, event: { type: "run-start", runId, threadId } }),
              ),
            );
            keepalive?.touch();
          } catch {
            close();
          }
        };
        listener = send;
        let set = watchers.get(threadId);
        if (!set) {
          set = new Set();
          watchers.set(threadId, set);
        }
        set.add(send);
        // Every run going on it: more than one with parallel turns.
        for (const { runId } of liveRuns.running({ threadId })) send(runId);
        // And other instances' (#1416): each once, already going or new.
        // This process's own were announced above, or will be by `announceRun`.
        if (relay) {
          unwatch = relay.watch(threadId, (run) => {
            if (liveRuns.get(run.runId)) return;
            if (run.owner !== null && run.owner !== owner) return;
            send(run.runId);
          });
        }
        if (shutdown.aborted) end();
        else shutdown.addEventListener("abort", onShutdown, { once: true });
      },
      cancel() {
        close();
      },
    });
    // The client going away cancels the body; the request's signal is the
    // same news by another road, for a runtime that does not cancel it.
    req.rawRequest?.signal?.addEventListener("abort", close, { once: true });
    return new Response(stream, { status: 200, headers: sseHeaders() });
  }

  /**
   * `POST /<path>/stop` — the explicit cancel. Since a dropped connection no
   * longer stops a run, this and a later turn on the same thread are the only
   * things that do, and it is why stopping cannot be a client-side concern:
   * the tool loop is here, and a client that stops reading has not stopped
   * step four from charging a card.
   *
   * Returns as soon as the run is aborted, not when it has finished unwinding.
   * The terminal events — the stopped tool results, the aborted message — go
   * out on the run's own stream, so whoever is watching it sees the ending,
   * and `onMessage` records it whether anyone is watching or not.
   *
   * Answers `{ stopped }` normally, and a `Response` only to reject a request
   * it could not read — the union is the error, not a second success shape.
   */
  async stop(
    req: HttpRequest<any, any> = new HttpRequest(),
  ): Promise<{ stopped: boolean } | Response> {
    const parsed = await readJsonBody(req, SMALL_BODY_BYTES);
    if (parsed.error) {
      // `{ stopped: false }` would be the wrong answer as well as the wrong
      // status: it means "there was nothing to stop", and the truth is that we
      // could not tell what to stop. A client that believes the first one stops
      // asking, and the run keeps going.
      return invalidRequest(parsed);
    }
    const body = parsed.body;

    await this.authorizeRequest(req, {
      route: "stop",
      threadId: typeof body.threadId === "string" ? body.threadId : undefined,
    });

    // Three handles, most specific first, because which ones the client has
    // depends on how far the run got. `runId` is the server's own and settles
    // it. `clientRunId` covers the window before `run-start`, when the client
    // has nothing else for a stateless first turn — and, before that, a turn
    // that has not become a run yet because it is waiting its place on the
    // thread, which is ended where it waits. `threadId` is the fallback for a
    // client that did not start this run at all — one that attached to it,
    // whose replayed tail carried no `run-start`.
    const caller = await this.runOwner(req);
    let runId = typeof body.runId === "string" ? body.runId : undefined;
    if (!runId && typeof body.clientRunId === "string") {
      runId = this.liveRuns.findByClientRunId(body.clientRunId) ?? undefined;
      if (!runId) {
        const pending = pendingTurns.get(body.clientRunId);
        if (pending) {
          // A `clientRunId` is the client's own choice and only as unguessable
          // as it made it, so the turn it names is checked like a run (#442).
          if (pending.owner !== null && pending.owner !== caller) {
            return notYourRun();
          }
          // Not on to `threadId`: that names the run this turn is queued
          // behind, which is already stopping, and answering for it would
          // leave this one to start.
          pending.cancelled = true;
          return { stopped: true };
        }
      }
    }
    if (!runId && typeof body.threadId === "string") {
      // By thread, every run going on it (parallel turns), when there is more
      // than one: the stop button stops the conversation. The caller's own
      // are stopped; refused only when none of them is its to stop.
      const going = this.liveRuns.running({ threadId: body.threadId });
      // With a relay (#1416), the thread's runs on other instances too: the
      // one going may well be there while a run that ended here is still
      // kept for `ttlMs`.
      const remote = this.runRelay
        ? (await this.runRelay.running(body.threadId)).filter((run) => !this.liveRuns.get(run.runId))
        : [];
      if (remote.length > 0) {
        const mine = going.filter((info) => this.liveRuns.mayAccess(info.runId, caller));
        const theirs = remote.filter((run) => run.owner === null || run.owner === caller);
        if (mine.length + theirs.length === 0) return notYourRun();
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        for (const info of mine) {
          const run = this.liveRuns.get(info.runId);
          if (run) stopByCaller(run, { reason });
        }
        await Promise.all(
          theirs.map((run) => this.runRelay!.stop(run.runId, { reason, byCaller: true })),
        );
        return { stopped: true };
      }
      if (going.length > 1) {
        const mine = going.filter((info) => this.liveRuns.mayAccess(info.runId, caller));
        if (mine.length === 0) return notYourRun();
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        for (const info of mine) {
          const run = this.liveRuns.get(info.runId);
          if (run) stopByCaller(run, { reason });
        }
        return { stopped: true };
      }
      runId = (await this.liveRuns.find({ threadId: body.threadId }))?.runId;
    }

    const run = runId ? this.liveRuns.get(runId) : null;
    if (!run && this.runRelay) {
      // Held by another instance (#1416): asked through the relay.
      return this.stopRelayed(body, caller);
    }
    if (!run) {
      // Already finished, already evicted, or never here. Not an error: the
      // caller wanted the run stopped and it is not running.
      return { stopped: false };
    }
    if (!this.liveRuns.mayAccess(run.runId, caller)) {
      // Someone else's run, by whichever handle (#442). See `runOwner`.
      return notYourRun();
    }

    stopByCaller(run, { reason: typeof body.reason === "string" ? body.reason : undefined });

    // Deliberately not awaiting `run.result()`. Unwinding means letting tools
    // in flight settle into `denied` results and finalizing the assistant
    // message, which can take as long as the slowest tool — and a stop button
    // that spins for twenty seconds is a stop button people press twice.
    return { stopped: true };
  }

  /**
   * WHO A SCOPE BELONGS TO, and the one question in this file whose wrong
   * answer is a data leak rather than a bug.
   *
   * An attachment id given to the model comes back *from* the model, and what
   * the model writes is a function of everything it read — the user's text, a
   * tool's output, a document someone uploaded. So the id is untrusted in
   * exactly the way a request body is, and the scope it resolves under must come
   * from the server's own knowledge of the request. Nothing that reaches this
   * method may be readable or writable by the model: `req` is the HTTP request,
   * and `threadId` is the client's handle, not the model's.
   *
   * THE DEFAULT IS THE AUTHENTICATED USER, falling back to the thread, falling
   * back to `null`.
   *
   * - `user:<id>` when the request is authenticated. `req.ctx().user` is what
   *   `AuthenticationMiddleware` and the `Auth` facade put there, so an agent
   *   route behind `middlewares = ["auth"]` — which `ApiRouter.agent()` makes
   *   the default posture — has a subject without the app writing anything.
   * - `thread:<id>` for an unauthenticated chat that has a thread. A `threadId`
   *   is minted by `createThread` as a uuid and is documented as a capability,
   *   and `upload` only passes one here that `store.loadThread` finds;
   *   an anonymous support widget has nothing better, and scoping to the
   *   conversation is strictly narrower than scoping to nothing.
   * - `null` otherwise, which means no attachment id is minted at all. There is
   *   no third fallback on purpose. `sessionId()` is the tempting one and it is
   *   the wrong one: it is a cookie the visitor writes, documented as *not a
   *   credential*, so scoping to it is scoping to a value the caller chooses —
   *   which is not a scope, it is a lookup key with extra steps.
   *
   * WHAT THIS DEFAULT GETS WRONG, since it will get something wrong for someone:
   * it is per user, not per conversation, so a user's own upload from one thread
   * resolves in another thread of theirs. That is the loose direction, and it is
   * chosen because the tight one breaks the flow the framework actually ships —
   * `useChat.uploadFile` posts a file before any thread exists, so a per-thread
   * default would make the first upload of every conversation unresolvable. An
   * app that wants per-conversation isolation returns
   * `{ key: \`user:${id}:thread:${threadId}\` }` here and has it; an app with
   * tenants returns `{ key: \`org:${orgId}\` }` and has that. What the default
   * must never be is broader than a user, and it is not.
   *
   * WHATEVER THIS READS MUST BE PRESENT ON EVERY AGENT ROUTE, and the default
   * reads `req.ctx().user`, which is present only where authentication
   * middleware ran. `agent()` mounts four routes and `.middleware()` guards
   * them individually, so `middleware({ stream: "auth" })` — the example in
   * `ApiRouter.agent`'s own doc — leaves `POST /chat/files` unauthenticated.
   * The upload then files the record under `thread:<id>` (or nothing at all)
   * while the run that follows, on the guarded route, resolves under
   * `user:<id>`, and every id minted on upload is a miss for the rest of the
   * conversation. It fails as `AttachmentNotFoundError`, worded identically to
   * an id the model invented, which is the point of that error and is also why
   * this particular misconfiguration is invisible. Guard `upload` and `stream`
   * together, or derive the key from something both of them have.
   *
   * gemi does not detect the skew for you, and the reason is the module's whole
   * premise: noticing that an id exists under a *different* scope requires
   * looking it up without one, and an unscoped read is the thing that must not
   * exist here — not even behind a `console.warn`. So the answer is the
   * documentation you are reading and the identical error, not a probe.
   *
   * THE BODY, AND THE ONE RULE FOR READING IT (#603). The third argument is the
   * client's `body` option — what `instructions()` gets — on both routes that
   * resolve a scope: `stream`, and `upload`, where `useChat.uploadFile` sends
   * the same option beside the file. It exists for the chat that has neither a
   * user nor a thread, a stateless page builder say, whose subject is only in
   * the body:
   *
   *   protected async attachmentScope(req, threadId, { body }) {
   *     const scope = await super.attachmentScope(req, threadId);
   *     if (scope) return scope;
   *     if (typeof body.pageId !== "string") return null;
   *     const page = await Page.findFirst({ where: { publicId: body.pageId } });
   *     return page ? { key: `page:${page.publicId}` } : null;
   *   }
   *
   * The `typeof` line is not tidiness. `Body` types the shape, not the contents,
   * and to an ORM `{ publicId: undefined }` is no filter at all: a request that
   * leaves `pageId` out would find the first page in the table and be filed
   * under it, along with every other request that leaves it out.
   *
   * A body field is a value the caller chose, which is exactly what the
   * `sessionId()` paragraph above refuses. What separates the keys this may be
   * built from is not whether the client sent them — `threadId` is sent by the
   * client too — but WHETHER THE VALUE IS AN UNGUESSABLE CAPABILITY WHOSE
   * EXISTENCE THE SERVER CHECKS. A page `publicId` that is looked up, as above,
   * is one, on the same footing as a `threadId` that `loadThread` finds: holding
   * it is what entitles the caller to the page, and an id nobody minted resolves
   * to nothing. `body.orgId` in an app with users is NOT one, and passing the
   * body is precisely what makes `` { key: `org:${body.orgId}` } `` spellable: an
   * org id is enumerable and the caller may not belong to that org, so that is
   * every tenant's files handed to whoever types another tenant's id. A tenant
   * comes from `req.ctx().user`, never from here. And a value interpolated
   * without being looked up is the `sessionId()` mistake again, however
   * unguessable it looks — an anonymous caller then mints a fresh scope per
   * request. Look it up, and key on what the lookup returned.
   *
   * The same skew rule as above applies to the body, and more quietly: the key
   * must come out the same on `upload` and on `stream`. `useChat` sends the one
   * `body` option to both, so a key derived from a field that stays put for the
   * whole conversation — the page, not the selected element — agrees by
   * construction. One derived from a field that changes between the upload and
   * the turn does not, and fails as that same `AttachmentNotFoundError`.
   *
   * The third argument is new, and the method keeps its first two, so an
   * override written as `attachmentScope(req, threadId)` works unchanged; one
   * that calls `super.attachmentScope(req, threadId)` may leave it off too.
   *
   * The key is opaque and compared with `===`. It is never sent to the client
   * and never shown to the model.
   */
  protected attachmentScope(
    req: HttpRequest<any, any>,
    threadId?: string,
    extra?: { body: Body },
  ): AttachmentScope | null | Promise<AttachmentScope | null> {
    const hook = this.hooks?.attachmentScope;
    if (hook) return hook(req, threadId, extra);
    const user = req.ctx()?.user;
    const userId = user?.id ?? user?.publicId;
    if (userId !== undefined && userId !== null && String(userId) !== "") {
      return { key: `user:${String(userId)}` };
    }
    if (threadId) {
      return { key: `thread:${threadId}` };
    }
    return null;
  }

  /**
   * HOW LONG A TURN'S ATTACHMENTS LIVE (#1307). `null`, the default, keeps them
   * as before. Asked once per upload (`route: "upload"`) for the upload, and
   * once per turn (`route: "stream"`) for what the turn's tools store
   * (`ctx.attachments.put`, `ctx.generateImage`, `ctx.editImage`).
   *
   * - `"turn"`: deleted, from `attachmentStorage` and from the provider
   *   (`AgentProvider.deleteFile`), once the turn has completed, after
   *   `onStreamComplete`. An upload is deleted after the turn that names it in
   *   `turn.files`; one no turn names stops resolving after
   *   `turnAttachmentMaxAgeMs` and is deleted by `sweepAttachments`.
   * - `{ ttlMs }`: kept for that long, then no longer resolves, and is deleted
   *   by `sweepAttachments`.
   *
   * The client has everything the stream sent it by then, so a tool that wants
   * the person to see an image it made under `"turn"` puts the image in its
   * output; a page that fetches it by id later needs `{ ttlMs }` instead.
   *
   *   protected attachmentRetention() {
   *     return "turn" as const;
   *   }
   *
   * A turn's deletion failures are passed to `reportHookFailure`, and the
   * record stays for the sweep to try again. The stores have to be able to
   * delete: `AttachmentStore.delete`/`expired` and `FileOwners.delete`/
   * `expired` (the in-memory defaults do).
   */
  protected attachmentRetention(
    req: HttpRequest<any, any>,
    params: AttachmentRetentionParams<Body>,
  ): AttachmentRetention | null | Promise<AttachmentRetention | null> {
    return this.hooks?.attachmentRetention?.(req, params) ?? null;
  }

  /** Whether this controller answers `attachmentRetention` itself or through `hooks`. */
  private definesRetention(): boolean {
    return (
      this.attachmentRetention !== AgentController.prototype.attachmentRetention ||
      Boolean(this.hooks?.attachmentRetention)
    );
  }

  /**
   * DELETES EXPIRED ATTACHMENTS (#1307): every attachment whose `expiresAt`
   * has passed (its stored bytes, its provider file and its record), and every
   * short-lived provider-only upload. For a `CronJob`'s callback:
   *
   *   await new StoreChatController().sweepAttachments();
   *
   * Deletes at most `limit` of each (default 500) per call. A failure is passed
   * to `reportHookFailure` and counted in `failed`; its record stays, so the
   * next sweep tries again. Throws when `attachments` cannot list or delete
   * (`AttachmentStore.expired` and `delete`).
   */
  async sweepAttachments(
    options: { now?: Date; limit?: number } = {},
  ): Promise<AttachmentSweepResult> {
    const now = options.now ?? new Date();
    const limit = options.limit ?? 500;
    if (!this.attachments.expired || !this.attachments.delete) {
      throw new Error(
        "sweepAttachments() needs an attachment store with expired() and delete(). Implement both on the controller's `attachments` store.",
      );
    }
    const result: AttachmentSweepResult = { deleted: 0, failed: 0 };
    const targets = this.deletionTargets();
    for (const attachment of await this.attachments.expired(now, limit)) {
      try {
        await deleteAttachment(attachment, targets);
        result.deleted++;
      } catch (err) {
        result.failed++;
        this.reportHookFailure(err);
      }
    }
    for (const fileId of (await this.fileOwners.expired?.(now, limit)) ?? []) {
      try {
        await this.deleteProviderFile(fileId);
        result.deleted++;
      } catch (err) {
        result.failed++;
        this.reportHookFailure(err);
      }
    }
    return result;
  }

  /** Where `deleteAttachment` deletes from, for this controller. */
  private deletionTargets() {
    return {
      store: this.attachments,
      storage: this.attachmentStorage,
      provider: this.agent.provider as { deleteFile?(fileId: string): Promise<void> },
      fileOwners: this.fileOwners,
    };
  }

  /** Deletes a provider file and forgets its owner record. */
  private async deleteProviderFile(fileId: string): Promise<void> {
    const provider = this.agent.provider as { deleteFile?(fileId: string): Promise<void> };
    if (!provider.deleteFile) {
      throw new Error(`Cannot delete provider file ${fileId}: the agent's provider has no deleteFile().`);
    }
    await provider.deleteFile(fileId);
    await this.fileOwners.delete?.(fileId);
  }

  /**
   * After a turn (#1307): deletes what its tools stored under `"turn"`
   * retention (`made`), and every upload the turn named that was kept for a
   * `"turn"`. An upload is looked up under the turn's own scope, and a
   * provider-only file only when it was recorded for this caller, so a turn
   * cannot delete anyone else's file by naming it.
   */
  private async expireTurn(turn: {
    scoped: ScopedAttachments | null;
    files: readonly { fileId?: string; attachmentId?: string }[];
    made: readonly Attachment[];
    owner: string | null;
  }): Promise<void> {
    const targets = this.deletionTargets();
    const deletedIds = new Set<string>();
    const deletedFiles = new Set<string>();
    const remove = async (attachment: Attachment) => {
      if (deletedIds.has(attachment.id)) return;
      deletedIds.add(attachment.id);
      if (attachment.fileId) deletedFiles.add(attachment.fileId);
      try {
        await deleteAttachment(attachment, targets);
      } catch (err) {
        this.reportHookFailure(err);
      }
    };

    for (const attachment of turn.made) {
      if (attachment.deleteAfterTurn) await remove(attachment);
    }
    for (const file of turn.files) {
      if (file.attachmentId && turn.scoped) {
        const attachment = await turn.scoped.get(file.attachmentId).catch(() => null);
        if (attachment?.deleteAfterTurn) await remove(attachment);
      }
      if (file.fileId && !deletedFiles.has(file.fileId)) {
        deletedFiles.add(file.fileId);
        const record = await this.fileOwners.get(file.fileId);
        if (record?.deleteAfterTurn && record.owner === turn.owner) {
          try {
            await this.deleteProviderFile(file.fileId);
          } catch (err) {
            this.reportHookFailure(err);
          }
        }
      }
    }
  }

  /**
   * WHAT THIS ROUTE ACCEPTS AT ALL: a size ceiling and a list of types (#683).
   * Checked once per upload, after `authorizeRequest` and before anything is
   * stored or sent to the provider, and a file outside them is answered **422**
   * with `{ error: { code, message } }` — `file_too_large` or
   * `unsupported_file_type` — which `useChat().attach()` rejects with as an
   * `AttachError`, so a composer can mark the one file.
   *
   * `accept` reads like an `<input accept>`: `".pdf"` matches the file name's
   * extension, `"image/*"` a type family, `"text/csv"` one type. A file
   * matching any entry is accepted. Left out (or `null` returned, the default)
   * means no limit of that kind, which is how the route behaved before.
   *
   * Here rather than in `attachmentDestination`, which an app could throw from
   * to the same end: a throw there is a 500 unless the app builds the response
   * itself, and the provider's own refusal only arrives after the bytes were
   * stored. A limit is a rule about the file, so it is answered before either.
   *
   *   protected attachmentLimits() {
   *     return { maxBytes: 10 * 1024 * 1024, accept: [".pdf", "image/*"] };
   *   }
   */
  protected attachmentLimits(
    req: HttpRequest<any, any>,
  ): AttachmentLimits | null | Promise<AttachmentLimits | null> {
    const hook = this.hooks?.attachmentLimits;
    if (hook) return hook(req);
    return null;
  }

  /**
   * THE APP'S OWN RULE ABOUT ONE UPLOAD (#836): a storage quota, a per-subject
   * cap, anything that needs the file and the request's subject at once.
   * Called once per upload, after `authorizeRequest` and `attachmentLimits` and
   * before anything is stored or sent to the provider.
   *
   * It is told what the file is (`name`, `size`, `mimeType`) and what the
   * upload is about: `body`, the client's `body` option exactly as
   * `attachmentScope` gets it, and `threadId` when the store knows the thread.
   * Return nothing to let the file through, or an `UploadRefusal` to refuse it:
   * the route answers **422** with `{ error: { code, message } }` (`code`
   * defaults to `"upload_refused"`), and `useChat().attach()` rejects with an
   * `AttachError` carrying both, as it does for `attachmentLimits`' refusals.
   * A `RequestBreakerError` thrown here is answered as itself; anything else
   * thrown is a 500.
   *
   *   protected async checkUpload(file, req, { body }) {
   *     if (typeof body.pageId !== "string") return;
   *     const page = await Page.findFirst({ where: { publicId: body.pageId } });
   *     if (!page) return;
   *     const used = await storageUsedBy(page);
   *     if (used + file.size > capFor(page)) {
   *       return { code: "storage_full", message: "This site's storage is full." };
   *     }
   *   }
   *
   * The `body` rule from `attachmentScope` applies here too: it types the
   * shape, not the contents, so check a field before looking it up, and
   * decide whose quota to charge from what the lookup returned.
   *
   * Here rather than in `attachmentDestination`, which also sees the file: a
   * quota is a rule about the file and its subject, not about where the bytes
   * go, and a throw there is a 500 unless the app builds the response itself.
   *
   * A check here is not a reservation: two uploads checked at the same moment
   * both see the old usage. A cap that must never be exceeded by one file is
   * enforced where usage is recorded.
   */
  protected checkUpload(
    file: UploadCheckFile,
    req: HttpRequest<any, any>,
    ctx: UploadContext<Body>,
  ): UploadRefusal | null | void | Promise<UploadRefusal | null | void> {
    return this.hooks?.checkUpload?.(file, req, ctx);
  }

  /**
   * THE FILE THAT IS KEPT, IN PLACE OF THE ONE SENT (#1525): a photo turned
   * into a format the model and the browser read (an iPhone's HEIC into a
   * JPEG), its location data taken out, a picture made smaller. Called once
   * per upload, after `attachmentLimits` and `checkUpload` (so they judge
   * the file as it was sent, and a file they refuse is never decoded) and
   * before `attachmentDestination`, the store and the provider, which all see
   * the file it returns. The answer's and the record's `name`, `mimeType`
   * and `size` are the returned file's.
   *
   * Return nothing to keep the file as sent, a `File` to keep that one
   * instead, or an `UploadRefusal` to refuse the upload: **422** with
   * `{ error: { code, message } }`, as `checkUpload`'s refusals (a photo that
   * claims to be HEIC and doesn't decode). Anything thrown is a 500.
   *
   *   protected async prepareUpload(file) {
   *     if (file.type !== "image/heic") return;
   *     const jpeg = await heicToJpeg(await file.arrayBuffer());
   *     return new File([jpeg], file.name.replace(/\.heic$/i, ".jpg"), { type: "image/jpeg" });
   *   }
   */
  protected prepareUpload(
    file: File,
    req: HttpRequest<any, any>,
    ctx: UploadContext<Body>,
  ): File | UploadRefusal | null | void | Promise<File | UploadRefusal | null | void> {
    return this.hooks?.prepareUpload?.(file, req, ctx);
  }

  /**
   * WHERE ONE FILE'S BYTES SHOULD GO. Called once per upload, with the file in
   * hand, and since #836 with the same `{ body, threadId }` that `checkUpload`
   * gets as a third argument. An override written as
   * `attachmentDestination(file, req)` works unchanged.
   *
   * The model needs to perceive a file only for vision or document reading; a
   * tool needs the bytes only to forward them. Those are different needs and
   * they were being answered the same way, because `upload` sent everything to
   * the vendor unconditionally — which is a cost and a data-minimisation problem
   * as much as a capability one. A CSV that exists to be imported belongs in
   * storage and not at the provider; an image the model must look at and no tool
   * will forward is the reverse.
   *
   * THE DEFAULT IS `"both"`, AND THE JUSTIFICATION IS THE FAILURE MODE, not the
   * hit rate. A mimeType table was the obvious alternative — images and PDFs to
   * the provider, everything else to storage — and it is wrong in the quiet
   * direction. Getting `"both"` wrong sends a file to a vendor that did not need
   * it: it costs money, it is visible on an invoice and in the vendor's file
   * list, and it is corrected by overriding one method. Getting `"storage"`
   * wrong drops the file out of the model's view with no error anywhere; the
   * model answers as though the image were not there, which is indistinguishable
   * from a bad prompt, and the developer debugs their instructions for an
   * afternoon. Being wrong on the invoice beats being wrong in a way that
   * presents as "the AI is stupid".
   *
   * `"both"` is also what keeps this change additive: every upload that reached
   * the provider before still reaches it, and storage is added underneath. An
   * app that never asks for an attachment id sees no difference except a second
   * copy it owns.
   *
   * A client may ask, per file, for `"storage"` under a `"both"` policy — the
   * one direction that only ever removes the vendor. It may not ask for
   * anything else, including `"provider"`, which would let a form field decide
   * that the app does not keep its own copy. See `narrowDestination`.
   */
  protected attachmentDestination(
    file: File,
    req: HttpRequest<any, any>,
    extra?: UploadContext<Body>,
  ): AttachmentDestination | Promise<AttachmentDestination> {
    const hook = this.hooks?.attachmentDestination;
    if (hook) return hook(file, req, extra);
    return "both";
  }

  /**
   * The attachment handle for this request — the object a tool is given.
   *
   * `null` when `attachmentScope` says the request has no subject, and a caller
   * that gets `null` must not fall back to anything: there is no unscoped handle
   * to fall back to, which is the point.
   *
   * Issue #490 hangs `ctx.attachments` off this.
   */
  protected async attachmentsFor(
    req: HttpRequest<any, any>,
    threadId?: string,
    extra: { body: Body } = { body: {} as Body },
  ): Promise<ScopedAttachments | null> {
    const scope = await this.attachmentScope(req, threadId, extra);
    if (!scope) {
      return null;
    }
    return new ScopedAttachments(this.attachments, this.attachmentStorage, scope);
  }

  /**
   * `POST /<voice route>` (#921): starts a voice call in front of this agent.
   *
   * Takes the browser's SDP offer (`sdp`), the chat's `threadId`, `pushToTalk`
   * and the app's `body`. Runs `authorizeRequest` (`route: "stream"`), then
   * `voice.start` (credits, limits: throw to refuse), creates the call at the
   * vendor with the server's key and the session `start` answered plus the
   * bridge's tools, records it in `voiceStore`, and starts a `VoiceBridge` on
   * its sideband in this process. Answers the vendor's SDP answer and the
   * session's id.
   *
   * Every failure after `start` has run calls the session's `onEnd` with
   * reason `start_failed`, so an app that charged in `start` can refund: no
   * thread (400), a refused thread (the `authorizeRequest` error), a vendor
   * failure (502, or 429 when the vendor rate-limited us, code
   * `voice_unavailable`), and a failure after the vendor call exists (500),
   * which also hangs that call up.
   *
   * @experimental Not yet verified against a live Azure or OpenAI call.
   */
  async voiceStart(
    req: HttpRequest<any, any> = new HttpRequest(),
  ): Promise<VoiceStartResponse | Response> {
    const voice = this.voice;
    if (!voice) return voiceNotEnabled();
    const parsed = await readJsonBody(req, SMALL_BODY_BYTES);
    if (parsed.error) return invalidRequest(parsed);
    const { sdp, threadId: claimed, pushToTalk } = parsed.body;
    if (typeof sdp !== "string" || !sdp.trimStart().startsWith("v=")) {
      return jsonResponse(400, {
        code: "invalid_request",
        message: "`sdp` must be the browser's SDP offer.",
      });
    }
    const body = appBody<Body>(parsed.body, VOICE_START_KEYS);
    const clientThreadId = typeof claimed === "string" && claimed !== "" ? claimed : undefined;
    await this.authorizeRequest(req, { route: "stream", threadId: clientThreadId, body });

    const user = req.ctx?.()?.user ?? null;
    const options = await voice.start({
      req,
      body,
      threadId: clientThreadId,
      user,
      pushToTalk: pushToTalk === true,
    });
    const startedAt = Date.now();
    // From here on `start` has run, and may have charged: every way out that
    // is not a running bridge calls `onEnd` with `start_failed` (so the charge
    // can be refunded), and a vendor call that exists by then is hung up, so
    // nothing is left running with nobody metering it.
    let callId: string | undefined;
    const failed = async (error: unknown): Promise<void> => {
      if (error !== undefined) console.error("[gemi/ai] a voice session could not start.", error);
      if (callId) {
        await voice.realtime.hangup(callId).catch((hangupError) => {
          console.error("[gemi/ai] a voice call that failed to start could not be hung up.", hangupError);
        });
      }
      try {
        await options.onEnd?.({
          sessionId: "",
          ...(callId ? { callId } : {}),
          threadId: options.threadId ?? clientThreadId ?? "",
          reason: "start_failed",
          startedAt,
          endedAt: Date.now(),
          durationMs: 0,
          seconds: 0,
          usage: emptyUsage(),
          transcription: { usage: emptyUsage(), seconds: 0 },
          transcript: [],
          requests: [],
          toolCalls: [],
          errors: [],
        });
      } catch (onEndError) {
        console.error("[gemi/ai] a voice session's onEnd threw.", onEndError);
      }
    };

    const threadId = options.threadId ?? clientThreadId;
    if (!threadId) {
      await failed(undefined);
      return jsonResponse(400, {
        code: "invalid_request",
        message:
          "A voice session needs a thread: send `threadId`, or answer one from `voice.start`.",
      });
    }
    try {
      if (threadId !== clientThreadId) {
        await this.authorizeRequest(req, { route: "stream", threadId, body });
      }
    } catch (error) {
      await failed(undefined);
      throw error;
    }

    // The id first: an MCP principal is keyed to the session.
    const sessionId = crypto.randomUUID();
    let toolHandlers = options.tools ?? [];
    try {
      if (options.mcp) {
        toolHandlers = [
          ...toolHandlers,
          ...(await mcpVoiceTools(options.mcp, { user, sessionId })),
        ];
      }
    } catch (error) {
      await failed(error);
      return jsonResponse(500, {
        code: "voice_unavailable",
        message: "Voice isn't available right now.",
      });
    }
    const session: RealtimeSession = {
      ...options.session,
      tools: [
        ...voiceTools(voice.delegate),
        ...(options.session?.tools ?? []),
        ...toolHandlers.map((handler) => handler.tool),
      ],
      ...(pushToTalk === true ? { turnDetection: null } : {}),
    };
    let call: { sdpAnswer: string; callId: string };
    try {
      call = await voice.realtime.createCall({
        sdp,
        session,
        safetyIdentifier: options.safetyIdentifier,
      });
    } catch (error) {
      await failed(error);
      const limited = error instanceof RealtimeRequestError && error.code === "rate_limited";
      return jsonResponse(limited ? 429 : 502, {
        code: "voice_unavailable",
        message: "Voice isn't available right now.",
      });
    }
    callId = call.callId;

    try {
      await this.voiceStore.create({
        id: sessionId,
        callId: call.callId,
        threadId,
        owner: await this.runOwner(req),
        body: body as Record<string, unknown>,
        startedAt,
      });
      const {
        threadId: _thread,
        session: _session,
        safetyIdentifier: _safety,
        mcp: _mcp,
        tools: _tools,
        ...hooks
      } = options;
      const bridge = VoiceBridge.start<Body>({
        ...hooks,
        tools: toolHandlers,
        controller: this.constructor as unknown as VoiceBridgeController<Body>,
        threadId,
        user,
        body,
        call: { realtime: voice.realtime, callId: call.callId },
        sessionId,
        store: this.voiceStore,
        liveRuns: this.voiceLiveRuns(),
        delegate: voice.delegate,
        session,
      });
      return {
        sessionId: bridge.sessionId,
        sdp: call.sdpAnswer,
        threadId,
        delegate: voice.delegate?.name ?? DEFAULT_DELEGATE_NAME,
        endsAt: startedAt + (options.limits?.maxDurationMs ?? 15 * 60_000),
      };
    } catch (error) {
      await failed(error);
      return jsonResponse(500, {
        code: "voice_unavailable",
        message: "Voice isn't available right now.",
      });
    }
  }

  /**
   * `PATCH /<voice route>/:sessionId` (#921): the session's new `body` (the
   * selection, the open page). Delegated turns get it from their next start,
   * and `contextNote` tells the voice when the bridge is in this process.
   */
  async voiceUpdate(
    req: HttpRequest<any, any> = new HttpRequest(),
  ): Promise<{ updated: boolean } | Response> {
    if (!this.voice) return voiceNotEnabled();
    const found = await this.voiceSession(req);
    if (found instanceof Response) return found;
    const parsed = await readJsonBody(req, SMALL_BODY_BYTES);
    if (parsed.error) return invalidRequest(parsed);
    const body = appBody<Body>(parsed.body, []);
    await this.authorizeRequest(req, { route: "stream", threadId: found.threadId, body });
    if (found.endedAt !== undefined) {
      return jsonResponse(409, { code: "voice_ended", message: "This voice session has ended." });
    }
    await this.voiceStore.update(found.id, { body: body as Record<string, unknown> });
    VoiceBridge.get(found.id)?.setBody(body);
    return { updated: true };
  }

  /**
   * `DELETE /<voice route>/:sessionId` (#921): ends the call. On the instance
   * holding the bridge it hangs up and runs `onEnd` before answering; on any
   * other it hangs the call up at the vendor, and the holder's sideband sees
   * the call end.
   */
  async voiceEnd(
    req: HttpRequest<any, any> = new HttpRequest(),
  ): Promise<{ ended: boolean } | Response> {
    const voice = this.voice;
    if (!voice) return voiceNotEnabled();
    const found = await this.voiceSession(req);
    if (found instanceof Response) return found;
    await this.authorizeRequest(req, {
      route: "stream",
      threadId: found.threadId,
      body: found.body as Body,
    });
    if (found.endedAt !== undefined) return { ended: false };
    const bridge = VoiceBridge.get(found.id);
    if (bridge) {
      await bridge.end("hangup");
    } else {
      await voice.realtime.hangup(found.callId);
      await this.voiceStore.update(found.id, { endedAt: Date.now(), endReason: "hangup" });
    }
    return { ended: true };
  }

  /** The session a voice `PATCH` or `DELETE` names, if the caller owns it. */
  private async voiceSession(req: HttpRequest<any, any>): Promise<VoiceSessionRecord | Response> {
    const id = (req.params as Record<string, unknown> | undefined)?.sessionId;
    const record = typeof id === "string" && id ? await this.voiceStore.get(id) : null;
    if (!record) {
      return jsonResponse(404, { code: "voice_not_found", message: "No such voice session." });
    }
    if (record.owner !== null && record.owner !== (await this.runOwner(req))) {
      return notYourRun();
    }
    return record;
  }

  /**
   * `POST /<path>/files` — takes an attachment and answers the handles for it.
   *
   * `fileId` IS STILL IN THE ANSWER AND STILL MEANS THE SAME THING: the
   * provider's id for the file, the thing a `FilePart` carries, unchanged. It
   * has to stay, because it is what makes vision work and what
   * `useChat.uploadFile` already reads; `attachmentId` is added beside it rather
   * than in place of it. The two are not interchangeable, and swapping them
   * would reach the vendor as a file id it has never issued — so
   * `toResponsesInput` rejects a `gemi_att_` prefix in `FilePart.fileId` with a
   * sentence saying so, rather than leaving it to whatever the vendor answers
   * (not measured).
   *
   * `fileId` is absent exactly when the file did not go to the provider, which
   * only happens when the app or the client asked for that. `attachmentId` is
   * absent when there was no scope to file the record under — see
   * `attachmentScope` — and the answer then carries `downgraded: "no_scope"`,
   * which is the only thing separating that case from a controller that chose
   * `"provider"` on purpose. Both answer `destination: "provider"`, because both
   * are true about where the bytes went.
   *
   * ORDER: storage first, then the provider. If the second one fails the request
   * fails either way, so the only question is where the orphan is left, and an
   * orphan in our own bucket is ours to sweep on a schedule we set, while an
   * orphan at the vendor sits under a retention policy that is not ours.
   */
  async upload(req: HttpRequest<any, any> = new HttpRequest()): Promise<UploadResult> {
    const form = await req.rawRequest.formData();
    const sent = form.get("file");
    if (!(sent instanceof Blob)) {
      throw new Error("upload expects a multipart body with a `file` field.");
    }
    // `let`: prepareUpload may keep another file in its place, and everything
    // after it (recordOwner too) reads the one kept.
    let file: Blob = sent;
    let name = sent instanceof File && sent.name ? sent.name : "upload";
    let mimeType = sent.type || "application/octet-stream";

    // The client's `body` option, as one JSON part beside the file (#603), so
    // `authorizeRequest` and `attachmentScope` see here what they see on
    // `stream`. Read off the form already parsed: the request's body is
    // consumed, and an override cannot read it again. A malformed part is
    // refused before anything else runs, as a malformed turn is on `stream`.
    const extraBody = uploadAppBody<Body>(form.get("body"));

    // The client's thread, read here only so an unauthenticated chat has
    // something to scope to. It is the client's own handle — `stream` already
    // takes it on trust for the whole conversation — and it is not the model's:
    // this is a form field on an HTTP request the user's browser made, not a
    // tool argument.
    //
    // It is only passed on if the store knows it. `stream` answers
    // `thread_not_found` for an id it has never seen, and this route must not
    // be looser: an invented id would otherwise be a scope, and an anonymous
    // caller could keep writing to storage by sending a fresh one each time.
    const threadField = form.get("threadId");
    // The field as sent, before the store is asked about it, so a refused
    // caller does not learn whether the thread exists.
    await this.authorizeRequest(req, {
      route: "upload",
      threadId: typeof threadField === "string" && threadField.length > 0 ? threadField : undefined,
      body: extraBody,
    });
    // Before the thread is looked up, the policy is asked, or a byte is kept:
    // a file this route never takes costs nothing past this line.
    const refusal = limitRefusal(await this.attachmentLimits(req), file, name, mimeType);
    if (refusal) {
      throw new LimitedUploadError(refusal.code, refusal.message);
    }

    await this.scopeStore(req, extraBody);
    const threadId =
      typeof threadField === "string" &&
      threadField.length > 0 &&
      (await this.store.loadThread(threadField)) !== null
        ? threadField
        : undefined;

    // Who the provider's copy will belong to (#443): the same key that owns a
    // run this caller starts, so the turn that names the file finds it its own.
    const owner = await this.runOwner(req);
    // How long this upload lives (#1307), on the provider's copy and on ours.
    // Asked before anything is kept, so an answer that is not a retention
    // fails the upload rather than keeping the file for good.
    let lifetime: ReturnType<typeof attachmentLifetime> = null;
    const recordOwner = (fileId: string) =>
      this.fileOwners.record(fileId, {
        owner,
        name,
        mimeType,
        size: file.size,
        createdAt: new Date().toISOString(),
        ...lifetime,
      });

    // The app's own rule about this file and its subject (#836), still before
    // anything is kept or sent.
    const uploadContext: UploadContext<Body> = { body: extraBody, threadId };
    const appRefusal = await this.checkUpload(
      { name, size: file.size, mimeType },
      req,
      uploadContext,
    );
    if (appRefusal) {
      throw new LimitedUploadError(appRefusal.code || "upload_refused", appRefusal.message);
    }

    const prepared = await this.prepareUpload(
      file instanceof File ? file : new File([file], name, { type: mimeType }),
      req,
      uploadContext,
    );
    if (prepared instanceof Blob) {
      file = prepared;
      name = prepared.name || name;
      mimeType = prepared.type || "application/octet-stream";
    } else if (prepared) {
      throw new LimitedUploadError(prepared.code || "upload_refused", prepared.message);
    }

    const policy = await this.attachmentDestination(file as File, req, uploadContext);
    const destination = narrowDestination(policy, form.get("destination"));

    const scope = await this.attachmentScope(req, threadId, { body: extraBody });
    lifetime = attachmentLifetime(
      await this.attachmentRetention(req, { route: "upload", threadId, body: extraBody }),
      this.turnAttachmentMaxAgeMs,
    );

    // The app's policy wanted a copy of these bytes and the request has no
    // subject to file them under. Recorded rather than merely warned about,
    // because the answer has to be able to tell the client that what it is
    // getting is not the policy — see `UploadResult.downgraded`.
    const downgraded = destination !== "provider" && !scope;
    if (downgraded) {
      if (destination === "storage") {
        // Bytes were asked to be kept and there is nobody to keep them for.
        // Storing them anyway files them under a scope every caller shares, and
        // answering nothing is an upload that silently did not happen. Neither
        // is an answer; this is.
        throw new Error(
          'This upload was routed to storage, but `attachmentScope()` returned null for the request, so there is no subject to file the attachment under. Guard the route (`this.agent(Chat).middleware({ upload: "auth" })`), send a `threadId` with the upload, or override `attachmentScope()`.',
        );
      }
      // Policy said `both` and the request has no subject: fall through to the
      // provider alone, which is exactly what this route did before attachments
      // existed. Downgrading rather than throwing is what keeps an
      // unauthenticated chat working across the upgrade — but a downgrade nobody
      // is told about is the failure mode this file keeps arguing against, so it
      // is warned once per process on the server and marked `downgraded` in the
      // answer, so the client can tell this apart from a deliberate
      // provider-only policy.
      warnUnscopedUploadOnce();
    }

    if (destination === "provider" || !scope) {
      // Identical to the pre-attachment behaviour, down to the answer's
      // `fileId` — plus `downgraded` when this path was not the app's choice.
      const fileId = await providerUpload(this.agent.provider, file as File);
      await recordOwner(fileId);
      const answer: UploadResult = {
        fileId,
        name,
        mimeType,
        size: file.size,
        destination: "provider",
      };
      if (downgraded) {
        answer.downgraded = "no_scope";
      }
      return answer;
    }

    const attachmentId = newAttachmentId();
    const objectName = await this.attachmentStorage.put({
      name: attachmentObjectName(attachmentId, name),
      body: file,
      contentType: mimeType,
    });

    const fileId =
      destination === "both" ? await providerUpload(this.agent.provider, file as File) : undefined;
    if (fileId) {
      await recordOwner(fileId);
    }

    const record: Attachment = {
      id: attachmentId,
      scopeKey: scope.key,
      fileId,
      objectName,
      name,
      mimeType,
      size: file.size,
      createdAt: new Date().toISOString(),
      destination,
      ...lifetime,
    };
    await this.attachments.put(scope, record);

    return { fileId, attachmentId, name, mimeType, size: file.size, destination };
  }

  /**
   * The 403 for a turn naming a provider file id that is not this caller's, or
   * `null` when every id may be used (#443). See `fileOwners`.
   *
   * Only `fileId` is checked: an `attachmentId` is resolved under the request's
   * own scope, so another user's is already a not-found (`ScopedAttachments`).
   * An entry carrying the caller's own `attachmentId` beside a foreign `fileId`
   * is refused all the same — the `fileId` is what reaches the provider.
   */
  private async foreignFile(
    files: { fileId?: string }[],
    caller: string | null,
  ): Promise<Response | null> {
    const ids = new Set(
      files.map((file) => file.fileId).filter((id): id is string => typeof id === "string"),
    );
    for (const fileId of ids) {
      const record = await this.fileOwners.get(fileId);
      if (record ? record.owner !== null && record.owner !== caller : this.requireKnownFiles) {
        // The same sentence for a file that is someone else's and, in strict
        // mode, one nobody recorded: which of the two it is would tell a caller
        // probing ids that the id exists.
        return notYourFile();
      }
    }
    return null;
  }

  /**
   * Protected, not private: these exist to be overridden. `onMessage` fires for
   * every completed message, user and assistant alike, and is the intended
   * persistence point for an app that is not using `store`.
   *
   * Once per message, in the transcript's order. The turn's own user message
   * is handed over while the run is still going: on a thread once the store
   * has it, and before the model's answer, so whatever the app keeps beside it
   * is there for a read of the thread during a long run (#806). Every other
   * message is handed over after the run, as before. A run that fails or is
   * stopped after taking the turn in has still reported it.
   *
   * Every hook runs inside the request that started the run, which is held
   * open for them — after the run, and after a client that left — so
   * `ctx.req.ctx().user` is the user who sent the turn. See `hookHoldMs` for
   * how long a hook that does not finish keeps it.
   */
  protected onMessage(message: AgentMessage, ctx: AgentHookContext): void | Promise<void> {
    return this.hooks?.onMessage?.(message, ctx);
  }

  protected onToolCall(
    call: { toolCallId: string; name: string; input: unknown },
    ctx: AgentHookContext,
  ): void | Promise<void> {
    return this.hooks?.onToolCall?.(call, ctx);
  }

  /**
   * Fires once for each tool result on the run's stream (#1062): `ok`,
   * `error`, `denied` (refused, stopped, interrupted) and `running` (a
   * background job started), from the step loop and from a turn that answers
   * a pending call. The place for an audit log of what the tools did.
   *
   * A result a person approved or refused carries `result.approval`: who
   * (the run's subject) and when. This is the server's own copy, so it is
   * trustworthy in stateless mode too, unlike the one the client posts back.
   *
   * `call` is the call the result answers, with its `input` as the model sent
   * it (what `onToolCall` got), for every status: an audit of a refused call
   * can say what was refused without reading the thread (#1079).
   *
   * Top-level calls only: a sub-agent's results are on its nested transcript.
   * A background job settling later is not a result on this stream; read
   * those off the thread, or from the job store.
   */
  protected onToolResult(
    result: ToolResultPart,
    ctx: AgentHookContext,
    call: ToolResultCall,
  ): void | Promise<void> {
    return this.hooks?.onToolResult?.(result, ctx, call);
  }

  /** Fires before the stream ends `awaiting-input` — where to notify whoever
   *  has to approve, if they are not the person watching the stream. */
  protected onAwaitingInput(
    pending: PendingToolCall[],
    ctx: AgentHookContext,
  ): void | Promise<void> {
    return this.hooks?.onAwaitingInput?.(pending, ctx);
  }

  /**
   * What the client is told about a failure: the run's `error` frame, and the
   * result of a tool that threw, which the model reads too and the store
   * keeps. Return the error to send.
   *
   * The default (`redactError` from `gemi/ai`) keeps `code`, `retryable` and
   * `toolCallId` and replaces every message gemi did not write with a fixed
   * sentence for its code: a provider's error body names resources,
   * deployments and request ids, and an exception's text can be a connection
   * string. A tool that throws a `ToolError` keeps its message. The full
   * detail is in `info` (`info.failure` for the run, `info.cause` for a
   * tool), in the log, on `result().error`, and in `onError`, which is handed
   * the unredacted error.
   *
   * Override it to show more, for instance everything in development:
   *
   *     protected redactError(error, info, ctx) {
   *       if (process.env.NODE_ENV === "development") return error;
   *       return super.redactError(error, info, ctx);
   *     }
   *
   * Only the `AgentError` fields of what it returns are sent. One that throws
   * is reported and the default is used instead.
   */
  protected redactError(
    error: AgentError,
    info: ErrorRedactionInfo,
    ctx: AgentHookContext,
  ): AgentError {
    const hook = this.hooks?.redactError;
    if (hook) return hook(error, info, ctx);
    return redactError(error, info);
  }

  /**
   * A failure on the run's stream, unredacted: the provider's own message,
   * and the HTTP `status` and `requestId` and the provider's error
   * `providerType`, `providerCode` and `providerParam` (#1302) when there were
   * any. The client was sent `redactError`'s copy.
   */
  protected onError(error: AgentRunFailure, ctx: AgentHookContext): void | Promise<void> {
    return this.hooks?.onError?.(error, ctx);
  }

  /**
   * A model call of the run (or of a sub-run) failed and is about to be asked
   * again (#1192): the attempt, the unredacted error with its HTTP `status`
   * and `requestId`, the wait before the next attempt and the time spent so
   * far, with the run's `runId`, `agent` and `step`. Called before the wait,
   * not awaited, and a hook that throws is logged and ignored. The client is
   * sent a `retry` frame with the error code only.
   */
  protected onProviderRetry(info: AgentProviderRetry, ctx: AgentHookContext): void | Promise<void> {
    return this.hooks?.onProviderRetry?.(info, ctx);
  }

  protected onStreamComplete(
    result: AgentRunResult<ToolShapesOf<A["tools"]>, any>,
    ctx: AgentHookContext,
  ): void | Promise<void> {
    return this.hooks?.onStreamComplete?.(result, ctx);
  }

  /**
   * WHAT HAPPENS WHEN A HOOK THROWS: it is reported and the run carries on.
   *
   * The alternative is to fail the run, and that trade is not close. These
   * hooks are an app's persistence and notification points; the run is a model
   * call the user has already been charged for and whose tools may already have
   * charged a card. Letting a failed `INSERT` in `onMessage` abort a generation
   * mid-sentence loses the answer as well as the row, and the user cannot
   * retry into a better outcome. So the answer survives and the failure is
   * logged.
   *
   * It is logged rather than routed to `onError`: `onError` is itself a hook,
   * and a hook that throws inside the handler for hooks that throw is a loop.
   * Override this to send it somewhere with a pager attached.
   */
  protected reportHookFailure(error: unknown): void {
    const hook = this.hooks?.reportHookFailure;
    if (hook) {
      // The reporter for failed hooks is a hook too: one that throws falls
      // back to the log rather than becoming an unhandled rejection.
      try {
        return hook(error);
      } catch (reportError) {
        console.error("[gemi/ai] reportHookFailure hook failed", reportError);
      }
    }
    console.error("[gemi/ai] agent controller hook failed", error);
  }

  private async dispatchEvent(event: AgentStreamEvent, ctx: AgentHookContext): Promise<void> {
    switch (event.type) {
      case "tool-call":
        // Skipped while the arguments are still streaming: a hook that fires
        // per token would fire with a half-parsed input, which is worse than
        // firing late. And skipped for a re-sent frame, which carries a parked
        // sub-run's record on a call this hook has already seen — once per call
        // is the contract, and a run that re-parks would otherwise fire it for
        // a call some earlier run made.
        if (!event.part.partial && !event.resent) {
          await this.onToolCall(
            {
              toolCallId: event.part.toolCallId,
              name: String(event.part.name),
              input: event.part.input,
            },
            ctx,
          );
        }
        return;
      case "tool-result": {
        const result = event.part as ToolResultPart;
        await this.onToolResult(result, ctx, {
          toolCallId: result.toolCallId,
          name: String(result.name),
          input: toolCallInputOf(result),
        });
        return;
      }
      case "awaiting-input":
        await this.onAwaitingInput(event.pending as PendingToolCall[], ctx);
        return;
      case "error":
        // The frame carries the redacted copy; the hook is server-side and
        // gets what it was made from.
        await this.onError(unredactedError(event.error), ctx);
        return;
      default:
        return;
    }
  }

  /**
   * The thread as a client should see it: the store's history, with any
   * assistant message a dead run left unfinished marked `interrupted` (#617).
   *
   * For the app's own route that hands a thread to `useChat` (or a native
   * session) as its initial messages. A message whose run is still going here
   * is left as it is, still being written, so the client attaches to it. `null`
   * for a thread the store does not have, as `loadThread` answers.
   *
   * It does not write: the next turn on the thread settles the same messages
   * the same way and stores them then, under the thread's lock.
   *
   * It does not throw for what the thread holds (#1476). A message or part
   * this version can't use (no role, an unknown part type, a malformed part)
   * is left out, a tool call a crash left without its result gets an
   * `interrupted` one, and a thread that can't be settled is answered as
   * stored; each is logged once (`Log.warning`). A store or run registry
   * (`isRunLive`) that can't be reached still throws.
   *
   * Typed by the controller's agent (#1100), as `useChat`'s `initialMessages`
   * for the route is, so the result goes there with no cast. A controller that
   * picks its agent per request is typed by the widest one, `A`.
   */
  async readThread(
    threadId: string,
    options: { scope?: string | null } = {},
  ): Promise<ThreadMessage<A>[] | null> {
    // `scope`: the thread's store scope (#1177), as `storeScope()` answers it.
    const store =
      options.scope === null || options.scope === undefined
        ? this.store
        : scopedStore(this.store, options.scope);
    const history = await store.loadThread(threadId);
    if (!history) return null;
    // Never throws for what the thread holds (#1476): a page that shows a
    // thread must not fail because one message in it can't be used. What
    // can't be is left out by `settleThread`, and a thread that can't be
    // settled at all is answered as stored, less those messages.
    // A run registry that can't be reached (`isRunLive` throwing) is not
    // something the thread holds: that still throws, as a store that can't be
    // reached does, rather than every live run reading as interrupted.
    let messages: AgentMessage[];
    try {
      messages = (await this.settleThread(threadId, history, { write: false })).messages;
    } catch (err) {
      if (isInfraFailure(err)) throw unwrapInfraFailure(err);
      warnThreadOnce(threadId, "couldn't be settled; answered as stored", [
        err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      ]);
      messages = repairThread(history).messages;
    }
    // The store is not typed per agent; these are this agent's messages.
    return messages as ThreadMessage<A>[];
  }

  /**
   * Whether the run that was writing a message is still going, so the message
   * is in progress rather than interrupted.
   *
   * The default asks this process's `liveRuns`, which is the whole answer on a
   * single instance: a run lives in the process that started it, and a run
   * that is not there died with an earlier one. A finished run still within
   * `ttlMs` counts as live, since its final write may not have landed yet.
   *
   * Behind several instances it is not the whole answer. A run on another
   * instance is not in this map, so its message reads as interrupted here
   * until that run's own writes replace it. Knowing better needs a lasting
   * record of running runs (#459); override this to consult one.
   */
  protected isRunLive(runId: string, threadId: string): boolean | Promise<boolean> {
    void threadId;
    return this.liveRuns.get(runId) !== null;
  }

  private async settleThread(
    threadId: string,
    history: AgentMessage[],
    { write }: { write: boolean },
  ): Promise<{ messages: AgentMessage[]; jobs: AgentJobRecord[] }> {
    // A failure to ask is marked, so `readThread` tells it from a fault in
    // the thread and lets it through (#1476).
    const isLive = async (runId: string) => {
      try {
        return await this.isRunLive(runId, threadId);
      } catch (err) {
        throw markInfraFailure(err);
      }
    };
    // What the store holds that this version can't use is left out first
    // (#1476), so a message of an older shape or an unknown part neither
    // fails the read nor reaches the provider. Not written back: the store
    // keeps what it had, and a message repair changed is left out of the
    // settled ones written below, so its dropped parts are not lost for good
    // (a newer version that wrote them can still read them after a rollback).
    const repaired = repairThread(history);
    if (repaired.repairs.length > 0) {
      warnThreadOnce(threadId, "left out what it can't use", repaired.repairs);
    }
    const interrupted = await settleInterrupted(repaired.messages, isLive);
    let messages = interrupted.messages;
    let jobs: AgentJobRecord[] = [];
    const settled = new Map(interrupted.settled.map((message) => [message.id, message]));

    // Background jobs (#461): each `running` tool result gets its job's
    // current state, and the ones that settled are written back with the
    // rest. A job store that cannot be read leaves the results `running`,
    // which is what the model saw last time, rather than failing the turn.
    if (hasRunningResult(messages) || write) {
      try {
        const overlaid = await overlayJobs(messages, {
          threadId,
          store: AgentJobs.store,
          isRunLive: isLive,
          outputSchemaFor: (name) => this.toolNamed(name)?.outputSchema,
          modelOutputFor: (name, output) =>
            modelOutputOf(this.toolNamed(name), output, (err) => this.reportHookFailure(err)),
          scan: this.jobsBlockMax(),
        });
        messages = overlaid.messages;
        jobs = overlaid.jobs;
        for (const message of overlaid.settled) settled.set(message.id, message);
        if (write && overlaid.orphans.length > 0) {
          await markOrphans(AgentJobs.store, overlaid.orphans, (err) =>
            this.reportHookFailure(err),
          );
          const orphans = new Set(overlaid.orphans.map((record) => record.id));
          jobs = jobs.map((record) =>
            orphans.has(record.id) ? { ...record, orphaned: true as const } : record,
          );
        }
      } catch (err) {
        this.reportHookFailure(err);
      }
    }

    for (const id of repaired.altered) settled.delete(id);
    if (write && settled.size > 0) {
      try {
        await this.store.appendMessages(threadId, [...settled.values()]);
      } catch (err) {
        // The run still gets the settled history. The store keeps the
        // unfinished copy, and the next turn settles it the same way again.
        this.reportHookFailure(err);
      }
    }
    return { messages, jobs };
  }

  /** The agent's `jobs.contextBlock.max`, or 0 for no block. */
  private jobsBlockMax(): number {
    const block = (this.agent as { jobs?: { contextBlock?: { max?: number } | false } }).jobs
      ?.contextBlock;
    if (block === false) return 0;
    return block?.max ?? DEFAULT_JOBS_CONTEXT_MAX;
  }

  private jobsBlock(jobs: AgentJobRecord[]): string | null {
    return renderJobsBlock(jobs, this.jobsBlockMax());
  }

  /** A tool's output schema, by name, for checking a background job's output. */
  private toolNamed(name: string): ToolLike | undefined {
    const visit = (entries: readonly unknown[]): ToolLike | undefined => {
      for (const entry of entries) {
        const tool = entry as ToolLike & { tools?: unknown[] };
        if (Array.isArray(tool.tools)) {
          const found = visit(tool.tools);
          if (found) return found;
        } else if (tool.name === name) {
          return tool;
        }
      }
      return undefined;
    };
    return visit((this.agent as { tools?: readonly unknown[] }).tools ?? []);
  }

  /**
   * Feeds the run's frames to its journal as they are emitted.
   *
   * A subscriber of its own on `run.frames()` rather than a ride on the
   * `onEvent` chain: that chain waits for the app's hooks, and a slow
   * `onToolCall` must not be what decides whether a tool call was stored
   * before the process died. `frames()` is a read of the run's own buffer, the
   * one `toResponse` already reads beside `liveRuns`, so a third reader costs a
   * cursor and nothing else.
   */
  private follow(run: AgentRun, journal: TurnJournal): void {
    void (async () => {
      try {
        for await (const frame of run.frames()) journal.frame(frame);
      } catch (err) {
        this.reportHookFailure(err);
      }
    })();
  }

  /**
   * Runs after the stream is over, whether or not anyone was still watching it.
   *
   * The messages come from `result()` rather than from the event stream because
   * assembling a message out of deltas is the agent's job and doing it twice is
   * how the two copies drift. It also means a stopped run persists the same way
   * a finished one does: `stop()` finalizes the transcript, so by the time this
   * resolves there is a valid history to store.
   *
   * `stored` settles when the transcript is in the store, not when the app is
   * done with it. The next turn on this thread waits on that (see
   * `withThread`), and the hooks are the app's: an `onMessage` that writes to
   * something slow would make every later turn wait for it, once per message
   * of the old run, and one that never settles — which `safely` cannot catch —
   * would hold the thread, and every turn queued on it, behind an open
   * connection each. So the hooks run on after it on their own, reported the
   * same way.
   *
   * `hooks` settles once they have too, and every event-stream hook the run
   * led to (`eventHooks`), or after `hookHoldMs` of them, and is what the
   * request that started the run is held open for. Separate from
   * `stored` for the reason above, and it has to exist from the start: by the
   * time the hooks are called the run has settled, and the request with it,
   * unless something was already holding it. Neither rejects.
   */
  private persistRun(
    run: AgentRun,
    ctx: AgentHookContext,
    eventHooks: Promise<void>,
    journal: TurnJournal | null = null,
    early: EarlyTurn = { id: null, notified: Promise.resolve() },
    afterTurn: (() => Promise<void>) | null = null,
  ): { stored: Promise<void>; hooks: Promise<void> } {
    // Last, after every hook, on both paths: `onStreamComplete` (or `onError`)
    // may still read what the turn made.
    const thenAfterTurn = (hooks: Promise<void>) =>
      afterTurn ? hooks.then(() => this.safely(afterTurn)) : hooks;
    // Assigned before `stored` settles, on every path, so `hooks` below reads
    // the chain this run actually started.
    let notified: Promise<void> = Promise.resolve();

    const stored = (async () => {
      let result: AgentRunResult<ToolShapes, unknown>;
      try {
        result = await run.result();
      } catch (err) {
        // What was written while it ran stays: it is the most the store can
        // know about a run that did not settle, and the next read marks it
        // interrupted once the run is gone.
        journal?.close();
        await journal?.settled();
        // After the turn's own `onMessage`, if the run got that far: the hooks
        // keep their order on every path.
        notified = thenAfterTurn(
          early.notified.then(() =>
            this.safely(() =>
              this.onError(
                {
                  code: "unknown",
                  message: err instanceof Error ? err.message : String(err),
                  retryable: false,
                },
                ctx,
              ),
            ),
          ),
        );
        return;
      }

      // A finished answer with nothing in it is not stored or handed to the
      // hooks (#1466); the in-progress copy the journal wrote is removed below.
      const all = result.messages as AgentMessage[];
      const messages = all.filter((message) => !isEmptyAnswer(message));
      const empty = all.filter(isEmptyAnswer).map((message) => message.id);

      // The writes made while it ran land first, then the transcript whole: the
      // same messages under the same ids, now final, so this replaces every
      // in-progress copy rather than adding to them.
      journal?.close(all);
      await journal?.settled();

      if (ctx.threadId && messages.length > 0) {
        try {
          await this.store.appendMessages(ctx.threadId, messages);
        } catch (err) {
          this.reportHookFailure(err);
        }
      }
      if (ctx.threadId && empty.length > 0 && journal && this.store.removeMessages) {
        try {
          await this.store.removeMessages(ctx.threadId, empty);
        } catch (err) {
          this.reportHookFailure(err);
        }
      }

      notified = thenAfterTurn(this.notifyRun(result, messages, ctx, early));
    })();

    // The bound starts once the run has settled, not with the run: a long run
    // is not a hung hook. `eventHooks` is in it because the event-stream hooks
    // are chained (see `MemoryLiveRuns.register`): an `onAwaitingInput` queued
    // behind a slow `onToolCall` is called after the run, and after every hook
    // above, and has nothing else to hold the request for it.
    const hooks = stored.then(() =>
      within(
        Promise.all([notified, eventHooks]).then(() => {}),
        this.hookHoldMs,
      ),
    );
    return { stored, hooks };
  }

  /** The hooks on a finished run, in order. Never rejects: see `safely`. */
  private async notifyRun(
    result: AgentRunResult<ToolShapes, unknown>,
    messages: AgentMessage[],
    ctx: AgentHookContext,
    early: EarlyTurn,
  ): Promise<void> {
    // The turn's message was handed to `onMessage` while the run went. It
    // comes before every message the run made after it, so waiting for it
    // here keeps the hook's order the transcript's.
    await early.notified;
    for (const message of messages) {
      if (message.id === early.id) continue;
      await this.safely(() => this.onMessage(message, ctx));
    }

    await this.safely(() => this.onStreamComplete(result as any, ctx));
  }

  private async safely(fn: () => void | Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.reportHookFailure(err);
    }
  }
}

/**
 * The turn's user message, as far as the app's `onMessage` has heard of it
 * (#806).
 *
 * The turn's message is the one thing a run stores that the app usually wants
 * to tag from the request: where it was sent from, whether the app sent it on
 * the user's behalf. Called after the run with everything else, those tags
 * were missing for the whole of a long run, to a reload or a second tab, while
 * the store already held the message. So it is called as soon as the journal
 * has written it, and `notifyRun` skips it by `id`: once per message, as
 * before, and in the same order.
 */
/** What the controller reads off one of its agent's tools by name. */
type ToolLike = {
  name?: string;
  outputSchema?: Schema<any>;
  toModel?: (output: any) => unknown;
};

type EarlyTurn = {
  /** The turn message's id, once the run has reported it. */
  id: string | null;
  /** Settles once its `onMessage` has. Never rejects. */
  notified: Promise<void>;
};

// --- request plumbing ----------------------------------------------------

/**
 * The keys of the turn envelope itself, which `useChat` puts in the same JSON
 * object as an app's `body`.
 *
 * Listed so `appBody` can take them back out. Sharing one object was the right
 * wire choice — a nested `body` field would be a second envelope for every
 * client, including the Swift and Kotlin ones — but it does mean the app's
 * fields and the framework's are mixed together on arrival, and handing an app
 * `turn` and `messages` would invite reading them. They are this module's to
 * change; an app that depended on their shape would break on a release that
 * never mentioned them.
 */
const ENVELOPE_KEYS = ["turn", "clientRunId", "threadId", "messages", "regenerate", "ifBusy"] as const;

/**
 * The turn's own fields, which `toClientTurn` reads off the top level when the
 * body carries no `turn` object. Reserved in that form and only that form —
 * with an envelope present, a top-level `text` is the app's.
 */
const BARE_TURN_KEYS = ["text", "files", "toolResults"] as const;

/**
 * An app's own fields, out of the parsed turn body.
 *
 * A fresh object rather than a `delete` on the parsed one. Nothing reads the
 * body after this today — `turn`, `threadId`, `clientRunId` and `messages` are
 * all pulled out above — so this is not load-bearing and no test pins it. It is
 * how a helper that takes a parsed body should behave regardless: the next
 * reader to move a line above this one should not have to know that the body
 * was quietly hollowed out.
 */
function appBody<Body extends object>(
  body: Record<string, any>,
  reserved: readonly string[] = hasTurnEnvelope(body)
    ? ENVELOPE_KEYS
    : [...ENVELOPE_KEYS, ...BARE_TURN_KEYS],
): Body {
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (reserved.includes(key)) continue;
    // `JSON.parse` produces `__proto__` as an own property, and `Object.entries`
    // hands it over like any other. Assigning it with `[]` goes through
    // `Object.prototype`'s setter and changes the prototype of the object an app
    // is about to read — from a value the client chose. `defineProperty` writes
    // the key itself, which is what "the fields the client sent" means.
    Object.defineProperty(extra, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return extra as Body;
}

/**
 * The app's fields from an upload's `body` form part — the JSON of
 * `useChat`'s `body` option — in the shape `stream` hands out.
 *
 * One JSON part rather than a form field per key: a form field is a string, so
 * `{ count: 3 }` would arrive as `"3"` and `Body` would lie on this route and
 * not the other. A missing part is `{}`, as a turn with no app fields is.
 *
 * Only the envelope's four names are taken back out, not the bare-turn ones:
 * `useChat` always sends a `turn` envelope, so on `stream` an app's `text` is
 * the app's, and it has to be here as well.
 *
 * Anything else — a file where the JSON should be, JSON that does not parse,
 * JSON that is not an object — is a 400, not `{}`. Read as empty, the scope
 * would quietly resolve to `null` and the upload downgrade, and the reason
 * would be a missing page rather than a broken client.
 */
function uploadAppBody<Body extends object>(part: FormDataEntryValue | null): Body {
  if (part === null) {
    return {} as Body;
  }
  let parsed: unknown;
  if (typeof part === "string") {
    try {
      parsed = JSON.parse(part);
    } catch {
      throw new InvalidUploadError("The upload's `body` field is not valid JSON.");
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidUploadError("The upload's `body` field must be a JSON object.");
  }
  return appBody<Body>(parsed as Record<string, any>, ENVELOPE_KEYS);
}

/**
 * A 400 from `upload`, which answers `UploadResult` and so rejects by throwing.
 * The payload is the shape `stream`'s own 400s have, so a client reads both the
 * same way.
 */
class InvalidUploadError extends RequestBreakerError {
  constructor(message: string) {
    super(message);
    this.name = "InvalidUploadError";
    this.payload = {
      api: { status: 400, data: { error: { code: "invalid_request", message } } },
      view: {},
    };
  }
}

/**
 * The provider's upload, with a refusal of THE FILE answered as the client's
 * problem rather than the server's.
 *
 * A vendor that will not take a file answers 4xx, and before this that left
 * `upload` as an unhandled `ProviderHttpError`: a 500 that tells the person
 * attaching the file nothing about the file. MEASURED on Azure (#682,
 * 2026-10-01): with `purpose: "user_data"` a `.docx` was refused with `400
 * Unsupported extension: .docx. Supported extensions: .txt, .md, .pdf, …`; with
 * `assistants` the `.docx` is accepted (and read in a turn), and an `.exe` is
 * refused with `400 Invalid extension exe. Supported formats: "c", "cpp", …`.
 * Either sentence is exactly what the person needs to read, so it is passed
 * through as the message.
 *
 * Only the statuses that are about the request body: 400, 413, 415 and 422. A
 * 401/403 is our key, a 429/5xx is the vendor's day, and both stay server
 * errors — a person cannot fix either by picking another file.
 */
async function providerUpload(provider: { upload(file: File): Promise<string> }, file: File) {
  try {
    return await provider.upload(file);
  } catch (error) {
    if (error instanceof ProviderHttpError && REJECTED_FILE_STATUSES.has(error.status)) {
      throw new RejectedUploadError(normalizeProviderError(error).message);
    }
    throw error;
  }
}

const REJECTED_FILE_STATUSES = new Set([400, 413, 415, 422]);

/** A 422 from `upload` for a file outside `attachmentLimits`, or one
 *  `checkUpload` refused. */
class LimitedUploadError extends RequestBreakerError {
  constructor(code: string, message: string) {
    super(message);
    this.name = "LimitedUploadError";
    this.payload = {
      api: { status: 422, data: { error: { code, message } } },
      view: {},
    };
  }
}

/** Why `file` is outside `limits`, or `null` when it is not. Exported for the
 *  tests; the route is the only caller. */
export function limitRefusal(
  limits: AttachmentLimits | null | undefined,
  file: Blob,
  name: string,
  mimeType: string,
): { code: "file_too_large" | "unsupported_file_type"; message: string } | null {
  if (!limits) return null;
  const { maxBytes, accept } = limits;
  if (typeof maxBytes === "number" && file.size > maxBytes) {
    return {
      code: "file_too_large",
      message: `${JSON.stringify(name)} is ${formatBytes(file.size)}; the limit is ${formatBytes(maxBytes)}.`,
    };
  }
  if (
    accept &&
    accept.length > 0 &&
    !accept.some((entry) => acceptMatches(entry, name, mimeType))
  ) {
    return {
      code: "unsupported_file_type",
      message: `${JSON.stringify(name)} is not a type this chat accepts. Accepted: ${accept.join(", ")}.`,
    };
  }
  return null;
}

function acceptMatches(entry: string, name: string, mimeType: string): boolean {
  const rule = entry.trim().toLowerCase();
  if (!rule) return false;
  if (rule.startsWith(".")) return name.toLowerCase().endsWith(rule);
  const type = mimeType.toLowerCase().split(";")[0]!.trim();
  if (rule.endsWith("/*")) return type.startsWith(rule.slice(0, -1));
  return type === rule;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${Math.round(value * 10) / 10} ${units[unit]}`;
}

/**
 * A 422 from `upload`: the provider would not take this file. `code` is
 * `unsupported_file_type` when the vendor said the type was the problem (an
 * extension or format allow-list) and `file_rejected` otherwise, so
 * a composer can mark the one chip without parsing English. Same payload shape
 * as `InvalidUploadError`.
 */
class RejectedUploadError extends RequestBreakerError {
  constructor(message: string) {
    super(message);
    this.name = "RejectedUploadError";
    const code =
      /(unsupported|invalid) (extension|file type|format|mime)|supported (extensions|formats?)/i.test(
        message,
      )
        ? "unsupported_file_type"
        : "file_rejected";
    this.payload = {
      api: { status: 422, data: { error: { code, message } } },
      view: {},
    };
  }
}

/**
 * A body, or the reason there is not one.
 *
 * Deliberately one shape with an optional `error` rather than a discriminated
 * union on `ok`: this package compiles with `strict: false`, and without
 * `strictNullChecks` TypeScript will not narrow a union by a boolean
 * discriminant — `if (!parsed.ok)` leaves `parsed.message` an error. A field
 * that is either set or not needs no narrowing to read.
 */
type ParsedBody = {
  body: Record<string, any>;
  error?: string;
  /** Which HTTP error the rejection is. A missing one is the 400. */
  status?: number;
  code?: string;
};

/**
 * The body, as JSON — or a reason it is not.
 *
 * Read off the raw request rather than through `req.input()`: that path also
 * accepts `+json` types and answers its failures as a thrown refusal, while
 * these routes are held to `application/json` alone (below) and answer with
 * a `{ code, message }` body of their own.
 *
 * Matching the type by prefix is not the same as ignoring it. A body that
 * arrives as anything other than `application/json` is a 415, and the reason
 * is not tidiness: a cross-site `<form enctype="text/plain">` can be made to
 * concatenate its one field into valid JSON, and a JSON parser that reads
 * whatever it is handed turns that form into a turn on someone else's
 * conversation. Insisting on `application/json` is what makes these routes
 * non-simple requests — the browser will not send one cross-origin without a
 * preflight — and that holds whether or not the app's cookies are `SameSite`
 * and whether or not `CSRFMiddleware` is mounted. Only a request that carries a
 * body is held to this; a bodiless POST has no type to check and stays `{}`.
 *
 * The three cases are kept apart deliberately. NO body is a real request — a
 * reattach, or a turn that just lets the model continue — and reads as `{}`. A
 * body that will not parse, or that parses to something other than an object,
 * is a failed request and has to say so: folding it into `{}` made a truncated
 * proxy response or a mis-serialized client indistinguishable from an empty
 * turn, so `stream` billed a model call with no history and no turn and threw
 * the user's actual message away. That presents as the model hallucinating
 * rather than as an error, which is the expensive way to debug it. Pre-flight
 * failures stay ordinary HTTP errors and never reach the event stream.
 *
 * An array counts as malformed even though `typeof [] === "object"`: nothing
 * downstream reads a positional body, so `[1,2,3]` could only ever have run as
 * an empty turn.
 */
async function readJsonBody(req: HttpRequest<any, any>, maxBytes: number): Promise<ParsedBody> {
  const raw = req?.rawRequest;
  if (!raw || raw.method === "GET" || raw.method === "HEAD" || !raw.body) {
    return { body: {} };
  }

  if (!isJsonContentType(raw.headers.get("Content-Type"))) {
    // Before the body is read: nothing in a body about to be refused is worth
    // the bytes, and the refusal must not depend on what they were.
    return {
      body: {},
      status: 415,
      code: "unsupported_media_type",
      error: "The request body must be sent as application/json.",
    };
  }

  // Before a byte is read when the client declared its length, and while
  // reading when it did not (#444).
  const declared = Number(raw.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return bodyTooLarge(maxBytes);
  }

  let text: string;
  try {
    const read = await readCapped(raw, maxBytes);
    if (read === null) {
      return bodyTooLarge(maxBytes);
    }
    text = read;
  } catch {
    // A body that stopped arriving mid-flight. Same class of failure as one
    // that arrived truncated, and the same answer.
    return { body: {}, error: "The request body could not be read." };
  }

  if (!text.trim()) {
    return { body: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { body: {}, error: "The request body is not valid JSON." };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { body: {}, error: "The request body must be a JSON object." };
  }

  return { body: parsed as Record<string, any> };
}

/**
 * Media types compare case-insensitively and may carry parameters, so the
 * comparison is on the lowercased type with its parameters cut off, and
 * `Application/JSON; charset=utf-8` passes. It is an equality on that type
 * rather than a prefix, so `application/json-seq` and the other types that
 * merely begin with those bytes do not. None of the three types a browser will
 * send without a preflight — `text/plain`, `application/x-www-form-urlencoded`,
 * `multipart/form-data` — does either, and neither does no type at all, which
 * is what a hand-written `fetch` with a string body and no header ends up
 * sending as `text/plain`.
 */
function isJsonContentType(value: string | null): boolean {
  return mediaType(value) === "application/json";
}

/**
 * The body as text, or `null` once more than `maxBytes` of it has arrived, at
 * which point the rest is not read. A limit that is not finite reads it all.
 */
async function readCapped(raw: Request, maxBytes: number): Promise<string | null> {
  if (!Number.isFinite(maxBytes) || !raw.body) {
    return await raw.text();
  }
  const reader = raw.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(noop);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function bodyTooLarge(maxBytes: number): ParsedBody {
  return {
    body: {},
    status: 413,
    code: "body_too_large",
    error: `The request body is larger than this agent accepts (${maxBytes} bytes).`,
  };
}

/**
 * A refusal for one of #444's limits: the `{ kind, message, status }` every
 * refusal has (#686), plus the `code` the agent routes' own errors carry, so a
 * client can tell the limits apart without reading the message.
 */
function limitResponse(status: number, code: string, message: string): Response {
  return jsonResponse(status, {
    ...refusal(refusalKindForStatus(status), message, status),
    code,
  });
}

function invalidRequest(parsed: ParsedBody): Response {
  if (parsed.status === 413) {
    return limitResponse(413, parsed.code ?? "body_too_large", parsed.error ?? "");
  }
  return jsonResponse(parsed.status ?? 400, {
    code: parsed.code ?? "invalid_request",
    message: parsed.error,
  });
}

/**
 * Whether the turn arrived in a `turn` object of its own, rather than spread
 * across the top level of the body.
 *
 * Both forms are accepted, and which one it is decides what belongs to the app:
 * a top-level `text` is the user's message in the bare form and an app's own
 * field in the enveloped one. `toClientTurn` and `appBody` have to agree about
 * that, so they ask the same question here rather than each testing it.
 */
function hasTurnEnvelope(body: Record<string, any>): boolean {
  return Boolean(body.turn) && typeof body.turn === "object";
}

/**
 * The client's turn, accepting both `{ turn: {...} }` and the flattened
 * `{ text, files, toolResults }` — the second is what a hand-written `fetch`
 * writes, and refusing it buys nothing.
 *
 * `turn` is `undefined` for an empty turn, which is a real request:
 * reattaching to a conversation and letting the model continue is a turn with
 * nothing in it. `error` is a turn that is refused with a 400 before anything
 * runs — see `toTurnFiles`.
 */
function toClientTurn(body: Record<string, any>): { turn?: ClientTurn; error?: string } {
  const source = hasTurnEnvelope(body) ? body.turn : body;
  const turn: ClientTurn = {};
  if (typeof source.text === "string") {
    turn.text = source.text;
  }
  if (Array.isArray(source.files)) {
    const files = toTurnFiles(source.files);
    if (typeof files === "string") {
      return { error: files };
    }
    turn.files = files;
  }
  if (Array.isArray(source.toolResults)) {
    turn.toolResults = source.toolResults;
  }
  if (Object.keys(turn).length === 0) return {};
  // Envelope only: in the bare form the top level is shared with the app's own
  // fields, and an app that already sends a `localId` of its own would lose it
  // to the turn. `null` and `""` read as absent, as they do for `files`.
  if (
    source === body.turn &&
    source.localId !== undefined &&
    source.localId !== null &&
    source.localId !== ""
  ) {
    const { localId } = source;
    if (typeof localId !== "string") return { error: "turn.localId must be a string." };
    // Echoed back on the stream and nothing else, so the only thing to bound
    // is what one frame carries.
    if (localId.length > MAX_LOCAL_ID_LENGTH) {
      return { error: `turn.localId is longer than ${MAX_LOCAL_ID_LENGTH} characters.` };
    }
    turn.localId = localId;
  }
  return { turn };
}

/** How long `turn.localId` may be. Comfortably above `local_<uuid>`. */
const MAX_LOCAL_ID_LENGTH = 200;

/**
 * `turn.files`, checked field by field, or the sentence refusing it.
 *
 * REFUSED, NOT FILTERED. Every entry becomes a `FilePart` in a user message,
 * and on a thread that message is stored before the provider sees it. An entry
 * the request builder cannot send — no id at all, or a gemi id in `fileId` —
 * then throws from `toResponsesInput` on this turn and on every turn after it,
 * because every later turn re-sends the history: one bad upload bricks the
 * thread. Dropping the entry instead is quieter and worse — the model answers
 * about a file it was never given, with nothing saying so. A 400 here is the
 * one place the client can still do something about it.
 *
 * Scoping is what makes a foreign `attachmentId` harmless (`ScopedAttachments`
 * answers the same not-found for another tenant's id as for an invented one),
 * so the id is not signed or looked up here. What this checks is the shape a
 * crash would come from: strings where strings go, the prefix on
 * `attachmentId`, at least one id. Unknown fields are dropped rather than
 * refused, since `attach()` answers more than a `FilePart` holds (`downgraded`)
 * and passing its answer on whole is the documented use. `null` and `""` read
 * as absent, for every field: `null` is what a serializer that writes
 * `undefined` as `null` means, and `""` is what a form field left blank sends.
 * Neither can be an id, so refusing `attachmentId: ""` for its prefix would
 * turn a blank into an error the entry's `fileId` does not deserve.
 */
function toTurnFiles(raw: unknown[]): NonNullable<ClientTurn["files"]> | string {
  const files: NonNullable<ClientTurn["files"]> = [];
  for (const [index, entry] of raw.entries()) {
    const where = `turn.files[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return `${where} must be an object.`;
    }
    const fields: Record<string, string> = {};
    for (const key of ["fileId", "attachmentId", "name", "mimeType"] as const) {
      const value = (entry as Record<string, unknown>)[key];
      if (value === undefined || value === null || value === "") continue;
      if (typeof value !== "string") {
        return `${where}.${key} must be a string.`;
      }
      fields[key] = value;
    }
    const { fileId, attachmentId, name, mimeType } = fields;
    if (fileId?.startsWith(ATTACHMENT_ID_PREFIX)) {
      return `${where}.fileId holds a gemi attachment id (${fileId}). \`fileId\` is the provider's id from the upload response; put this one in \`attachmentId\`.`;
    }
    if (attachmentId !== undefined && !attachmentId.startsWith(ATTACHMENT_ID_PREFIX)) {
      return `${where}.attachmentId is not a gemi attachment id: it must start with "${ATTACHMENT_ID_PREFIX}".`;
    }
    if (!fileId && !attachmentId) {
      return `${where} has neither a \`fileId\` nor an \`attachmentId\`. Send the ids the upload response answered.`;
    }
    files.push({
      ...(fileId ? { fileId } : {}),
      ...(attachmentId ? { attachmentId } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
    });
  }
  return files;
}

/**
 * Where to resume from, or `undefined` for "wherever you still can".
 *
 * An explicit `from` wins, because a client that tracked its own position knows
 * something the transport does not. Otherwise `Last-Event-ID` — the browser
 * sends it on its own when an `EventSource` reconnects, and the frames put
 * `seq` in `id:` precisely so that header is already the right question. It
 * names the last event *received*, so the resume point is one past it.
 *
 * With neither, the answer is `undefined` and NOT 0. A client reattaching on
 * mount is a fresh POST from a page that has just loaded: no `Last-Event-ID`,
 * and no cursor of its own, because the only handle it was given is the
 * `threadId`. Reading that as "resume from frame 0" asked `replay` for a frame
 * every run longer than `maxFrames` has already evicted, so the mount-time
 * reattach — the one case `/attach` exists for — 410'd on exactly the long runs
 * it was meant to rescue, and the documented remedy of reloading the thread
 * does not help because the store is only written at run end. `undefined` means
 * the tail, which is all such a client can use anyway.
 */
function resolveCursor(req: HttpRequest<any, any>, body: Record<string, any>): number | undefined {
  if (typeof body.from === "number" && Number.isFinite(body.from)) {
    return Math.max(0, Math.floor(body.from));
  }
  // `cursor` is what `useChat` actually sends, and it counts the other way:
  // `from` is the frame to resume AT, `cursor` the last frame the client
  // APPLIED — the same convention as `Last-Event-ID`, and the same `+ 1`. A
  // client that has applied nothing sends -1, which is not a position but the
  // absence of one, so it falls through to the tail rather than asking for
  // frame 0 and 410ing on precisely the long runs `/attach` exists to rescue.
  if (typeof body.cursor === "number" && Number.isFinite(body.cursor)) {
    const applied = Math.floor(body.cursor);
    if (applied >= 0) {
      return applied + 1;
    }
    return undefined;
  }
  const header = req?.rawRequest?.headers?.get("Last-Event-ID");
  if (header) {
    const seq = Number.parseInt(header, 10);
    if (Number.isFinite(seq)) {
      return Math.max(0, seq + 1);
    }
  }
  return undefined;
}

function searchParam(req: HttpRequest<any, any>, key: string): string | undefined {
  const value = req?.search?.get(key);
  return typeof value === "string" ? value : undefined;
}

/**
 * What a threaded regenerate takes out of the history: the last turn a person
 * started, its own message and every message that belongs to it
 * (`splitTurns`: its answer, the files its tools showed, the calls it asked
 * and their answers, any message that joined it), with the turn to run again.
 *
 * A turn a server event started (`startTurn({ event })`) is not a person's
 * and is stepped over, so its text is never sent again as their words
 * (#1405). Nor is a file a tool showed, which is part of an answer. Every
 * other turn's messages stay where they are, before the cut or after it: with
 * parallel runs, or an event answered after the person's turn, they are not
 * the reply being replaced (#1405).
 */
function regenerationCut(
  messages: AgentMessage[],
): { removed: AgentMessage[]; turn: ClientTurn } | null {
  const injected = injectedMessageIds(messages);
  const turns = splitTurns(messages);
  for (let index = turns.length - 1; index >= 0; index--) {
    const message = turns[index]![0]!;
    if (message.role !== "user" || message.event || injected.has(message.id)) continue;
    let text = "";
    const files: NonNullable<ClientTurn["files"]> = [];
    for (const part of message.content) {
      if (part.type === "text") text += part.text;
      if (part.type === "file") {
        files.push({
          ...(part.fileId ? { fileId: part.fileId } : {}),
          ...(part.attachmentId ? { attachmentId: part.attachmentId } : {}),
          ...(part.name ? { name: part.name } : {}),
          ...(part.mimeType ? { mimeType: part.mimeType } : {}),
        });
      }
    }
    if (!text && files.length === 0) continue;
    return {
      removed: turns[index]!,
      turn: { ...(text ? { text } : {}), ...(files.length > 0 ? { files } : {}) },
    };
  }
  return null;
}

/** A turn `/stop` ended while it waited, before anything ran or was charged. */
function stoppedBeforeStart(): Response {
  return jsonResponse(409, {
    code: "stopped",
    message: "The turn was stopped before it started.",
  });
}

/** `startTurn`'s `event`, checked and copied, or a throw saying what is wrong with it. */
function checkTurnEvent(params: AgentTurnParams<any>): AgentTurnEvent {
  const event = params.event as AgentTurnEvent;
  if (params.text !== undefined || params.turn !== undefined) {
    throw new TypeError(
      "AgentController.startTurn takes an `event` or a `text`/`turn`, not both: an event is not a person's message.",
    );
  }
  if (typeof event !== "object" || event === null || typeof event.name !== "string" || !EVENT_NAME.test(event.name)) {
    throw new TypeError(
      "AgentController.startTurn's `event.name` must be letters, digits and `.`, `_`, `:`, `-` (at most 64), like \"job-settled\".",
    );
  }
  if (event.text !== undefined && typeof event.text !== "string") {
    throw new TypeError("AgentController.startTurn's `event.text` must be a string.");
  }
  let data: unknown;
  if (event.data !== undefined) {
    try {
      data = JSON.parse(JSON.stringify(event.data));
    } catch (error) {
      throw new TypeError(`AgentController.startTurn's \`event.data\` is not JSON: ${String(error)}`);
    }
  }
  return {
    name: event.name,
    ...(event.text ? { text: event.text } : {}),
    ...(data !== undefined ? { data } : {}),
  };
}

/** A `startTurn({ ifBusy: "skip" })` on a busy thread (#1178). `startTurn` answers `{ skipped: true }` for it. */
function threadBusy(threadId: string): Response {
  return jsonResponse(409, {
    code: THREAD_BUSY,
    message: `Thread ${threadId} has a run going, and this turn was not to interrupt it.`,
  });
}

/**
 * The refusal for a run that belongs to another caller (#442), in the shape
 * every other refusal has (`{ kind, message, status }`, #686), so `useChat` and
 * the client guards classify it as `permission` without matching on text.
 */
function notYourRun(): Response {
  return jsonResponse(
    403,
    refusal("permission", "This run belongs to someone else.", 403) as Record<string, unknown>,
  );
}

/** The refusal for a turn naming another owner's provider file (#443). Same
 *  shape as `notYourRun`. */
function notYourFile(): Response {
  return jsonResponse(
    403,
    refusal(
      "permission",
      "A file in this turn was uploaded by someone else.",
      403,
    ) as Record<string, unknown>,
  );
}

/**
 * The file parts of a stateless chat's history, which the client carries and
 * may have written anything into. Read defensively: the history is not
 * validated anywhere else before the run, and a malformed one is the run's
 * problem, not this check's.
 */
function clientHistoryFiles(messages: unknown): { fileId?: string }[] {
  if (!Array.isArray(messages)) return [];
  const files: { fileId?: string }[] = [];
  for (const message of messages) {
    const content = (message as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === "object" && typeof part.fileId === "string") {
        files.push({ fileId: part.fileId });
      }
    }
  }
  return files;
}

/** What `voiceStart` takes out of the body before the rest is the app's. */
const VOICE_START_KEYS = ["sdp", "threadId", "pushToTalk"] as const;

type VoiceBridgeController<Body extends object> = {
  startTurn(params: AgentTurnParams<Body>): Promise<AgentTurn>;
};

function voiceNotEnabled(): Response {
  return jsonResponse(404, {
    code: "voice_not_enabled",
    message: "This agent has no voice: set `voice` on its controller.",
  });
}

function jsonResponse(status: number, error: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// --- attachments ---------------------------------------------------------

/**
 * Reads the client's `destination` field and applies it to the app's policy.
 *
 * THE ONLY THING A CLIENT MAY ASK FOR IS "DO NOT SEND THIS TO THE VENDOR", and
 * that is the entire permitted vocabulary: a `storage` hint under a `both`
 * policy, or a hint that agrees with the policy and changes nothing. Everything
 * else throws.
 *
 * The rule here used to be "a hint may narrow, never widen", counting
 * destinations, and counting is what made it wrong in one direction.
 * `both → provider` is fewer destinations and reads as narrowing, but what it
 * removes is *gemi's own copy*, while the third party still gets the file. That
 * is not a client declining exposure, it is a client overriding the app's
 * retention decision from a field in a multipart body: an app that keeps every
 * upload because a tool has to forward it — or because an auditor asked — loses
 * the copy, mints no `attachmentId`, records nothing, and gets no warning
 * either, since the bytes did reach the provider exactly as policy said. The
 * two directions are not alike, because only one of them reduces who ends up
 * holding the file.
 *
 * What is left is defensible on its own terms: `storage` keeps bytes off a
 * vendor the app was willing to send them to, which is a thing the client is
 * entitled to ask for and which cannot hurt anyone if the client is lying. A UI
 * that knows this CSV exists to be imported and will never be read by the model
 * is the case that makes a hint worth having at all. The policy hook is the
 * ceiling; the hint may only take the vendor out from under it.
 *
 * A hint the policy does not permit throws rather than being ignored. Ignoring
 * it is the shape of this bug that never gets found: the client believes it kept
 * a file off the vendor, the file went anyway, and nothing anywhere says so.
 */
function narrowDestination(
  policy: AttachmentDestination,
  hint: FormDataEntryValue | null,
): AttachmentDestination {
  if (typeof hint !== "string" || hint.length === 0) {
    return policy;
  }
  if (hint !== "both" && hint !== "provider" && hint !== "storage") {
    throw new Error(
      `Unknown attachment destination "${hint}". Expected "both", "provider" or "storage".`,
    );
  }
  if (hint === policy || (policy === "both" && hint === "storage")) {
    return hint;
  }
  if (policy === "both" && hint === "provider") {
    throw new Error(
      'This upload asked for the "provider" destination under a "both" policy. A client may ask for "storage", which keeps a file away from the model provider, but it may not ask the server to stop keeping its own copy while the vendor still gets the file — that is the app\'s retention decision. Change `attachmentDestination()` if this file should not be kept.',
    );
  }
  throw new Error(
    `This upload asked for the "${hint}" destination, but the server's policy for it is "${policy}", and a client hint may only ask for "storage" under a "both" policy. Change \`attachmentDestination()\` if the file really should go there.`,
  );
}

/**
 * Said once per process, not once per upload.
 *
 * The condition is a property of how the app is wired — an agent route with no
 * authentication and no `threadId` on its uploads — so it is either true for
 * every request or false for every request. Logging it per request would put a
 * line in the log for every file anyone ever uploads, which is how a warning
 * stops being read.
 */
let warnedAboutUnscopedUpload = false;
function warnUnscopedUploadOnce(): void {
  if (warnedAboutUnscopedUpload) return;
  warnedAboutUnscopedUpload = true;
  console.warn(
    "[gemi/ai] An upload had no attachment scope, so its bytes were sent to the model provider only and no attachment id was minted — a tool cannot forward this file. Guard the route with auth, send a `threadId` with the upload, or override `attachmentScope()`.",
  );
}

// --- routing -------------------------------------------------------------
//
// `agent()` itself belongs on ApiRouter next to `resource()`, which is the
// method it works like: one call, several routes, all of them the controller's.
// The types are declared here because they are the ai module's contract, not
// the router's.
//
//   class Api extends ApiRouter {
//     routes = {
//       "/chat": this.agent(ChatAgentController),
//     };
//   }
//
//   POST /chat        → stream   every client turn
//   POST /chat/attach → attach   reattach to a run in progress
//   POST /chat/stop   → stop     explicit cancel
//   POST /chat/files  → upload   attachments
//
// Mounting under a single path is what gives the client one key to name. The
// agent's tool types ride along on `AgentRoute`, so `useChat("/chat")` gets them
// out of the existing `RPC` interface — no second augmentation to generate, and
// renaming the route moves the client key with it.

export type AgentRouteMethod = "stream" | "attach" | "stop" | "upload";

export type AgentMiddlewareConfig = Partial<Record<AgentRouteMethod, MiddlewareInput>>;

/**
 * What `this.agent(Controller)` returns. `T` is unconstrained so that mounting
 * the route never resolves the controller (#774): an agent whose tools are
 * routes of the same api would otherwise resolve the api's route table from
 * inside it. That `T` is an `AgentController` class is checked when the route
 * is mounted: `this.agent()` throws otherwise.
 */
export type AgentRoute<T> = {
  __internal_brand: "AgentRoute";
  controller: T;
  middleware(config: AgentMiddlewareConfig): AgentRoute<T>;
};

/** What `CreateRPC` should produce for an agent route: enough for the client to
 *  type its messages, and nothing that drags server code into the bundle. */
export type AgentRouteRPC<T extends new () => AgentController<any, any>> = {
  __agent: true;
  // In their JSON form (#1107): what the browser holds is what came over the
  // wire, so a `Date` in a tool's output or preview is a `string` there.
  tools: InstanceType<T>["agent"] extends AnyAgent
    ? JsonToolShapes<AgentToolShapes<InstanceType<T>["agent"]>>
    : ToolShapes;
  output: unknown;
  /**
   * The controller's `Body`, so `useChat` can check what it sends against what
   * the controller declared.
   *
   * Read off the phantom key rather than by matching the class, which is what
   * made this fail: `Body` used to reach the instance type only through
   * `instructions`'s second parameter, and a controller overriding
   * `instructions(req)` — the pre-existing signature, so every existing
   * override — gave inference nothing to work with and got the open record.
   */
  body: InstanceType<T> extends { [BODY]?: infer B } ? B : Record<string, unknown>;
};

// --- the voice route (#921) ----------------------------------------------
//
//   class Api extends ApiRouter {
//     routes = {
//       "/chat": this.agent(ChatController),
//       "/chat/voice": this.voice(ChatController),
//     };
//   }
//
//   POST   /chat/voice             → voiceStart   create the call
//   PATCH  /chat/voice/:sessionId  → voiceUpdate  the session's body
//   DELETE /chat/voice/:sessionId  → voiceEnd     hang up
//
// One key for the client, `useVoiceSession("/chat/voice")`, as `useChat` has.

export type VoiceRouteMethod = "start" | "update" | "end";

export type VoiceMiddlewareConfig = Partial<Record<VoiceRouteMethod, MiddlewareInput>>;

/** What `this.voice(Controller)` returns. Unconstrained `T` for the reason
 *  `AgentRoute`'s is (#774); checked when the route is mounted. */
export type VoiceRoute<T> = {
  __internal_brand: "VoiceRoute";
  controller: T;
  middleware(config: VoiceMiddlewareConfig): VoiceRoute<T>;
};

/** What `CreateRPC` produces for a voice route: the controller's `Body`, for
 *  `useVoiceSession`'s `body` option. */
export type VoiceRouteRPC<T extends new () => AgentController<any, any>> = {
  __voice: true;
  body: InstanceType<T> extends { [BODY]?: infer B } ? B : Record<string, unknown>;
};

/** The longest delay `setTimeout` keeps; past it the runtime fires in ~1ms. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Settles when `work` does or after `ms`, whichever is first, and never
 * rejects. For how long the request waits on the app's code, not for the code
 * itself, which runs on either way.
 *
 * An `ms` a timer cannot hold — `Infinity` is what "no bound" reads as — is
 * no bound. Handed to `setTimeout` it would fire at once, and the request
 * would end before the hooks it was raised for.
 */
function within(work: Promise<void>, ms: number): Promise<void> {
  const settled = work.then(
    () => {},
    () => {},
  );
  if (!(ms <= MAX_TIMEOUT_MS)) {
    return settled;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([settled, timeout]).finally(() => clearTimeout(timer));
}

let warnedInMemoryNonces = false;

/**
 * Once per process, in production: a stateless chat whose answers are spent
 * only in this process's memory. Correct for a single instance, which is why
 * it is a warning; with several, a rewound history replays an approval once
 * per instance (#445).
 */
function warnInMemoryNonces(nonces: NonceStore): void {
  if (warnedInMemoryNonces || process.env.NODE_ENV !== "production") return;
  if (!(nonces instanceof MemoryNonceStore)) return;
  warnedInMemoryNonces = true;
  console.warn(
    "[gemi/ai] A stateless agent chat is spending approval nonces in process memory. " +
      "With more than one instance a replayed approval is accepted once per instance. " +
      "Set `nonces = new RedisNonceStore()` (or your own NonceStore) on the AgentController.",
  );
}

/** Whether any message holds a tool result still waiting on a background job. */
function hasRunningResult(messages: AgentMessage[]): boolean {
  return messages.some((message) =>
    message.content.some((part) => part.type === "tool-result" && part.status === "running"),
  );
}

/** `store.forScope(scope)`, or an error naming what is missing (#1177). */
function scopedStore(store: AgentStore, scope: string): AgentStore {
  if (typeof scope !== "string" || scope === "") {
    throw new TypeError("A store scope is a non-empty string.");
  }
  if (!store.forScope) {
    throw new Error(
      "This controller's store cannot be scoped: storeScope() or a turn's `scope` needs a store that implements `forScope` (DatabaseAgentStore or MemoryAgentStore).",
    );
  }
  return store.forScope(scope);
}

/**
 * `/attach`'s miss: a 204 when the client sent `emptyMiss` (#1211), otherwise
 * the 404 `no_live_run` that clients written before it check for.
 */
function noLiveRun(threadId: string, empty = false): Response {
  if (empty) {
    return new Response(null, { status: 204 });
  }
  return jsonResponse(404, {
    code: "no_live_run",
    message: `No run in progress for thread ${threadId} in this process.`,
  });
}

/**
 * `isRunLive` failing: the run registry (a relay, Redis) can't be reached.
 * Marked so `readThread` lets it through instead of answering the thread as
 * stored, and unwrapped there, so the caller sees what was thrown.
 */
const INFRA = Symbol("gemi.ai.infraFailure");
type InfraFailure = { [INFRA]: unknown };
function markInfraFailure(err: unknown): unknown {
  if (typeof err === "object" && err !== null) {
    try {
      Object.defineProperty(err, INFRA, { value: err, configurable: true });
      return err;
    } catch {
      // A frozen error: wrapped below instead.
    }
  }
  const wrapped = new Error(String(err)) as Error & InfraFailure;
  (wrapped as unknown as InfraFailure)[INFRA] = err;
  return wrapped;
}
function isInfraFailure(err: unknown): err is InfraFailure {
  return typeof err === "object" && err !== null && INFRA in err;
}
function unwrapInfraFailure(err: InfraFailure): unknown {
  return err[INFRA];
}
