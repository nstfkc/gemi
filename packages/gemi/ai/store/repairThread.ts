import { createHash } from "node:crypto";

import { Log } from "../../facades/Log";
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
 * - a message whose every part was left out, since nothing in it is left to show;
 * - a sub-run under a tool call (`nested`) that is not a run with a list of
 *   messages; the call itself is kept, and a sound sub-run's own messages are
 *   repaired the same way.
 *
 * Content stored as a plain string, as some older messages were, is kept as one
 * text part. Everything else is passed through as it was stored, untouched:
 * valid history is never lost. `repairs` says what was left out, for one log
 * line; empty for a sound thread, which is the usual case and costs one pass.
 *
 * It does not write: the store keeps what it had. `altered` is the ids of the
 * messages it changed, so a caller that writes settled messages back can leave
 * those alone rather than store them without what was left out.
 */
export function repairThread(stored: readonly unknown[]): {
  messages: AgentMessage[];
  repairs: string[];
  altered: Set<string>;
} {
  const repairs: string[] = [];
  const altered = new Set<string>();
  const messages = repairMessages(stored, "", repairs, altered);
  return { messages, repairs, altered };
}

function repairMessages(
  stored: unknown,
  where: string,
  repairs: string[],
  altered: Set<string>,
): AgentMessage[] {
  const messages: AgentMessage[] = [];
  if (!Array.isArray(stored)) return messages;

  stored.forEach((raw, at) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      repairs.push(`${where}message #${at}: not an object, left out`);
      return;
    }
    const message = raw as Record<string, unknown>;
    const label = `${where}message ${typeof message.id === "string" ? message.id : `#${at}`}`;
    if (typeof message.id !== "string" || message.id === "") {
      repairs.push(`${label}: no id, left out`);
      return;
    }
    if (message.role !== "system" && message.role !== "user" && message.role !== "assistant") {
      repairs.push(`${label}: role ${JSON.stringify(message.role)}, left out`);
      return;
    }
    if (typeof message.content === "string") {
      altered.add(message.id);
      messages.push({ ...message, content: [{ type: "text", text: message.content }] } as AgentMessage);
      return;
    }
    if (!Array.isArray(message.content)) {
      repairs.push(`${label}: no content, left out`);
      return;
    }
    let changed = false;
    const leftOut: string[] = [];
    const content: unknown[] = [];
    for (const part of message.content as unknown[]) {
      if (!isUsablePart(part)) {
        const type = (part as { type?: unknown } | null)?.type;
        leftOut.push(typeof type === "string" ? type : "untyped");
        changed = true;
        continue;
      }
      const kept = repairNested(part as Record<string, unknown>, label, repairs);
      if (kept !== part) changed = true;
      content.push(kept);
    }
    if (!changed) {
      messages.push(raw as AgentMessage);
      return;
    }
    altered.add(message.id);
    if (content.length === 0) {
      repairs.push(`${label}: no usable part (${leftOut.join(", ")}), left out`);
      return;
    }
    if (leftOut.length > 0) {
      repairs.push(`${label}: ${leftOut.length} part(s) left out (${leftOut.join(", ")})`);
    }
    messages.push({ ...message, content } as AgentMessage);
  });

  return messages;
}

/**
 * A tool call's sub-runs, each a run with a list of messages, themselves
 * repaired. What isn't a run is left out of `nested`; the call is kept, since
 * its result elsewhere in the thread answers it. The same part when sound.
 */
function repairNested(
  part: Record<string, unknown>,
  label: string,
  repairs: string[],
): Record<string, unknown> {
  if (part.type !== "tool-call" || part.nested === undefined) return part;
  const where = `${label} call ${String(part.toolCallId)}`;
  if (!Array.isArray(part.nested)) {
    repairs.push(`${where}: nested is not a list, left out`);
    const { nested: _nested, ...call } = part;
    return call;
  }
  let changed = false;
  const nested: unknown[] = [];
  (part.nested as unknown[]).forEach((run, at) => {
    if (
      typeof run !== "object" ||
      run === null ||
      Array.isArray(run) ||
      !Array.isArray((run as { messages?: unknown }).messages)
    ) {
      repairs.push(`${where}: sub-run #${at} has no messages, left out`);
      changed = true;
      return;
    }
    const inner = new Set<string>();
    const messages = repairMessages(
      (run as { messages: unknown[] }).messages,
      `${where} sub-run #${at} `,
      repairs,
      inner,
    );
    const shrunk = messages.length !== (run as { messages: unknown[] }).messages.length;
    if (inner.size === 0 && !shrunk) {
      nested.push(run);
      return;
    }
    changed = true;
    nested.push({ ...run, messages });
  });
  return changed ? { ...part, nested } : part;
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
 * The key is the thread, what was wrong with it and a hash of the details, so
 * a new fault on the same thread is logged too while the key stays small.
 * Bounded, so a long-lived process does not keep every thread id it ever
 * warned about.
 *
 * Through the app's logger (`Log.warning`), so it lands in `storage/logs` and
 * `onLogCreated`. Outside an application (a script, a test) there is no logger
 * to resolve, and it goes to `console.warn` instead; in development to both,
 * since the terminal is where a developer is looking.
 */
const warned = new Set<string>();
const WARNED_MAX = 1000;

export function warnThreadOnce(threadId: string, what: string, details: string[]): void {
  const digest = createHash("sha256").update(details.join("\u0000")).digest("base64url").slice(0, 22);
  const key = `${threadId}\u0000${what}\u0000${digest}`;
  if (warned.has(key)) return;
  if (warned.size >= WARNED_MAX) warned.clear();
  warned.add(key);
  const shown = details.slice(0, 10);
  const more = details.length > shown.length ? [`and ${details.length - shown.length} more`] : [];
  const message = `[gemi/ai] Thread ${threadId}: ${what}`;
  const metadata = { threadId, details: [...shown, ...more] };
  let logged = false;
  try {
    Log.warning(message, metadata);
    logged = true;
  } catch {
    // No application to resolve a logger from.
  }
  if (!logged || process.env.NODE_ENV === "development") console.warn(message, metadata.details);
}

/** The key `warnThreadOnce` keeps for a fault, for tests. */
export function warnedKeys(): ReadonlySet<string> {
  return warned;
}
