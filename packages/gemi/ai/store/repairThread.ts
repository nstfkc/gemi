import type { AgentMessage } from "../types";

/**
 * A stored thread as the controller can use it (#1476): every message with a
 * role, an id and a list of parts it knows, and nothing else.
 *
 * A store hands back whatever was written, and what was written is not always
 * what this version of gemi writes: a message from an older shape of a tool, a
 * part type a later version added, a row cut short by a crash. Reading such a
 * thread used to throw, which took down the page that showed it and every turn
 * on it. Instead, what can't be used is left out:
 *
 * - a message that is not an object, or has no id, or a role other than
 *   `system`, `user` or `assistant`;
 * - a part of an unknown type, or a known type missing what makes it usable (a
 *   `text` part with no text, a `tool-call` with no id or name, a `file` with
 *   neither id);
 * - a message whose every part was left out, since nothing in it is left to show.
 *
 * Content stored as a plain string, as some older messages were, is kept as one
 * text part. Everything else is passed through as it was stored, untouched:
 * valid history is never lost. `repairs` says what was left out, for one log
 * line; empty for a sound thread, which is the usual case and costs one pass.
 *
 * It does not write: the store keeps what it had.
 */
export function repairThread(stored: readonly unknown[]): {
  messages: AgentMessage[];
  repairs: string[];
} {
  const repairs: string[] = [];
  const messages: AgentMessage[] = [];

  stored.forEach((raw, at) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      repairs.push(`message #${at}: not an object, left out`);
      return;
    }
    const message = raw as Record<string, unknown>;
    const label = typeof message.id === "string" ? message.id : `#${at}`;
    if (typeof message.id !== "string" || message.id === "") {
      repairs.push(`message ${label}: no id, left out`);
      return;
    }
    if (
      message.role !== "system" &&
      message.role !== "user" &&
      message.role !== "assistant"
    ) {
      repairs.push(
        `message ${label}: role ${JSON.stringify(message.role)}, left out`,
      );
      return;
    }
    if (typeof message.content === "string") {
      messages.push({
        ...message,
        content: [{ type: "text", text: message.content }],
      } as AgentMessage);
      return;
    }
    if (!Array.isArray(message.content)) {
      repairs.push(`message ${label}: no content, left out`);
      return;
    }
    const content = message.content.filter(isUsablePart);
    const dropped = message.content.length - content.length;
    if (dropped === 0) {
      messages.push(raw as AgentMessage);
      return;
    }
    const types = message.content
      .filter((part) => !isUsablePart(part))
      .map((part) => {
        const type = (part as { type?: unknown } | null)?.type;
        return typeof type === "string" ? type : "untyped";
      });
    if (content.length === 0) {
      repairs.push(
        `message ${label}: no usable part (${types.join(", ")}), left out`,
      );
      return;
    }
    repairs.push(
      `message ${label}: ${dropped} part(s) left out (${types.join(", ")})`,
    );
    messages.push({ ...message, content } as AgentMessage);
  });

  return { messages, repairs };
}

function isUsablePart(part: unknown): boolean {
  if (typeof part !== "object" || part === null || Array.isArray(part))
    return false;
  const p = part as Record<string, unknown>;
  switch (p.type) {
    case "text":
      return typeof p.text === "string";
    case "reasoning":
      return p.text === undefined || typeof p.text === "string";
    case "file":
      return typeof p.fileId === "string" || typeof p.attachmentId === "string";
    case "tool-call":
      return typeof p.toolCallId === "string" && typeof p.name === "string";
    case "tool-result":
      return (
        typeof p.toolCallId === "string" &&
        (p.status === "ok" ||
          p.status === "error" ||
          p.status === "running" ||
          p.status === "denied")
      );
    case "output":
      return "value" in p;
    default:
      return false;
  }
}

/**
 * Logs a thread's repairs once per process: a broken thread is read on every
 * page load, and the same line each time is how a warning stops being read.
 * The key is the thread and what was wrong with it, so a new fault on the same
 * thread is logged too. Bounded, so a long-lived process does not keep every
 * thread id it ever warned about.
 */
const warned = new Set<string>();
const WARNED_MAX = 1000;

export function warnThreadOnce(
  threadId: string,
  what: string,
  details: string[],
): void {
  const key = `${threadId}\u0000${what}\u0000${details.join("\u0000")}`;
  if (warned.has(key)) return;
  if (warned.size >= WARNED_MAX) warned.clear();
  warned.add(key);
  const shown = details.slice(0, 10);
  const more =
    details.length > shown.length
      ? [`and ${details.length - shown.length} more`]
      : [];
  console.warn(`[gemi/ai] Thread ${threadId}: ${what}`, [...shown, ...more]);
}
