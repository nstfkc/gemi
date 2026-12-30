import { createHmac, timingSafeEqual } from "node:crypto";

import { purposeKey } from "../../../ai/signing";
import type { McpTaskFields, McpTaskStarted, McpTaskState } from "../McpRegistry";
import { isObject } from "./protocol";

/**
 * MCP's tasks extension (#1533): a `tools/call` answered with a handle to
 * work that goes on, which the client then follows with `tasks/get`,
 * `tasks/update` and `tasks/cancel`.
 *
 * gemi stores nothing. The task is the app's, under the app's own id, and
 * what the follow-up requests need to find it (which tool started it, for
 * which credential, and when) travels in the id the client is handed.
 */
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

export const TASK_METHODS = new Set(["tasks/get", "tasks/update", "tasks/cancel"]);

const TASK_ID = "gemi.mcp.task-id.v1";
const TAG = "gmt1";
/** The longest id a client takes. */
const MAX_WIRE_ID = 1024;

/** What a task id says: the tool that started it, the app's own id, and what its start answered. */
export type TaskRef = {
  tool: string;
  taskId: string;
  /** Epoch milliseconds. */
  createdAt: number;
  ttlMs: number | null;
  pollIntervalMs?: number;
};

/**
 * The id a client is handed: `gmt1.<tool>.<start>.<mac>.<the app's id>`,
 * where `start` is when it was made, its ttl and its poll interval. The MAC
 * is over all of it and the credential (`principal`, hashed), so an id
 * presented by any other credential is one there is no task for. It is kept
 * short (a MAC of 128 bits), because it is sent in a header.
 */
export function taskIdFor(principal: string, ref: TaskRef): string {
  const start = [ref.createdAt, ref.ttlMs, ref.pollIntervalMs]
    .map((value) => (value === null || value === undefined ? "" : value.toString(36)))
    .join("-");
  return [TAG, ref.tool, start, mac(principal, ref.tool, start, ref.taskId), ref.taskId].join(".");
}

/** What a task id says, or `null` when it is not one made for `principal`. */
export function readTaskId(principal: string, value: unknown): TaskRef | null {
  if (typeof value !== "string" || value.length > MAX_WIRE_ID) return null;
  const match = /^gmt1\.([A-Za-z0-9_-]{1,64})\.([0-9a-z]+-[0-9a-z]*-[0-9a-z]*)\.([A-Za-z0-9_-]{22})\.(.+)$/.exec(value);
  if (!match) return null;
  const [, tool, start, presented, taskId] = match;
  const expected = Buffer.from(mac(principal, tool, start, taskId));
  const given = Buffer.from(presented);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const [createdAt, ttlMs, pollIntervalMs] = start.split("-").map((part) => (part === "" ? null : parseInt(part, 36)));
  return {
    tool,
    taskId,
    createdAt: createdAt!,
    ttlMs,
    ...(pollIntervalMs !== null ? { pollIntervalMs } : {}),
  };
}

function mac(principal: string, tool: string, start: string, taskId: string): string {
  return createHmac("sha256", purposeKey(TASK_ID))
    .update(JSON.stringify([principal, tool, start, taskId]))
    .digest("base64url")
    .slice(0, 22);
}

/** Whether a modern request's client capabilities list the tasks extension. */
export function takesTasks(capabilities: unknown): boolean {
  return isObject(capabilities) && isObject(capabilities.extensions) && isObject(capabilities.extensions[TASKS_EXTENSION]);
}

/** The `CreateTaskResult` for work that has just started. */
export function createTaskResult(id: string, ref: TaskRef, started: McpTaskStarted): Record<string, unknown> {
  return { resultType: "task", ...taskFields(id, "working", ref, started, ref.createdAt) };
}

/** The fields every task is described with, whatever its status. */
export function taskFields(
  id: string,
  status: McpTaskState["status"],
  ref: TaskRef,
  state: McpTaskFields,
  now = Date.now(),
): Record<string, unknown> {
  const ttlMs = state.ttlMs === undefined ? ref.ttlMs : state.ttlMs;
  const pollIntervalMs = state.pollIntervalMs ?? ref.pollIntervalMs;
  const updatedAt = "updatedAt" in state && state.updatedAt !== undefined ? new Date(state.updatedAt as Date) : new Date(now);
  return {
    taskId: id,
    status,
    ...(state.statusMessage ? { statusMessage: state.statusMessage } : {}),
    createdAt: new Date(ref.createdAt).toISOString(),
    lastUpdatedAt: updatedAt.toISOString(),
    ttlMs,
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
  };
}
