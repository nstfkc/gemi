/**
 * `gemi/ai/client` — the browser half of the agent module.
 *
 * Separate from `gemi/ai` because that entry reaches the providers, the tool
 * registry and `signing.ts`; the long form of the argument is at the top of
 * `ai/index.ts`. The short form: a barrel is evaluated, not browsed, so the
 * only reliable way to keep an API key and a tool's `execute` out of a client
 * bundle is for the module the client imports to have no path to them.
 *
 * It does not, and nothing here is a compromise to keep it that way. Following
 * every import from this file reaches `useChat.tsx`, the SSE decoder, the frame
 * reducer, `ai/types.ts` (which imports nothing) and React. The agent's tool
 * types still arrive fully typed, because they travel as *types* on the route's
 * `RPC` entry rather than as a value this file would have to import.
 *
 * The sibling modules in this directory — `reducer.ts` and `sse.ts` — are
 * `useChat`'s internals and stay unexported. They are pure functions over
 * frames, which is why they are separately testable, but an app that reaches
 * for `applyFrame` is reimplementing the hook.
 */

export { AttachError, useChat } from "../useChat";
// Not the reducer itself, which stays internal (see above): the one read of a
// stored transcript an app may need outside the hook, to tell from a thread it
// read which questions are still open (#1052).
export { openPending } from "./reducer";
// The same read with settled calls too, each with its state (#1473).
export { pendingCalls } from "../pendingCalls";
export type { PendingCallsOptions, ThreadPendingCall } from "../pendingCalls";
export type {
  AgentAttachBody,
  AttachOptions,
  AgentRequestBody,
  AgentStopBody,
  ChatBusyPolicy,
  ChatError,
  ChatRetry,
  ChatPendingToolCall,
  ChatStatus,
  SendMessageOptions,
  UseChatParams,
  UseChatResult,
} from "../useChat";

// The vocabulary a chat UI renders, re-exported so a component needs one
// import. All types, so this costs nothing at runtime — and it is the same
// `ai/types.ts` the server reads, which is what stops the two halves drifting
// into two spellings of a message.
export type {
  AgentContentPart,
  AgentError,
  AgentJobRef,
  AgentErrorCode,
  AgentMessage,
  AgentStreamEvent,
  AgentStreamFrame,
  ClientToolResult,
  ClientTurn,
  TurnEvent,
  FilePart,
  FinishReason,
  // The nested transcript is something a chat UI renders, so it belongs in the
  // browser's vocabulary too — it is an ordinary `AgentMessage[]` with a label.
  NestedRun,
  OutputPart,
  PendingToolCall,
  ReasoningPart,
  TextPart,
  ToolCallPart,
  // Not a content part, unlike everything around it: the single value
  // `onToolProgress` is handed. Exported here because that is the callback's
  // parameter type, and an app writing the handler as a named function needs to
  // be able to spell it.
  ToolProgress,
  ToolApprovalRecord,
  HeldCallRecord,
  ToolResultPart,
  JsonToolShapes,
  ToolShape,
  ToolShapes,
  Usage,
} from "../types";
export type { Jsonify } from "../../utils/jsonify";
