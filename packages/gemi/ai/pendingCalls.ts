import type {
  AgentMessage,
  HeldCallRecord,
  PendingToolCall,
  ToolCallPart,
  ToolResultPart,
  ToolShapes,
} from "./types";

/**
 * One call a thread held for the client (#1473): an approval, a question or a
 * client tool, open or settled. What `pendingCalls` answers.
 */
export type ThreadPendingCall<T extends ToolShapes = ToolShapes> = {
  toolCallId: string;
  name: ToolCallPart<T>["name"];
  input: ToolCallPart<T>["input"];
  kind: HeldCallRecord["kind"];
  /** The assistant message that made the call. */
  messageId: string;
  /** The turn that asked it: that message's `turn`. Absent on messages stored before gemi set it. */
  turn?: string;
  /**
   * `open`: waiting on the client. `answered`, `refused`, `superseded`,
   * `rejected`: as `HeldCallRecord.state`. `closed`: it ended another way, such as a stop
   * or an interrupted run, or a result stored before gemi recorded how.
   */
  state: "open" | HeldCallRecord["state"] | "closed";
  /**
   * While `open`: the calls to answer, signatures included, as the message's
   * `pending` lists them. Usually one; a tool whose sub-agent asked several
   * things lists each under its `path`.
   */
  pending?: PendingToolCall<T>[];
  /** Once settled: the call's result. */
  result?: ToolResultPart<T>;
  /**
   * The user message of the turn that settled it (`HeldCallRecord.messageId`):
   * the one carrying the answer, or the one that superseded the call. Absent
   * for a turn of answers alone, and when the thread does not say.
   */
  settledBy?: string;
  /**
   * The turn that settled it (`HeldCallRecord.turn`), set for a turn of
   * answers alone too. Absent when the thread does not say.
   */
  settledTurn?: string;
  /** When it was settled, when the thread says. */
  settledAt?: string;
};

export type PendingCallsOptions = {
  /**
   * How each tool is held, by name, for results stored before gemi recorded
   * it (#1473): a result with no `held` record is listed only when its tool
   * is named here, or when it carries an approval record. Not needed for
   * threads written since.
   */
  kinds?: Partial<Record<string, HeldCallRecord["kind"]>>;
};

/**
 * Every call the thread held for the client, in the order they were made,
 * each with its state (#1473): open, answered, refused, superseded by a later
 * turn, or closed. A read of the stored messages, for the app that renders or
 * acts on its questions; it works on `readThread`'s answer on the server and on
 * `useChat`'s `messages` in the browser.
 *
 * `openPending(messages)` is the open ones, as the calls to answer.
 *
 * Results written since #1473 carry how they settled (`ToolResultPart.held`).
 * Older ones are read from the transcript: an approval record says answered or
 * refused, a refusal with none says superseded (by the next user message), and
 * `options.kinds` names the client tools whose plain results count.
 */
export function pendingCalls<T extends ToolShapes = ToolShapes, O = unknown>(
  messages: readonly AgentMessage<T, O>[],
  options: PendingCallsOptions = {},
): ThreadPendingCall<T>[] {
  const results = new Map<string, { result: ToolResultPart<T>; at: number }>();
  messages.forEach((message, at) => {
    for (const part of message.content) {
      if (part.type === "tool-result" && !results.has(part.toolCallId)) {
        results.set(part.toolCallId, { result: part, at });
      }
    }
  });

  const calls: ThreadPendingCall<T>[] = [];
  messages.forEach((message, index) => {
    if (message.role !== "assistant") return;
    for (const part of message.content) {
      if (part.type !== "tool-call") continue;
      const listed = (message.pending ?? []).filter(
        (call) => (call.path?.[0] ?? call.toolCallId) === part.toolCallId,
      );
      const found = results.get(part.toolCallId)?.result;
      const base = {
        toolCallId: part.toolCallId,
        name: part.name,
        input: part.input,
        messageId: message.id,
        ...(message.turn ? { turn: message.turn } : {}),
      };

      if (!found) {
        if (listed.length === 0) continue;
        calls.push({ ...base, kind: listed[0]!.kind, state: "open", pending: listed });
        continue;
      }

      if (found.held) {
        calls.push({
          ...base,
          kind: found.held.kind,
          state: found.held.state,
          result: found,
          ...(found.held.messageId ? { settledBy: found.held.messageId } : {}),
          ...(found.held.turn ? { settledTurn: found.held.turn } : {}),
          settledAt: found.held.at,
        });
        continue;
      }

      // Stored before #1473: read from the transcript.
      const kind: HeldCallRecord["kind"] | undefined = found.approval
        ? "approval"
        : (listed[0]?.kind ?? options.kinds?.[String(part.name)]);
      if (!kind) continue;
      calls.push({
        ...base,
        kind,
        ...legacyState(found, messages, index),
        result: found,
      });
    }
  });
  return calls;
}

function legacyState<T extends ToolShapes, O>(
  result: ToolResultPart<T>,
  messages: readonly AgentMessage<T, O>[],
  asked: number,
): Pick<ThreadPendingCall<T>, "state" | "settledBy" | "settledAt"> {
  if (result.approval) {
    return {
      state: result.approval.approved ? "answered" : "refused",
      settledAt: result.approval.at,
    };
  }
  // A result the tool produced (`ok`, `error`, or a job still `running`) is
  // an answered call, as a thread written since records it.
  if (result.status !== "denied") return { state: "answered" };
  if (result.status === "denied" && result.cause === "refused") {
    // The refusal a turn that went on without answering gave the call: that
    // turn opened with the next user message (one that joined a running turn,
    // with another message's `turn`, does not open one).
    const next = messages
      .slice(asked + 1)
      .find((message) => message.role === "user" && (!message.turn || message.turn === message.id));
    return { state: "superseded", ...(next ? { settledBy: next.id } : {}) };
  }
  return { state: "closed" };
}
