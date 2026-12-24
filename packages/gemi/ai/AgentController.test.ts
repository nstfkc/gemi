process.env.SECRET ??= "agent-controller-test-secret";

import { describe, expect, test, vi } from "vitest";

import { HttpRequest } from "../http/HttpRequest";
import { InsufficientPermissionsError } from "../http/errors";
import { RequestContext } from "../http/requestContext";
import type { ReadResult } from "../services/file-storage/drivers/types";
import { Agent, AgentTool, type AgentStreamParams } from "./Agent";
import {
  AgentController,
  AttachmentNotFoundError,
  defaultAgentStore,
  defineAgentHooks,
  limitRefusal,
  MemoryAgentStore,
  MemoryAttachmentStore,
  MemoryFileOwners,
  MemoryLiveRuns,
  MemoryNonceStore,
  MemoryReceiptStore,
  type NonceStore,
  ScopedAttachments,
  type AttachmentLimits,
} from "./AgentController";
import type { ProviderEvent } from "./AgentProvider";
import { ProviderHttpError } from "./providers/errors";
import { fakeProvider } from "./providers/fakeProvider";
import { toResponsesInput } from "./providers/request";
import { s } from "./Schema";
import { StubAgentRun } from "./store/stubAgentRun";
import { openPending } from "./client/reducer";
import type { AgentMessage, AgentStreamEvent, PendingToolCall, ToolResultPart } from "./types";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const message = (id: string, role: AgentMessage["role"], text: string): AgentMessage => ({
  id,
  role,
  content: [{ type: "text", text }],
  createdAt: new Date(0).toISOString(),
  finishReason: "stop",
});

/**
 * The smallest thing that answers `controller.agent`.
 *
 * Only `stream` and `provider.upload` are ever reached, and both are recorded
 * rather than faked deeply: the point of these tests is what the controller
 * hands the agent and what it does with the run, not what an agent does with a
 * turn.
 */
function stubAgent(run: StubAgentRun) {
  const calls: AgentStreamParams[] = [];
  const uploads: Blob[] = [];
  return {
    calls,
    uploads,
    agent: {
      name: "stub",
      tools: [] as const,
      skills: [] as const,
      output: undefined,
      provider: {
        upload: async (file: File) => {
          uploads.push(file);
          return "file_123";
        },
      },
      stream: (params: AgentStreamParams) => {
        calls.push(params);
        return run;
      },
    } as any,
  };
}

/** A `FileStorage` that is a map, so these tests need no container and no disk. */
class FakeStorage {
  readonly objects = new Map<string, Blob>();

  async put(params: any): Promise<string> {
    const blob: Blob = params instanceof Blob ? params : params.body;
    const name: string = params instanceof Blob ? `blob-${this.objects.size}` : params.name;
    this.objects.set(name, blob);
    return name;
  }

  async read(params: any): Promise<ReadResult> {
    const name = typeof params === "string" ? params : params.name;
    const blob = this.objects.get(name);
    if (!blob) throw new Error(`no object ${name}`);
    return {
      body: blob,
      start: 0,
      end: blob.size - 1,
      total: blob.size,
      partial: false,
      type: blob.type,
      name,
    };
  }
}

const file = (name: string, type: string, body: string) => new File([body], name, { type });

function uploadRequest(f?: File, form: FormData = new FormData()) {
  if (f) form.set("file", f);
  const raw = new Request("http://localhost/api/chat/files", { method: "POST", body: form });
  return new HttpRequest(raw, {}, "api", "/chat/files");
}

/**
 * A controller whose attachment scope is a field rather than a derivation, so a
 * test can stand two tenants up against one store without minting sessions. The
 * *derivation* is tested separately, against a real `RequestContext`.
 */
function ScopedChat(agent: any) {
  return class extends AgentController {
    agent = agent;
    liveRuns = new MemoryLiveRuns();
    attachments = new MemoryAttachmentStore();
    attachmentStorage: FakeStorage = new FakeStorage();
    scopeKey = "org:acme";

    attachmentScope() {
      return { key: this.scopeKey };
    }

    /** The handle a tool would be given, reached from a test. */
    handleFor(key: string) {
      return new ScopedAttachments(this.attachments, this.attachmentStorage, { key });
    }
  };
}

function jsonRequest(body: unknown, headers: Record<string, string> = {}) {
  const raw = new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return new HttpRequest(raw, {}, "api", "/chat");
}

/** A POST whose body is whatever bytes are handed to it, valid JSON or not. */
function rawRequest(body: string, contentType = "application/json") {
  const raw = new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": contentType },
    body,
  });
  return new HttpRequest(raw, {}, "api", "/chat");
}

async function readSse(response: Response): Promise<string> {
  return await response.text();
}

/** The events in an SSE body, in order. */
async function eventsOf(response: Response): Promise<AgentStreamEvent[]> {
  return (await readSse(response))
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)));
}

const finish = (): ProviderEvent => ({
  type: "finish",
  reason: "stop",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
});

describe("AgentController.stream", () => {
  test("runs stateless on the history the client sent", async () => {
    const run = new StubAgentRun("run_1");
    const { agent, calls } = stubAgent(run);

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = new MemoryAgentStore();
    }

    const controller = new Chat();
    const history = [message("u0", "user", "earlier"), message("a0", "assistant", "sure")];
    const response = await controller.stream(
      jsonRequest({ messages: history, text: "and now this" }),
    );

    expect(response.headers.get("X-Stub-Run")).toBe("run_1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages.map((m) => m.id)).toEqual(["u0", "a0"]);
    expect(calls[0]!.turn).toEqual({ text: "and now this" });
    expect(calls[0]!.threadId).toBeUndefined();

    // Nothing was written anywhere: statelessness is not a mode, it is what
    // happens when no threadId arrives.
    run.finish({ messages: [message("u1", "user", "and now this")] });
    await settle();
    expect(await controller.store.loadThread("anything")).toBeNull();
  });

  test("reads history from the store and appends the run to it when threaded", async () => {
    const run = new StubAgentRun("run_2");
    const { agent, calls } = stubAgent(run);
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    await store.appendMessages(threadId, [message("u0", "user", "earlier")]);

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = store;
    }

    const controller = new Chat();
    await controller.stream(jsonRequest({ threadId, text: "next" }));

    expect(calls[0]!.messages.map((m) => m.id)).toEqual(["u0"]);
    expect(calls[0]!.threadId).toBe(threadId);
    // The client's own `messages` are ignored once a thread owns the history —
    // otherwise a client could rewrite what the server already believes.
    expect(calls[0]!.messages).toHaveLength(1);

    run.finish({
      messages: [message("u1", "user", "next"), message("a1", "assistant", "ok")],
    });
    await settle();

    expect((await store.loadThread(threadId))!.map((m) => m.id)).toEqual(["u0", "u1", "a1"]);
  });

  /**
   * The message that made the call comes back from the second run under the
   * id it already had, with the result attached. Persisting that turn must
   * replace the earlier copy, not sit next to it — otherwise every later turn
   * sends the model the same call twice.
   *
   * This one runs a real `Agent` over a scripted provider rather than a stub
   * run: what the store ends up holding depends on what the agent reports,
   * and a stub run reports whatever the test hands it.
   */
  test("a threaded approval leaves one message per id in the store", async () => {
    const refunded: string[] = [];
    const refundOrder = AgentTool.create({
      name: "refundOrder",
      description: "Refund an order",
      inputSchema: s.object({ orderId: s.string() }),
      outputSchema: s.object({ refundId: s.string() }),
      requiresApproval: true,
      execute: async ({ orderId }) => {
        refunded.push(orderId);
        return { refundId: `rf_${orderId}` };
      },
    });
    const provider = fakeProvider(
      [
        { type: "tool-call", toolCallId: "c1", name: "refundOrder", args: '{"orderId":"ord_1"}' },
        finish(),
      ],
      [{ type: "text-delta", delta: "refunded" }, finish()],
    );
    const agent = Agent.create({ name: "support", provider, tools: [refundOrder] });
    const store = new MemoryAgentStore();
    // Minted by the store: an id it has never seen is a 404 before the run,
    // and this test is about what the second run leaves behind.
    const { threadId } = await store.createThread({});

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = store;
    }

    const first = await eventsOf(
      await new Chat().stream(jsonRequest({ threadId, text: "refund it" })),
    );
    await settle();
    const awaiting = first.find((event) => event.type === "awaiting-input") as any;
    expect(awaiting?.pending).toHaveLength(1);
    expect(refunded).toEqual([]);

    await eventsOf(
      await new Chat().stream(
        jsonRequest({
          threadId,
          toolResults: [
            { toolCallId: "c1", signature: awaiting.pending[0].signature, approve: true },
          ],
        }),
      ),
    );
    await settle();

    expect(refunded).toEqual(["ord_1"]);
    const held = (await store.loadThread(threadId))!;
    const ids = held.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    // The copy that survived is the amended one, in the place the original had.
    const amended = held.find((m) => m.content.some((part) => part.type === "tool-call"))!;
    expect(held.indexOf(amended)).toBe(1);
    expect(amended.content.map((part) => part.type)).toEqual(["tool-call", "tool-result"]);
    const calls = held.flatMap((m) => m.content).filter((part) => part.type === "tool-call");
    expect(calls).toHaveLength(1);
  });

  /**
   * The controller is constructed per request, so anything process-lived it
   * holds has to come from outside it. This is the test that fails if `store`
   * goes back to being a field initializer.
   */
  test("keeps a thread across the fresh controller each request gets", async () => {
    const first = new StubAgentRun("run_2a");
    const second = new StubAgentRun("run_2b");
    const runs = [first, second];
    const seen: AgentStreamParams[] = [];

    class Chat extends AgentController {
      agent = {
        provider: {},
        stream: (params: AgentStreamParams) => {
          seen.push(params);
          return runs.shift()!;
        },
      } as any;
      liveRuns = new MemoryLiveRuns();
    }

    const { threadId } = await defaultAgentStore.createThread({});

    await new Chat().stream(jsonRequest({ threadId, text: "one" }));
    first.finish({ messages: [message("u1", "user", "one")] });
    await settle();

    await new Chat().stream(jsonRequest({ threadId, text: "two" }));
    second.finish({ messages: [message("u2", "user", "two")] });
    await settle();

    expect(seen[1]!.messages.map((m) => m.id)).toEqual(["u1"]);
  });

  test("answers 404 for a thread the store does not have, before anything runs", async () => {
    const run = new StubAgentRun("run_404");
    const { agent, calls } = stubAgent(run);
    let instructed = false;

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = new MemoryAgentStore();
      instructions() {
        instructed = true;
      }
    }

    const controller = new Chat();
    const response = await controller.stream(jsonRequest({ threadId: "mistyped", text: "hi" }));

    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("thread_not_found");
    // Not an empty conversation: no run was started, no app code ran, and
    // nothing was registered for a client to attach to.
    expect(calls).toHaveLength(0);
    expect(instructed).toBe(false);
    expect(await controller.liveRuns.find({ threadId: "mistyped" })).toBeNull();
    run.finish();
  });

  test("a thread that expired is the same 404, not a fresh conversation under its id", async () => {
    const run = new StubAgentRun("run_ttl");
    const { agent, calls } = stubAgent(run);
    const store = new MemoryAgentStore({ ttlMs: 10 });
    const { threadId } = await store.createThread({});
    await store.appendMessages(threadId, [message("u0", "user", "a day ago")]);
    store.sweep(Date.now() + 90_000);

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = store;
    }

    const response = await new Chat().stream(jsonRequest({ threadId, text: "still there?" }));

    expect(response.status).toBe(404);
    expect(calls).toHaveLength(0);
    // The id was not quietly re-minted by the miss.
    expect(await store.loadThread(threadId)).toBeNull();
    run.finish();
  });

  test("a store whose ids are the client's takes a first turn on a new id", async () => {
    const run = new StubAgentRun("run_own");
    const { agent, calls } = stubAgent(run);
    const store = new MemoryAgentStore({ clientOwnedIds: true });

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = store;
    }

    const response = await new Chat().stream(
      jsonRequest({ threadId: "client-minted", text: "hi" }),
    );

    expect(response.status).toBe(200);
    expect(calls[0]!.messages).toEqual([]);
    run.finish({ messages: [message("u1", "user", "hi"), message("a1", "assistant", "hello")] });
    await settle();

    expect((await store.loadThread("client-minted"))!.map((m) => m.id)).toEqual(["u1", "a1"]);
  });

  test("fires onMessage for user and assistant messages alike", async () => {
    const run = new StubAgentRun("run_3");
    const { agent } = stubAgent(run);
    const seen: string[] = [];

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected onMessage(m: AgentMessage) {
        seen.push(`${m.role}:${m.id}`);
      }
    }

    const controller = new Chat();
    await controller.stream(jsonRequest({ text: "hi" }));
    run.finish({
      messages: [message("u1", "user", "hi"), message("a1", "assistant", "hello")],
    });
    await settle();

    expect(seen).toEqual(["user:u1", "assistant:a1"]);
  });

  test("fires onToolCall, onAwaitingInput and onError off the event stream", async () => {
    const run = new StubAgentRun("run_4");
    const { agent } = stubAgent(run);
    const toolCalls: string[] = [];
    const pendingSeen: PendingToolCall[][] = [];
    const errors: string[] = [];

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected onToolCall(call: { name: string }) {
        toolCalls.push(call.name);
      }
      protected onAwaitingInput(pending: PendingToolCall[]) {
        pendingSeen.push(pending);
      }
      protected onError(error: { message: string }) {
        errors.push(error.message);
      }
    }

    const controller = new Chat();
    await controller.stream(jsonRequest({ text: "hi" }));

    // A partial tool call is skipped: its input is still half-parsed.
    run.emit({
      type: "tool-call",
      messageId: "a1",
      part: { type: "tool-call", toolCallId: "c1", name: "bash", input: {}, partial: true },
    } as AgentStreamEvent);
    run.emit({
      type: "tool-call",
      messageId: "a1",
      part: { type: "tool-call", toolCallId: "c1", name: "bash", input: { command: "ls" } },
    } as AgentStreamEvent);
    // A re-sent frame is the server's copy of a call the hook has already
    // seen — a parked sub-run's signed record rides on it — not a second call.
    run.emit({
      type: "tool-call",
      messageId: "a1",
      part: { type: "tool-call", toolCallId: "c1", name: "bash", input: { command: "ls" } },
      resent: true,
    } as AgentStreamEvent);
    run.emit({
      type: "awaiting-input",
      runId: "run_4",
      pending: [{ toolCallId: "c1", name: "bash", input: {}, kind: "approval", signature: "s" }],
    } as AgentStreamEvent);
    run.emit({
      type: "error",
      error: { code: "provider_error", message: "boom", retryable: true },
    });
    run.finish();
    await settle();

    expect(toolCalls).toEqual(["bash"]);
    expect(pendingSeen).toHaveLength(1);
    expect(errors).toEqual(["boom"]);
  });

  test("fires onToolResult once per tool result, approval record included (#1062)", async () => {
    const run = new StubAgentRun("run_4b");
    const { agent } = stubAgent(run);
    const seen: ToolResultPart[] = [];

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected onToolResult(result: ToolResultPart) {
        seen.push(result);
      }
    }

    await new Chat().stream(jsonRequest({ text: "hi" }));
    const approval = { approved: true, at: "2026-10-28T00:00:00.000Z", by: "user:1" };
    run.emit({
      type: "tool-result",
      messageId: "a1",
      part: { type: "tool-result", toolCallId: "c1", name: "bash", status: "ok", output: 1, approval },
    } as AgentStreamEvent);
    run.emit({
      type: "tool-result",
      messageId: "a1",
      part: { type: "tool-result", toolCallId: "c2", name: "bash", status: "denied", cause: "stopped" },
    } as AgentStreamEvent);
    run.finish();
    await settle();

    expect(seen.map((part) => [part.toolCallId, part.status])).toEqual([
      ["c1", "ok"],
      ["c2", "denied"],
    ]);
    expect(seen[0]!.approval).toEqual(approval);
  });

  test("onToolResult from defineAgentHooks", async () => {
    const run = new StubAgentRun("run_4c");
    const { agent } = stubAgent(run);
    const seen: string[] = [];

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      hooks = defineAgentHooks({
        onToolResult: (result) => {
          seen.push(result.toolCallId);
        },
      });
    }

    await new Chat().stream(jsonRequest({ text: "hi" }));
    run.emit({
      type: "tool-result",
      messageId: "a1",
      part: { type: "tool-result", toolCallId: "c9", name: "bash", status: "ok", output: 1 },
    } as AgentStreamEvent);
    run.finish();
    await settle();

    expect(seen).toEqual(["c9"]);
  });

  test("a hook that throws is reported and the run survives it", async () => {
    const run = new StubAgentRun("run_5");
    const { agent } = stubAgent(run);
    const reported: unknown[] = [];

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = new MemoryAgentStore();
      protected onMessage(): void {
        throw new Error("the app's database is down");
      }
      protected reportHookFailure(error: unknown) {
        reported.push(error);
      }
    }

    const controller = new Chat();
    const { threadId } = await controller.store.createThread({});
    await controller.stream(jsonRequest({ threadId, text: "hi" }));
    run.finish({
      messages: [message("u1", "user", "hi"), message("a1", "assistant", "hello")],
    });
    await settle();

    expect(reported).toHaveLength(2);
    // The run still finished and the framework store still has the turn: the
    // app's failure cost the app's row, not the answer.
    expect((await controller.store.loadThread(threadId))!.map((m) => m.id)).toEqual(["u1", "a1"]);
  });
});

describe("one live run per thread", () => {
  /** A controller whose agent hands out the given runs, in order. */
  function threaded(runs: StubAgentRun[], store = new MemoryAgentStore()) {
    const queue = runs.slice();
    const seen: AgentStreamParams[] = [];
    const liveRuns = new MemoryLiveRuns();
    class Chat extends AgentController {
      agent = {
        provider: {},
        stream: (params: AgentStreamParams) => {
          seen.push(params);
          return queue.shift()!;
        },
      } as any;
      liveRuns = liveRuns;
      store = store;
    }
    return { Chat, seen, store, liveRuns };
  }

  /**
   * The issue's interleaving. A send while the first answer is streaming used
   * to abort only the connection, which no longer stops a run: the first kept
   * going, blind to the second turn; the second loaded a history without the
   * first's answer; and both appended when they finished, in whichever order
   * the model returned them. With the first slower, the thread read
   * `user2, assistant2, user1, assistant1`.
   */
  test("a second turn stops the first run and waits for its transcript to land", async () => {
    const first = new StubAgentRun("run_1");
    const second = new StubAgentRun("run_2");
    const { Chat, seen, store } = threaded([first, second]);
    const { threadId } = await store.createThread({});

    await new Chat().stream(jsonRequest({ threadId, text: "first" }));
    expect(first.stopped).toBe(false);

    // Held, not refused: this resolves only once the first run is in the store.
    let started = false;
    const pending = new Chat()
      .stream(jsonRequest({ threadId, text: "second" }))
      .then((response) => {
        started = true;
        return response;
      });
    await settle();

    expect(first.stopped).toBe(true);
    expect(started).toBe(false);
    // The second run has not been asked for, so nothing has loaded the thread
    // without the first answer in it.
    expect(seen).toHaveLength(1);

    // The provider answering in reverse order: the first run finishes last from
    // the client's point of view, but the second cannot start before it.
    first.finish({
      messages: [message("u1", "user", "first"), message("a1", "assistant", "one…")],
    });
    const response = await pending;
    expect(response.headers.get("X-Stub-Run")).toBe("run_2");
    expect(seen[1]!.messages.map((m) => m.id)).toEqual(["u1", "a1"]);

    second.finish({
      messages: [message("u2", "user", "second"), message("a2", "assistant", "two")],
    });
    await settle();

    expect((await store.loadThread(threadId)).map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);
  });

  /**
   * Two turns arriving together both see the same live run, both stop it and
   * both wait for it; without the lock both then start, and the third answer
   * never sees the second turn — the same race, one message later.
   */
  test("a third turn waits for the second, not just for the first", async () => {
    const runs = [new StubAgentRun("run_1"), new StubAgentRun("run_2"), new StubAgentRun("run_3")];
    const { Chat, seen, store } = threaded(runs);
    const { threadId } = await store.createThread({});

    await new Chat().stream(jsonRequest({ threadId, text: "first" }));
    const second = new Chat().stream(jsonRequest({ threadId, text: "second" }));
    const third = new Chat().stream(jsonRequest({ threadId, text: "third" }));
    await settle();
    expect(seen).toHaveLength(1);

    runs[0]!.finish({
      messages: [message("u1", "user", "first"), message("a1", "assistant", "one")],
    });
    await second;
    await settle();
    // The third found the second registered and stopped that, rather than
    // starting alongside it.
    expect(seen).toHaveLength(2);
    expect(runs[1]!.stopped).toBe(true);

    runs[1]!.finish({
      messages: [message("u2", "user", "second"), message("a2", "assistant", "two")],
    });
    await third;
    expect(seen[2]!.messages.map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);

    runs[2]!.finish({
      messages: [message("u3", "user", "third"), message("a3", "assistant", "three")],
    });
    await settle();
    expect((await store.loadThread(threadId)).map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
      "u3",
      "a3",
    ]);
  });

  /**
   * What the next turn waits for is the transcript in the store, not the app's
   * hooks on it. Those are the app's own: an `onStreamComplete` that writes to
   * something slow would be paid by every later turn, and one that never
   * settles would hold the thread and every turn queued on it, each an open
   * connection.
   */
  test("a hook that never settles does not hold the thread", async () => {
    const first = new StubAgentRun("run_1");
    const second = new StubAgentRun("run_2");
    const { Chat, seen, store } = threaded([first, second]);
    class Hanging extends Chat {
      protected onStreamComplete(): Promise<void> {
        return new Promise(() => {});
      }
    }
    const { threadId } = await store.createThread({});

    await new Hanging().stream(jsonRequest({ threadId, text: "first" }));
    const pending = new Hanging().stream(jsonRequest({ threadId, text: "second" }));
    await settle();

    first.finish({
      messages: [message("u1", "user", "first"), message("a1", "assistant", "one")],
    });
    const response = await pending;
    expect(response.headers.get("X-Stub-Run")).toBe("run_2");
    // Started on the stored transcript: the wait was for the append, and only
    // for the append.
    expect(seen[1]!.messages.map((m) => m.id)).toEqual(["u1", "a1"]);
    expect((await store.loadThread(threadId)).map((m) => m.id)).toEqual(["u1", "a1"]);
    second.finish();
  });

  /**
   * Send, send again, then stop. The second turn is waiting behind the first
   * run's unwind, and until it starts there is no run for `/stop` to find by
   * `clientRunId`. Falling through to `threadId` found the first run, already
   * stopping, answered `{ stopped: true }`, and the second turn started anyway
   * once the first unwound — unwatched, billing, and with no handle left on the
   * client, which had let go of the request and never saw its `run-start`.
   */
  test("a stop that names a turn still waiting its place ends it before it starts", async () => {
    const runs = [new StubAgentRun("run_1"), new StubAgentRun("run_2")];
    const { Chat, seen, store } = threaded(runs);
    const { threadId } = await store.createThread({});

    await new Chat().stream(jsonRequest({ threadId, clientRunId: "c1", text: "first" }));
    const waiting = new Chat().stream(jsonRequest({ threadId, clientRunId: "c2", text: "second" }));
    await settle();
    expect(seen).toHaveLength(1);

    // What `useChat.stop()` sends for a turn whose `run-start` never came.
    expect(await new Chat().stop(jsonRequest({ threadId, clientRunId: "c2" }))).toEqual({
      stopped: true,
    });

    runs[0]!.finish({
      messages: [message("u1", "user", "first"), message("a1", "assistant", "one")],
    });
    const response = await waiting;
    expect(response.status).toBe(409);
    expect(((await response.json()) as any).error.code).toBe("stopped");
    // The model was never asked, and nothing was registered for `/stop` to
    // have missed.
    expect(seen).toHaveLength(1);

    // And the thread is free: the next turn starts as usual.
    await new Chat().stream(jsonRequest({ threadId, clientRunId: "c3", text: "third" }));
    expect(seen).toHaveLength(2);
    expect(seen[1]!.messages.map((m) => m.id)).toEqual(["u1", "a1"]);
    runs[1]!.finish();
  });

  test("a finished run still within its ttl holds nothing up", async () => {
    const first = new StubAgentRun("run_1");
    const second = new StubAgentRun("run_2");
    const { Chat, seen, store } = threaded([first, second]);
    const { threadId } = await store.createThread({});

    await new Chat().stream(jsonRequest({ threadId, text: "first" }));
    first.finish({ messages: [message("u1", "user", "first")] });
    await settle();

    await new Chat().stream(jsonRequest({ threadId, text: "second" }));
    expect(seen).toHaveLength(2);
    second.finish();
  });

  test("stateless turns are not serialized: there is no thread to hold", async () => {
    const first = new StubAgentRun("run_1");
    const second = new StubAgentRun("run_2");
    const { Chat, seen } = threaded([first, second]);

    await new Chat().stream(jsonRequest({ text: "first" }));
    await new Chat().stream(jsonRequest({ text: "second" }));

    expect(seen).toHaveLength(2);
    expect(first.stopped).toBe(false);
    first.finish();
    second.finish();
  });
});

describe("AgentController.attach", () => {
  function attachable(runId = "run_a") {
    const run = new StubAgentRun(runId);
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      // These tests are about the live-run map and name their threads by hand;
      // a store whose ids are the client's is the one that takes a hand-picked
      // id as a conversation rather than a 404.
      store = new MemoryAgentStore({ clientOwnedIds: true });
    }
    return { run, controller: new Chat() };
  }

  test("returns exactly the tail from the requested cursor", async () => {
    const { run, controller } = attachable();
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    for (const delta of ["a", "b", "c", "d"]) {
      run.emit({ type: "text-delta", messageId: "m1", delta });
    }
    run.finish();
    await settle();

    const response = await controller.attach(jsonRequest({ threadId: "t1", from: 3 }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");

    const body = await readSse(response);
    expect(body).toContain("id: 3");
    expect(body).toContain("id: 4");
    expect(body).not.toContain("id: 2");
    expect(body).toContain('"delta":"c"');
    expect(body).not.toContain('"delta":"b"');
  });

  test("takes Last-Event-ID as the cursor when the body names none", async () => {
    const { run, controller } = attachable("run_b");
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    for (const delta of ["a", "b", "c"]) {
      run.emit({ type: "text-delta", messageId: "m1", delta });
    }
    run.finish();
    await settle();

    // The header names the last event *received*, so resuming means one past it.
    const response = await controller.attach(
      jsonRequest({ threadId: "t1" }, { "Last-Event-ID": "1" }),
    );
    const body = await readSse(response);
    expect(body).toContain("id: 2");
    expect(body).not.toContain("id: 1");
    expect(body).not.toContain("id: 0");
  });

  // `useChat` sends `cursor` (the last frame it APPLIED) and `runId` (the run
  // that number counts within). The controller was written against `from` and
  // `Last-Event-ID` alone, so the four tests below are the seam between the two
  // halves, which never met until the stack was assembled.
  test("takes the client's `cursor` as one-past, the way Last-Event-ID is read", async () => {
    const { run, controller } = attachable("run_cur");
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    for (const delta of ["a", "b", "c", "d"]) {
      run.emit({ type: "text-delta", messageId: "m1", delta });
    }
    run.finish();
    await settle();

    const response = await controller.attach(
      jsonRequest({ threadId: "t1", cursor: 2, runId: "run_cur" }),
    );
    const body = await readSse(response);
    expect(body).toContain("id: 3");
    expect(body).not.toContain("id: 2");
    expect(body).toContain('"delta":"c"');
    expect(body).not.toContain('"delta":"b"');
  });

  test("reads cursor -1 as no position at all, so a long run does not 410", async () => {
    const { run, controller } = attachable("run_neg");
    const liveRuns = new MemoryLiveRuns({ maxFrames: 8 });
    (controller as { liveRuns: MemoryLiveRuns }).liveRuns = liveRuns;
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    // Past the buffer, so frame 0 is long gone. This is the mount-time reattach
    // the route exists for: a client with no restored cursor sends -1, and
    // reading that as "frame 0" would 410 exactly the runs worth rescuing.
    for (let i = 0; i < 40; i++) {
      run.emit({ type: "text-delta", messageId: "m1", delta: String(i) });
    }
    run.finish();
    await settle();

    const response = await controller.attach(
      jsonRequest({ threadId: "t1", cursor: -1, runId: "run_neg" }),
    );
    expect(response.status).toBe(200);
    const body = await readSse(response);
    expect(body).toContain("id: 40");
  });

  test("forfeits a cursor that counts within a run which is not the live one", async () => {
    const { run, controller } = attachable("run_two");
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    for (const delta of ["a", "b", "c", "d"]) {
      run.emit({ type: "text-delta", messageId: "m1", delta });
    }
    run.finish();
    await settle();

    // The client applied frames of an EARLIER run on this thread. seq restarts
    // in every run, so honouring that 2 here would swallow the head of a run it
    // has seen nothing of.
    const response = await controller.attach(
      jsonRequest({ threadId: "t1", cursor: 2, runId: "run_one" }),
    );
    const body = await readSse(response);
    expect(body).toContain("id: 1");
    expect(body).toContain('"delta":"a"');
  });

  test("an absent runId is an older question, not a wrong answer", async () => {
    const { run, controller } = attachable("run_bare");
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    for (const delta of ["a", "b", "c", "d"]) {
      run.emit({ type: "text-delta", messageId: "m1", delta });
    }
    run.finish();
    await settle();

    // `from` and `Last-Event-ID` predate the cursor/runId pairing and carry no
    // run; an EventSource reconnecting on its own will never grow one. They
    // must keep resuming rather than being read as a mismatch.
    const body = await readSse(await controller.attach(jsonRequest({ threadId: "t1", from: 3 })));
    expect(body).toContain("id: 3");
    expect(body).not.toContain("id: 2");
  });

  test("misses explicitly when no run is in flight in this process", async () => {
    const { controller } = attachable("run_c");
    const response = await controller.attach(jsonRequest({ threadId: "nothing-here" }));

    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("no_live_run");
  });

  test("answers the miss with a 204 when the client asks for it (#1211)", async () => {
    const { controller } = attachable("run_c2");
    const response = await controller.attach(
      jsonRequest({ threadId: "nothing-here", emptyMiss: true }),
    );

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  test("refuses a threadless attach", async () => {
    const { controller } = attachable("run_d");
    const response = await controller.attach(jsonRequest({}));
    expect(response.status).toBe(400);
  });

  /**
   * The case `/attach` exists for. A page reattaching on mount sends a fresh
   * POST: no `Last-Event-ID`, and no cursor of its own, because the only handle
   * it was ever given is the `threadId`. Reading that as frame 0 made every run
   * longer than the buffer — a few hundred tokens of prose — answer 410, and
   * the documented remedy of reloading the thread does not help, because the
   * store is not written until the run ends. So the user refreshed, saw
   * nothing, and the run kept spending invisibly.
   */
  test("with no cursor at all, returns the tail of a run past the buffer", async () => {
    const run = new StubAgentRun("run_long");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns({ maxFrames: 4 });
      store = new MemoryAgentStore({ clientOwnedIds: true });
    }
    const controller = new Chat();
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    for (let i = 0; i < 10; i++) {
      run.emit({ type: "text-delta", messageId: "m1", delta: String(i) });
    }
    run.finish();
    await settle();

    const response = await controller.attach(jsonRequest({ threadId: "t1" }));

    expect(response.status).toBe(200);
    const body = await readSse(response);
    expect(body).toContain("id: 7");
    expect(body).toContain("id: 10");
    expect(body).not.toContain("id: 6");
  });

  test("with no cursor and nothing dropped, returns the run from the start", async () => {
    const { run, controller } = attachable("run_short");
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    for (const delta of ["a", "b"]) {
      run.emit({ type: "text-delta", messageId: "m1", delta });
    }
    run.finish();
    await settle();

    const body = await readSse(await controller.attach(jsonRequest({ threadId: "t1" })));
    expect(body).toContain("id: 1");
    expect(body).toContain("id: 2");
  });

  test("answers 410 for a cursor the buffer has dropped", async () => {
    const run = new StubAgentRun("run_e");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns({ maxFrames: 4 });
      store = new MemoryAgentStore({ clientOwnedIds: true });
    }
    const controller = new Chat();
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    for (let i = 0; i < 10; i++) {
      run.emit({ type: "text-delta", messageId: "m1", delta: String(i) });
    }
    run.finish();
    await settle();

    // Explicitly `from: 1`: this client says its transcript starts at the run's
    // first frame, so handing it frame 7 onwards would leave a hole it cannot
    // see. That is the 410, and it is exactly the request a client with no
    // cursor is NOT making. `from: 0` is a different question — "everything you
    // still have" — and on a run that dropped nothing it is answerable.
    const response = await controller.attach(jsonRequest({ threadId: "t1", from: 1 }));
    expect(response.status).toBe(410);
    const body = (await response.json()) as { error: { code: string; oldestSeq: number } };
    expect(body.error.code).toBe("frame_cursor_evicted");
    expect(body.error.oldestSeq).toBe(7);
  });
});

describe("AgentController.stop", () => {
  test("returns as soon as the run is aborted, not when it has unwound", async () => {
    const run = new StubAgentRun("run_s");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = new MemoryAgentStore({ clientOwnedIds: true });
    }
    const controller = new Chat();
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));
    await settle();

    const resolved = await controller.stop(
      jsonRequest({ threadId: "t1", reason: "changed my mind" }),
    );

    expect(resolved).toEqual({ stopped: true });
    expect(run.stopped).toBe(true);
    expect(run.stopReason).toBe("changed my mind");
    // The run has NOT finished unwinding: `result()` is still pending, and the
    // terminal events are still to come on the run's own stream.
    const raced = await Promise.race([
      run.result().then(() => "unwound"),
      settle().then(() => "still going"),
    ]);
    expect(raced).toBe("still going");

    run.finish({ finishReason: "aborted" });
  });

  test("stops by runId as well as by thread", async () => {
    const run = new StubAgentRun("run_t");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    const controller = new Chat();
    await controller.stream(jsonRequest({ text: "hi" }));

    expect(await controller.stop(jsonRequest({ runId: "run_t" }))).toEqual({ stopped: true });
    run.finish();
  });

  test("stops a run the client named before the server had, on a stateless turn", async () => {
    const run = new StubAgentRun("run_early");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    const controller = new Chat();
    // No threadId — a stateless first turn. Between this POST and `run-start`
    // reaching the client there is no `runId` either, and that window is where
    // a user presses stop. `clientRunId` is the only handle that exists.
    await controller.stream(jsonRequest({ clientRunId: "local_run_1", text: "hi" }));

    expect(await controller.stop(jsonRequest({ clientRunId: "local_run_1" }))).toEqual({
      stopped: true,
    });
    expect(run.stopped).toBe(true);
    run.finish({ finishReason: "aborted" });
  });

  test("a clientRunId that named no run here is nothing to stop, not a crash", async () => {
    const run = new StubAgentRun("run_unknown");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    expect(await new Chat().stop(jsonRequest({ clientRunId: "local_nope" }))).toEqual({
      stopped: false,
    });
    run.finish();
  });

  test("says so rather than throwing when there is nothing to stop", async () => {
    const run = new StubAgentRun("run_u");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    expect(await new Chat().stop(jsonRequest({ threadId: "gone" }))).toEqual({ stopped: false });
    run.finish();
  });
});

describe("AgentController.upload", () => {
  test("with no scope it is the pre-attachment route, unchanged", async () => {
    // No auth, no `threadId`: `attachmentScope` answers null, nothing is kept,
    // and the answer still carries the provider's `fileId` exactly as it always
    // did. This is the compatibility case — an app that never asks for an
    // attachment id must not notice this change.
    const run = new StubAgentRun("run_v");
    const { agent, uploads } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      attachments = new MemoryAttachmentStore();
      attachmentStorage = new FakeStorage();
    }

    const controller = new Chat();
    const result = await controller.upload(uploadRequest(file("note.txt", "text/plain", "hello")));

    expect(result.fileId).toBe("file_123");
    expect(result.attachmentId).toBeUndefined();
    expect(result.destination).toBe("provider");
    // ...but it says so. The policy here was `both`, so this answer is not the
    // app's choice, and without this field it is indistinguishable from one.
    expect(result.downgraded).toBe("no_scope");
    expect(uploads).toHaveLength(1);
    expect((controller.attachmentStorage as FakeStorage).objects.size).toBe(0);
  });

  /**
   * The pair to the test above, and the reason `downgraded` exists at all: two
   * situations that were byte-identical in the answer and are opposites. Here
   * the app asked for provider-only and got it; there, the app asked to keep the
   * file and the server could not tell whose it was.
   */
  test("a deliberate provider-only policy is not marked as a downgrade", async () => {
    const run = new StubAgentRun("run_v11");
    const { agent, uploads } = stubAgent(run);
    class Chat extends ScopedChat(agent) {
      attachmentDestination() {
        return "provider" as const;
      }
    }

    const controller = new Chat();
    const result = await controller.upload(uploadRequest(file("chart.png", "image/png", "PNG")));

    expect(result.fileId).toBe("file_123");
    expect(result.attachmentId).toBeUndefined();
    expect(result.destination).toBe("provider");
    expect(result.downgraded).toBeUndefined();
    expect(uploads).toHaveLength(1);
    expect(controller.attachmentStorage.objects.size).toBe(0);
  });

  test("with a scope it keeps the bytes as well and mints an attachment id", async () => {
    const run = new StubAgentRun("run_v2");
    const { agent, uploads } = stubAgent(run);
    class Chat extends ScopedChat(agent) {}

    const controller = new Chat();
    const result = await controller.upload(uploadRequest(file("shoe.png", "image/png", "PNGDATA")));

    // Both ids, and they are not the same id.
    expect(result.fileId).toBe("file_123");
    expect(result.attachmentId).toMatch(/^gemi_att_/);
    expect(result.destination).toBe("both");
    expect(uploads).toHaveLength(1);

    const attachments = controller.handleFor("org:acme");
    const stored = await attachments.file(result.attachmentId!);
    expect(stored.name).toBe("shoe.png");
    expect(stored.type).toBe("image/png");
    expect(await stored.text()).toBe("PNGDATA");
  });

  test("the default scope is the authenticated user, read off the request context", async () => {
    const run = new StubAgentRun("run_v3");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      attachments = new MemoryAttachmentStore();
      attachmentStorage = new FakeStorage();
    }
    const controller = new Chat();
    const req = uploadRequest(file("note.txt", "text/plain", "hi"));

    const result = await RequestContext.run(req as any, async () => {
      RequestContext.getStore().setUser({ id: 7 });
      return await controller.upload(req);
    });

    expect(result.attachmentId).toBeTruthy();
    const mine = new ScopedAttachments(controller.attachments, controller.attachmentStorage, {
      key: "user:7",
    });
    expect((await mine.get(result.attachmentId!)).name).toBe("note.txt");
  });

  test("falls back to the thread when the request is not authenticated", async () => {
    const run = new StubAgentRun("run_v4");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      attachments = new MemoryAttachmentStore();
      attachmentStorage = new FakeStorage();
    }
    const controller = new Chat();
    controller.store = new MemoryAgentStore();
    const { threadId } = await controller.store.createThread({});
    const form = new FormData();
    form.set("file", file("note.txt", "text/plain", "hi"));
    form.set("threadId", threadId);

    const result = await controller.upload(uploadRequest(undefined, form));

    expect(result.attachmentId).toBeTruthy();
    const onThread = new ScopedAttachments(controller.attachments, controller.attachmentStorage, {
      key: `thread:${threadId}`,
    });
    expect((await onThread.get(result.attachmentId!)).name).toBe("note.txt");
  });

  // Without the check, any string is a scope: an anonymous caller keeps
  // writing to storage by sending a fresh id each time, and nothing sweeps it.
  test("a thread the store has never seen is not a scope", async () => {
    const run = new StubAgentRun("run_v4b");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      store = new MemoryAgentStore();
      liveRuns = new MemoryLiveRuns();
      attachments = new MemoryAttachmentStore();
      attachmentStorage = new FakeStorage();
    }
    const controller = new Chat();
    const form = new FormData();
    form.set("file", file("note.txt", "text/plain", "hi"));
    form.set("threadId", "thr_invented");

    const result = await controller.upload(uploadRequest(undefined, form));

    expect(result.attachmentId).toBeUndefined();
    expect(result.downgraded).toBe("no_scope");
    expect(result.destination).toBe("provider");
    expect((controller.attachmentStorage as FakeStorage).objects.size).toBe(0);
  });

  /**
   * THE CROSS-TENANT READ, end to end from the route.
   *
   * Both tenants upload for real, so the row the leak would return is present
   * and readable by its owner. A version of this test where initech never
   * uploaded proves nothing: "not found" would be the only answer available.
   */
  test("an attachment id from another tenant does not resolve for this one", async () => {
    const run = new StubAgentRun("run_v5");
    const { agent } = stubAgent(run);
    const Chat = ScopedChat(agent);

    const initech = new (class extends Chat {
      scopeKey = "org:initech";
    })();
    const acme = new (class extends Chat {
      scopeKey = "org:acme";
    })();
    // One store and one bucket behind both controllers, which is the situation
    // a single deployment is actually in.
    acme.attachments = initech.attachments;
    acme.attachmentStorage = initech.attachmentStorage;

    const theirs = await initech.upload(uploadRequest(file("payroll.csv", "text/csv", "SECRET")));
    const mine = await acme.upload(uploadRequest(file("mine.csv", "text/csv", "ok")));

    // The row exists and its owner can read it.
    expect(await (await initech.handleFor("org:initech").file(theirs.attachmentId!)).text()).toBe(
      "SECRET",
    );

    const asAcme = acme.handleFor("org:acme");
    expect(await (await asAcme.file(mine.attachmentId!)).text()).toBe("ok");

    // The model, prompt-injected, names initech's id inside acme's run.
    const foreign = await asAcme
      .get(theirs.attachmentId!)
      .catch((err) => err as AttachmentNotFoundError);
    const unknown = await asAcme
      .get("gemi_att_does-not-exist")
      .catch((err) => err as AttachmentNotFoundError);

    expect(foreign).toBeInstanceOf(AttachmentNotFoundError);
    // Indistinguishable from an id that never existed, or the error is an
    // enumeration oracle.
    expect(foreign.code).toBe(unknown.code);
    expect(foreign.message.replace(theirs.attachmentId!, "X")).toBe(
      unknown.message.replace("gemi_att_does-not-exist", "X"),
    );
  });

  test("a storage-only policy keeps the file away from the provider entirely", async () => {
    const run = new StubAgentRun("run_v6");
    const { agent, uploads } = stubAgent(run);
    class Chat extends ScopedChat(agent) {
      attachmentDestination() {
        return "storage" as const;
      }
    }

    const controller = new Chat();
    const result = await controller.upload(uploadRequest(file("rows.csv", "text/csv", "a,b")));

    expect(uploads).toHaveLength(0);
    expect(result.fileId).toBeUndefined();
    expect(result.attachmentId).toBeTruthy();
    expect(result.destination).toBe("storage");
  });

  test("a client hint may narrow the destination", async () => {
    const run = new StubAgentRun("run_v7");
    const { agent, uploads } = stubAgent(run);
    const controller = new (class extends ScopedChat(agent) {})();

    const form = new FormData();
    form.set("file", file("rows.csv", "text/csv", "a,b"));
    form.set("destination", "storage");

    const result = await controller.upload(uploadRequest(undefined, form));

    expect(uploads).toHaveLength(0);
    expect(result.destination).toBe("storage");
  });

  test("a client hint may not widen it, and says so rather than being ignored", async () => {
    const run = new StubAgentRun("run_v8");
    const { agent, uploads } = stubAgent(run);
    class Chat extends ScopedChat(agent) {
      attachmentDestination() {
        return "storage" as const;
      }
    }

    const form = new FormData();
    form.set("file", file("rows.csv", "text/csv", "a,b"));
    form.set("destination", "both");

    await expect(new Chat().upload(uploadRequest(undefined, form))).rejects.toThrow(
      /server's policy for it is "storage"/,
    );
    expect(uploads).toHaveLength(0);
  });

  /**
   * THE HINT THE OLD RULE LET THROUGH. `both → provider` is fewer destinations,
   * so a rule that counts them calls it narrowing — but what it removes is
   * gemi's own copy while the vendor still gets the file. An unauthenticated
   * form field does not get to overrule the app's retention decision, and
   * because the bytes do reach the provider exactly as policy said, nothing
   * would have warned about it either.
   */
  test("a client may not use the hint to stop the server keeping its own copy", async () => {
    const run = new StubAgentRun("run_v12");
    const { agent, uploads } = stubAgent(run);
    const controller = new (class extends ScopedChat(agent) {})();

    const form = new FormData();
    form.set("file", file("contract.pdf", "application/pdf", "PDF"));
    form.set("destination", "provider");

    await expect(controller.upload(uploadRequest(undefined, form))).rejects.toThrow(
      /may not ask the server to stop keeping its own copy|retention decision/,
    );
    // And it is refused before either copy is made, so a rejected hint is not a
    // half-done upload.
    expect(uploads).toHaveLength(0);
    expect(controller.attachmentStorage.objects.size).toBe(0);
  });

  /**
   * The order the doc argues for: storage first, then the provider, so that a
   * failure leaves an orphan in our own bucket rather than at a vendor whose
   * retention policy is not ours. Swapping the two `await`s passes every other
   * test in this file.
   */
  test("the vendor is never sent a file we could not keep ourselves", async () => {
    const run = new StubAgentRun("run_v13");
    const { agent, uploads } = stubAgent(run);
    const controller = new (class extends ScopedChat(agent) {})();
    controller.attachmentStorage.put = async () => {
      throw new Error("bucket is on fire");
    };

    await expect(
      controller.upload(uploadRequest(file("rows.csv", "text/csv", "a,b"))),
    ).rejects.toThrow(/bucket is on fire/);
    expect(uploads).toHaveLength(0);
  });

  test("storage with no scope is an error, not an upload that quietly did nothing", async () => {
    const run = new StubAgentRun("run_v9");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      attachments = new MemoryAttachmentStore();
      attachmentStorage = new FakeStorage();
      attachmentDestination() {
        return "storage" as const;
      }
    }
    await expect(
      new Chat().upload(uploadRequest(file("rows.csv", "text/csv", "a,b"))),
    ).rejects.toThrow(/attachmentScope/);
  });

  /**
   * `attachmentsFor` is what issue #490 hangs `ctx.attachments` off, so what it
   * answers for a request with no subject is part of the contract: `null`, and
   * nothing to fall back to. An unscoped handle is the thing that must not
   * exist.
   */
  test("attachmentsFor answers a scoped handle, or null when there is no subject", async () => {
    const run = new StubAgentRun("run_v10");
    const { agent } = stubAgent(run);
    const scoped = new (class extends ScopedChat(agent) {
      handle(req: HttpRequest<any, any>) {
        return this.attachmentsFor(req);
      }
    })();
    const unscoped = new (class extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      attachments = new MemoryAttachmentStore();
      attachmentStorage = new FakeStorage();
      handle(req: HttpRequest<any, any>) {
        return this.attachmentsFor(req);
      }
    })();

    const record = await scoped.upload(uploadRequest(file("a.txt", "text/plain", "bytes")));
    const handle = await scoped.handle(uploadRequest());
    expect(handle).toBeInstanceOf(ScopedAttachments);
    expect(await (await handle!.file(record.attachmentId!)).text()).toBe("bytes");

    expect(await unscoped.handle(uploadRequest())).toBeNull();
  });

  test("refuses a body with no file field", async () => {
    const run = new StubAgentRun("run_w");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    const raw = new Request("http://localhost/api/chat/files", {
      method: "POST",
      body: new FormData(),
    });
    await expect(new Chat().upload(new HttpRequest(raw, {}, "api", "/chat/files"))).rejects.toThrow(
      /file/,
    );
    run.finish();
  });
});

describe("AgentController.instructions", () => {
  test("is appended to the agent's own for this request", async () => {
    const run = new StubAgentRun("run_x");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      instructions() {
        return "Today is Tuesday.";
      }
    }
    await new Chat().stream(jsonRequest({ text: "hi" }));
    expect(calls[0]!.instructions).toBe("Today is Tuesday.");
    run.finish();
  });
});

/**
 * `context()` — where the controller turns its request into what the run's
 * tools are given, since the run is not given the request.
 */
describe("the agent context a controller builds", () => {
  test("is built from the request and body, and handed to the run", async () => {
    const run = new StubAgentRun("run_context");
    const { agent, calls } = stubAgent(run);
    const seen: { req?: unknown; body?: unknown; times: number } = { times: 0 };
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      context(req: any, extra: { body: Record<string, unknown> }) {
        seen.times += 1;
        seen.req = req;
        seen.body = extra.body;
        return { tenant: req.headers.get("x-tenant"), pageId: extra.body.pageId } as any;
      }
    }
    const req = jsonRequest({ turn: { text: "hi" }, pageId: "page_7" }, { "x-tenant": "acme" });

    await new Chat().stream(req);

    expect(seen.req).toBe(req);
    expect(seen.body).toEqual({ pageId: "page_7" });
    expect(calls[0]!.context).toEqual({ tenant: "acme", pageId: "page_7" });
    // And nothing request-shaped rides along beside it.
    expect(calls[0]).not.toHaveProperty("req");
    // Counted, not just captured. `seen` is overwritten on each call, so
    // without this a second invocation would look identical to one — and the
    // docblock promises once per turn to an app that may be doing real work in
    // here, a user lookup or a tenant resolve.
    expect(seen.times).toBe(1);
    run.finish();
  });

  test("runs after authorizeRequest, so it never sees a turn that was refused", async () => {
    // The docblock's other promise, and the load-bearing half: `context()` is
    // where an app reads the user the middleware authenticated, and where it is
    // invited to do real work — a user lookup, a tenant resolve. Running it
    // before the turn is vetted would do that work for a caller who is about to
    // be refused, and a reordering fails no other test in this file.
    //
    // Asserted through a refusal rather than a pair of pushes, because that is
    // the consequence that matters: `authorizeRequest` refuses by throwing.
    const run = new StubAgentRun("run_context_order");
    const { agent } = stubAgent(run);
    let contextRan = false;
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected async authorizeRequest() {
        throw new Error("nope");
      }
      context() {
        contextRan = true;
        return {} as any;
      }
    }

    await new Chat().stream(jsonRequest({ turn: { text: "hi" } })).catch(() => {});

    expect(contextRan).toBe(false);
    run.finish();
  });

  test("is an empty object when the controller does not override it", async () => {
    const run = new StubAgentRun("run_context_default");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }

    await new Chat().stream(jsonRequest({ turn: { text: "hi" } }));

    expect(calls[0]!.context).toEqual({});
    run.finish();
  });
});

/**
 * `useChat`'s `body` option, arriving where an app can read it.
 *
 * It is documented as "merged into the request body, for anything the agent's
 * controller reads off the request that is not a message" — and until this had
 * no working consumer at all. The controller reads the raw body itself, so an
 * `await req.input()` in `instructions()` answered `Body already used` and took
 * the whole turn with it; tools run after the request is gone entirely.
 */
describe("the request body an app sent with the turn", () => {
  const chatWith = (seen: { body?: unknown }) => {
    const run = new StubAgentRun("run_body");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      instructions(_req: any, extra: { body: Record<string, unknown> }) {
        seen.body = extra.body;
      }
    }
    return { Chat, calls, run };
  };

  test("reaches instructions() without the keys the turn envelope owns", async () => {
    const seen: { body?: unknown } = {};
    const { Chat, run } = chatWith(seen);
    const controller = new Chat();
    // A real thread, so `threadId` is one the store knows: sending an unknown
    // one is refused before `instructions()` runs, and the test would then be
    // asserting on a turn that never started.
    const { threadId } = await controller.store.createThread({});

    await controller.stream(
      jsonRequest({
        turn: { text: "hi" },
        threadId,
        clientRunId: "crid_1",
        messages: [],
        pageId: "page_7",
        selectedComponent: "hero",
      }),
    );

    expect(seen.body).toEqual({ pageId: "page_7", selectedComponent: "hero" });
    run.finish();
  });

  test("and reaches every tool of the run as ctx.body", async () => {
    const seen: { body?: unknown } = {};
    const { Chat, calls, run } = chatWith(seen);

    await new Chat().stream(jsonRequest({ turn: { text: "hi" }, pageId: "page_7" }));

    // The same object `instructions()` saw, so the two cannot disagree about
    // what the client sent.
    expect(calls[0]!.body).toEqual({ pageId: "page_7" });
    expect(calls[0]!.body).toBe(seen.body);
    run.finish();
  });

  test("is an empty object, not undefined, when the client sent none", async () => {
    const seen: { body?: unknown } = {};
    const { Chat, calls, run } = chatWith(seen);

    await new Chat().stream(jsonRequest({ turn: { text: "hi" } }));

    expect(seen.body).toEqual({});
    expect(calls[0]!.body).toEqual({});
    run.finish();
  });

  test("carries a __proto__ key as data, rather than as a prototype change", async () => {
    // `JSON.parse` makes `__proto__` an own property and `Object.entries` hands
    // it over like any other key; assigning it with `[]` would run
    // `Object.prototype`'s setter and repoint the prototype of the object the
    // app is about to read, from a value the client chose.
    const seen: { body?: any } = {};
    const { Chat, run } = chatWith(seen);

    // Written as raw JSON text, not via an object literal: `{ __proto__: ... }`
    // in a literal sets the prototype instead of creating a key, so
    // `JSON.stringify` would never have put it on the wire.
    await new Chat().stream(rawRequest('{"turn":{"text":"hi"},"__proto__":{"polluted":true}}'));

    expect(seen.body.polluted).toBeUndefined();
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(seen.body)).toBe(Object.prototype);
    expect(Object.keys(seen.body)).toEqual(["__proto__"]);
    run.finish();
  });

  /**
   * The bare form, where `toClientTurn` reads the turn off the top level. Those
   * three names are the framework's there and the app's when an envelope is
   * present, which is why one predicate decides it for both.
   */
  test("hides the turn's own fields when the turn came in bare", async () => {
    const seen: { body?: unknown } = {};
    const { Chat, run } = chatWith(seen);

    await new Chat().stream(
      jsonRequest({ text: "hi", toolResults: [], files: [], pageId: "page_7" }),
    );

    expect(seen.body).toEqual({ pageId: "page_7" });
    run.finish();
  });

  test("but keeps a top-level text when the turn had an envelope of its own", async () => {
    const seen: { body?: unknown } = {};
    const { Chat, run } = chatWith(seen);

    await new Chat().stream(jsonRequest({ turn: { text: "hi" }, text: "the app's own field" }));

    expect(seen.body).toEqual({ text: "the app's own field" });
    run.finish();
  });
});

/**
 * A controller that will not run a turn for just anyone (#542). A stateless
 * turn is a general-purpose chat on the app's bill for any caller the route
 * lets through, so both refusals have to land before the provider is called.
 */
describe("refusing a turn", () => {
  test("requireThread answers 400 to a stateless turn, before anything runs", async () => {
    const run = new StubAgentRun("run_stateless");
    const { agent, calls } = stubAgent(run);
    let instructed = false;
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected requireThread = true;
      instructions() {
        instructed = true;
      }
    }

    const response = await new Chat().stream(jsonRequest({ text: "hi" }));

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("thread_required");
    expect(calls).toHaveLength(0);
    expect(instructed).toBe(false);
    run.finish();
  });

  test("requireThread still runs a threaded turn", async () => {
    const run = new StubAgentRun("run_threaded");
    const { agent, calls } = stubAgent(run);
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = store;
      protected requireThread = true;
    }

    await new Chat().stream(jsonRequest({ threadId, text: "hi" }));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.threadId).toBe(threadId);
    run.finish();
  });

  test("authorizeRequest refuses a turn by throwing, before the thread is loaded", async () => {
    const run = new StubAgentRun("run_refused");
    const { agent, calls } = stubAgent(run);
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    const seen: unknown[] = [];
    let loaded = false;
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = Object.assign(Object.create(store), {
        loadThread: async (id: string) => {
          loaded = true;
          return store.loadThread(id);
        },
      });
      protected async authorizeRequest(_req: HttpRequest<any, any>, params: unknown) {
        seen.push(params);
        throw new InsufficientPermissionsError();
      }
    }

    await expect(new Chat().stream(jsonRequest({ threadId, text: "hi" }))).rejects.toBeInstanceOf(
      InsufficientPermissionsError,
    );

    expect(seen).toEqual([{ route: "stream", threadId, body: {} }]);
    // Ahead of the load: a refused caller does not learn whether it exists.
    expect(loaded).toBe(false);
    expect(calls).toHaveLength(0);
    run.finish();
  });

  test("authorizeRequest returning lets the turn run", async () => {
    const run = new StubAgentRun("run_allowed");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected async authorizeRequest() {}
    }

    await new Chat().stream(jsonRequest({ text: "hi" }));

    expect(calls).toHaveLength(1);
    run.finish();
  });

  test("a stop pressed while authorizeRequest waits ends the turn before it runs", async () => {
    // The app's check is a yield — a database read — and the turn's only
    // handle during it is its `clientRunId`. `/stop` has to find it there, or
    // it answers for nothing and the turn then runs unwatched.
    const run = new StubAgentRun("run_waiting");
    const { agent, calls } = stubAgent(run);
    let release!: () => void;
    const checked = new Promise<void>((resolve) => (release = resolve));
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected async authorizeRequest(_req: HttpRequest<any, any>, { route }: { route: string }) {
        if (route === "stream") await checked;
      }
    }
    const controller = new Chat();

    const turn = controller.stream(jsonRequest({ clientRunId: "waiting", text: "hi" }));
    await settle();
    expect(await controller.stop(jsonRequest({ clientRunId: "waiting" }))).toEqual({
      stopped: true,
    });
    release();

    const response = await turn;
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("stopped");
    expect(calls).toHaveLength(0);
    run.finish();
  });

  test("attach, stop and upload are refused by it too, before they touch a run or the store", async () => {
    const run = new StubAgentRun("run_owned");
    const { agent } = stubAgent(run);
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    const seen: unknown[] = [];
    let refuse = false;
    let loaded = false;
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = Object.assign(Object.create(store), {
        loadThread: async (id: string) => {
          loaded = true;
          return store.loadThread(id);
        },
      });
      protected async authorizeRequest(_req: HttpRequest<any, any>, params: unknown) {
        seen.push(params);
        if (refuse) throw new InsufficientPermissionsError();
      }
    }
    const controller = new Chat();
    await controller.stream(jsonRequest({ threadId, text: "hi" }));
    seen.length = 0;
    loaded = false;
    refuse = true;

    // The owner's run is live, and none of these reach it.
    await expect(controller.attach(jsonRequest({ threadId }))).rejects.toBeInstanceOf(
      InsufficientPermissionsError,
    );
    await expect(controller.stop(jsonRequest({ threadId }))).rejects.toBeInstanceOf(
      InsufficientPermissionsError,
    );
    const form = new FormData();
    form.set("threadId", threadId);
    await expect(
      controller.upload(uploadRequest(new File(["x"], "a.txt", { type: "text/plain" }), form)),
    ).rejects.toBeInstanceOf(InsufficientPermissionsError);

    expect(seen).toEqual([
      { route: "attach", threadId },
      { route: "stop", threadId },
      { route: "upload", threadId, body: {} },
    ]);
    expect(loaded).toBe(false);
    expect(run.stopped).toBe(false);
    run.finish();
  });
});

describe("the request body", () => {
  test("accepts a charset on the content type, which several clients send", async () => {
    const run = new StubAgentRun("run_y");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    const raw = new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ text: "hi" }),
    });
    const response = await new Chat().stream(new HttpRequest(raw, {}, "api", "/chat"));
    expect(response.status).toBe(200);
    expect(calls[0]!.turn).toEqual({ text: "hi" });
    run.finish();
  });

  /** Media types are case-insensitive, and some proxies rewrite them. */
  test("matches the content type without regard to case", async () => {
    const run = new StubAgentRun("run_case");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    const response = await new Chat().stream(
      rawRequest(JSON.stringify({ text: "hi" }), "Application/JSON; charset=UTF-8"),
    );
    expect(response.status).toBe(200);
    expect(calls[0]!.turn).toEqual({ text: "hi" });
    run.finish();
  });

  /**
   * The CSRF shape: a cross-site `<form enctype="text/plain">` whose single
   * field is named `{"text":"` and valued `"}` posts exactly this body, and the
   * browser sends it without a preflight. Parsing it would let any page on the
   * web take a turn on a logged-in user's conversation. The refusal comes
   * before the body is looked at, so it is the same for one that is valid JSON
   * as for one that is not.
   */
  test("refuses a body that is not application/json with a 415", async () => {
    const run = new StubAgentRun("run_415");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }

    const response = await new Chat().stream(rawRequest('{"text":"hi"}', "text/plain"));
    expect(response.status).toBe(415);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("unsupported_media_type");
    expect(body.error.message).toContain("application/json");
    // No run was started for it.
    expect(calls).toHaveLength(0);

    // The last one begins with the accepted bytes and is still another type.
    for (const contentType of [
      "application/x-www-form-urlencoded",
      "multipart/form-data",
      "application/json-seq",
    ]) {
      expect((await new Chat().stream(rawRequest("text=hi", contentType))).status).toBe(415);
    }
    expect(calls).toHaveLength(0);
    run.finish();
  });

  /**
   * A body with no type at all. Bun's `Request` leaves a string body untyped,
   * which is what this builds; a browser would have filled in
   * `text/plain;charset=UTF-8`, which the test above refuses the same way.
   */
  test("refuses a body that carries no content type at all", async () => {
    const run = new StubAgentRun("run_notype");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    const raw = new Request("http://localhost/api/chat", {
      method: "POST",
      body: JSON.stringify({ text: "hi" }),
    });
    expect(raw.headers.get("Content-Type")).toBeNull();
    const response = await new Chat().stream(new HttpRequest(raw, {}, "api", "/chat"));
    expect(response.status).toBe(415);
    expect(calls).toHaveLength(0);
    run.finish();
  });

  test("attach and stop hold the body to the same type", async () => {
    const run = new StubAgentRun("run_415b");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    const controller = new Chat();
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    const attached = await controller.attach(
      rawRequest(JSON.stringify({ threadId: "t1" }), "text/plain"),
    );
    expect(attached.status).toBe(415);

    const stopped = await controller.stop(
      rawRequest(JSON.stringify({ runId: "run_415b" }), "text/plain"),
    );
    expect(stopped).toBeInstanceOf(Response);
    expect((stopped as Response).status).toBe(415);
    expect(run.stopped).toBe(false);

    run.finish();
  });

  /**
   * A truncated proxy response and a mis-serialized client both land here. They
   * used to read as an empty turn, so `stream` billed a model call with no
   * history and no turn and dropped the user's message — which presents as the
   * model hallucinating rather than as an error.
   */
  test("refuses an unparseable body instead of billing an empty run", async () => {
    const run = new StubAgentRun("run_bad");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }

    const response = await new Chat().stream(rawRequest('{"text": "hi"'));

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_request");
    // The point: no run was ever started.
    expect(calls).toHaveLength(0);
    run.finish();
  });

  test("refuses a JSON array, which typeof would have let through", async () => {
    const run = new StubAgentRun("run_arr");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }

    expect((await new Chat().stream(rawRequest("[1,2,3]"))).status).toBe(400);
    expect((await new Chat().stream(rawRequest("null"))).status).toBe(400);
    expect(calls).toHaveLength(0);
    run.finish();
  });

  test("attach and stop refuse a malformed body too", async () => {
    const run = new StubAgentRun("run_bad2");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = new MemoryAgentStore({ clientOwnedIds: true });
    }
    const controller = new Chat();
    await controller.stream(jsonRequest({ threadId: "t1", text: "hi" }));

    expect((await controller.attach(rawRequest("{oops"))).status).toBe(400);

    // Not `{ stopped: false }`: that means "there was nothing to stop", and a
    // client that believes it stops asking while the run keeps going.
    const stopped = await controller.stop(rawRequest("{oops"));
    expect(stopped).toBeInstanceOf(Response);
    expect((stopped as Response).status).toBe(400);
    expect(run.stopped).toBe(false);

    run.finish();
  });

  /** An empty body is a real request — a turn that just lets the model continue
   *  — and stays a 200. Only a body that arrived and would not parse is a 400. */
  test("still accepts a request with no body at all", async () => {
    const run = new StubAgentRun("run_empty");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    const raw = new Request("http://localhost/api/chat", { method: "POST" });
    const response = await new Chat().stream(new HttpRequest(raw, {}, "api", "/chat"));

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.turn).toBeUndefined();
    run.finish();
  });

  test("accepts the nested turn form too", async () => {
    const run = new StubAgentRun("run_z");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }
    await new Chat().stream(
      jsonRequest({
        turn: { text: "yes", toolResults: [{ toolCallId: "c1", signature: "s", approve: true }] },
      }),
    );
    expect(calls[0]!.turn).toEqual({
      text: "yes",
      toolResults: [{ toolCallId: "c1", signature: "s", approve: true }],
    });
    run.finish();
  });
});

/**
 * An injected message is one nobody typed, and that is what makes it dangerous.
 *
 * Every other message on the stream is either the client's own (so the client
 * already has it and needs no event) or the assistant's (so it arrives as
 * `message-start` / deltas / `message-end` like everything else). A file a tool
 * showed the model is neither: it appears in the middle of an answer, authored
 * by the server, and a client that is not told about it renders a conversation
 * the server does not have. The failure is #470's shape — a live watcher and a
 * reattached one holding different transcripts — and it is invisible to
 * whichever of the two you happen to be looking at.
 */
describe("a file a tool showed the model, seen through the route", () => {
  function designer() {
    const render = AgentTool.create({
      name: "render",
      description: "Renders a chart",
      inputSchema: s.object({}),
      outputSchema: s.object({ attachmentId: s.string() }),
      execute: async (_input, ctx) => {
        const attachment = await ctx.attachments.put(new Blob(["PNGDATA"], { type: "image/png" }), {
          name: "chart.png",
          showModel: true,
        });
        return { attachmentId: attachment.id };
      },
    });
    const provider = fakeProvider(
      [{ type: "tool-call", toolCallId: "c1", name: "render", args: "{}" }, finish()],
      [{ type: "text-delta", delta: "looks good" }, finish()],
    );
    return Agent.create({ name: "designer", provider, tools: [render] });
  }

  test("an /attach replay reproduces it identically to the live stream", async () => {
    class Chat extends ScopedChat(designer()) {
      store = new MemoryAgentStore({ clientOwnedIds: true });
    }
    const controller = new Chat();

    const live = await eventsOf(
      await controller.stream(jsonRequest({ threadId: "t1", text: "make me a chart" })),
    );
    await settle();
    // The whole run from the first frame, which is what a client that dropped
    // before the injection asks for.
    const replayed = await eventsOf(
      await controller.attach(jsonRequest({ threadId: "t1", from: 1 })),
    );

    // Frame for frame, in the same order. This half of the test is weaker than
    // it looks and it is worth saying so: `attach` replays the run's own frame
    // buffer, which is the object the live SSE serialized, so within ONE run the
    // two cannot disagree about anything the run did not re-derive at
    // serialization time. What it does pin is that nothing on this path is
    // re-derived — no frame renumbered, none dropped for a reattaching reader,
    // and the injected message carried whole rather than reassembled from the
    // store.
    expect(replayed.map((event) => event.type)).toEqual(live.map((event) => event.type));

    // And equal event by event, with ONE carve-out that is not this change's:
    // the frame buffer holds the emitted event object, and a `tool-call` frame
    // holds the live `ToolCallPart`, so anything written onto that part while
    // the tool runs — `nested` since sub-agents existed, `attachments` now — is
    // absent from the bytes a live reader got and present in the bytes a
    // replay produces. It converges rather than diverging (the reducer merges a
    // tool-call frame and keeps what it does not mention), so it is left alone
    // here and written up in the handoff rather than fixed in passing.
    const comparable = (events: AgentStreamEvent[]) =>
      events.filter((event) => event.type !== "tool-call");
    expect(comparable(replayed)).toEqual(comparable(live));

    // Which leaves the assertion this test exists for: a message nobody typed,
    // byte for byte the same to a client that watched and a client that came
    // back.
    const liveMessages = live.filter((event) => event.type === "message");
    expect(replayed.filter((event) => event.type === "message")).toEqual(liveMessages);

    const injected = live.filter((event) => event.type === "message") as any[];
    expect(injected).toHaveLength(1);
    expect(injected[0].message.role).toBe("user");
    expect(injected[0].message.content).toEqual([
      {
        type: "file",
        fileId: "file_1",
        name: "chart.png",
        mimeType: "image/png",
        attachmentId: expect.stringMatching(/^gemi_att_/),
      },
    ]);

    // And after the result, not between the call and it.
    const types = live.map((event) => event.type);
    expect(types.indexOf("message")).toBeGreaterThan(types.indexOf("tool-result"));

    // The store holds the same message the stream announced — the fourth place
    // it has to appear, and the one a refresh reads instead of reattaching.
    const stored = await controller.store.loadThread("t1");
    const storedInjected = stored!.filter((message) =>
      message.content.some((part: any) => part.type === "file" && part.attachmentId),
    );
    expect(storedInjected).toEqual([injected[0].message]);

    // The bytes are still resolvable through the scope, under the id the tool
    // returned — and, since #500, the id the model is told beside the file.
    const attachmentId = (injected[0].message.content[0] as any).attachmentId;
    const file = await controller.handleFor("org:acme").file(attachmentId);
    expect(await file.text()).toBe("PNGDATA");

    // And the memo on the tool call names THIS message rather than describing
    // one. That is what makes the id an identity and not a decoration: the id
    // and the timestamp are minted when `put` returns and written onto the
    // record, so the next turn — which re-enters the tool from the top and
    // replays the `put` — reproduces this message instead of a twin the client
    // would render as a second copy of the same picture. Mint them in
    // `queueShown` instead and the record and the stream stop agreeing, which
    // is what fails here. (That the replay itself honours the record is pinned
    // where a replay actually happens, in `Agent.test.ts`; the live-versus-
    // replay comparison above cannot pin it, because both sides are serialized
    // from one run's single frame buffer.)
    const memo = stored!
      .flatMap((message) => message.content)
      .find((part: any) => part.type === "tool-call" && part.toolCallId === "c1") as any;
    expect(memo.attachments).toHaveLength(1);
    expect(memo.attachments[0].shown).toEqual({
      fileId: "file_1",
      messageId: injected[0].message.id,
      createdAt: injected[0].message.createdAt,
    });
  });
});

/**
 * #500, from upload to tool. A user uploads a product image and asks for a
 * product to be made from it; the tool takes the image by id. Before, the
 * model saw the picture and had no id to give, and a storage-only upload could
 * not be part of a turn at all.
 */
describe("a user's upload, named to the model and handed to a tool", () => {
  function shop() {
    const seen: string[] = [];
    const createProduct = AgentTool.create({
      name: "create_product",
      description: "Creates a product from an image",
      inputSchema: s.object({ imageId: s.string(), specsId: s.string() }),
      outputSchema: s.object({ ok: s.boolean() }),
      execute: async (input, ctx) => {
        for (const id of [input.imageId, input.specsId]) {
          const file = await ctx.attachments.file(id);
          seen.push(`${file.name}:${await file.text()}`);
        }
        return { ok: true };
      },
    });
    return { seen, createProduct };
  }

  test("both ids travel with the turn, the model is told them, and the tool resolves them", async () => {
    const { seen, createProduct } = shop();
    // The provider's script is filled in once the ids exist: it plays the
    // model copying them out of the lines it was shown. The upload has to go
    // through this same provider first, so the script cannot be written up
    // front.
    const provider = fakeProvider();
    const scripts = (provider as any).scripts as ProviderEvent[][];
    const agent = Agent.create({ name: "shop", provider, tools: [createProduct] });
    const Chat = ScopedChat(agent);
    class StorageFirst extends Chat {
      attachmentDestination(file: File) {
        return file.name.endsWith(".csv") ? ("storage" as const) : ("both" as const);
      }
    }
    const controller = new StorageFirst();

    const image = await controller.upload(uploadRequest(file("product.png", "image/png", "PNG")));
    const specs = await controller.upload(uploadRequest(file("specs.csv", "text/csv", "a,b")));
    expect(image.destination).toBe("both");
    expect(specs.destination).toBe("storage");
    expect(specs.fileId).toBeUndefined();

    scripts.push(
      [
        {
          type: "tool-call",
          toolCallId: "c1",
          name: "create_product",
          args: JSON.stringify({ imageId: image.attachmentId, specsId: specs.attachmentId }),
        },
        finish(),
      ],
      [{ type: "text-delta", delta: "done" }, finish()],
    );

    const response = await controller.stream(
      jsonRequest({
        // The upload answers, passed on whole — `size` and `destination`
        // included — which is what `sendMessage({ files: [await attach(f)] })`
        // does.
        turn: { text: "make a product from these", files: [image, specs] },
      }),
    );
    expect(response.status).toBe(200);
    const events = await eventsOf(response);
    expect(events.some((event) => event.type === "error")).toBe(false);

    // What the provider would be sent for the user's turn.
    const input = toResponsesInput(provider.calls[0]!.messages, provider.capabilities);
    const user = input.find((item) => item.role === "user")!;
    expect(user.content).toEqual([
      { type: "input_text", text: "make a product from these" },
      {
        type: "input_text",
        text: `[attachment id="${image.attachmentId}" name="product.png" mimeType="image/png"]`,
      },
      { type: "input_image", file_id: image.fileId },
      {
        type: "input_text",
        text: `[attachment id="${specs.attachmentId}" name="specs.csv" mimeType="text/csv" — its contents are not shown to you; a tool can read the file by this id]`,
      },
    ]);

    // And the ids the model named resolve, in this scope, to the bytes.
    expect(seen).toEqual(["product.png:PNG", "specs.csv:a,b"]);
  });

  describe("turn.files is the client's, and is checked before anything runs", () => {
    async function send(files: unknown) {
      const run = new StubAgentRun("run_files");
      const { agent, calls } = stubAgent(run);
      class Chat extends AgentController {
        agent = agent;
        liveRuns = new MemoryLiveRuns();
      }
      const response = await new Chat().stream(jsonRequest({ turn: { text: "hi", files } }));
      run.finish();
      return { response, calls };
    }

    test.each([
      ["an entry that is not an object", ["gemi_att_1"], /turn.files\[0\] must be an object/],
      ["a non-string fileId", [{ fileId: 42 }], /turn.files\[0\].fileId must be a string/],
      [
        "a non-string attachmentId",
        [{ fileId: "file_1", attachmentId: { id: "gemi_att_1" } }],
        /attachmentId must be a string/,
      ],
      ["a non-string name", [{ fileId: "file_1", name: ["a"] }], /name must be a string/],
      [
        "an attachmentId without the prefix",
        [{ attachmentId: "att_1" }],
        /not a gemi attachment id/,
      ],
      ["a gemi id in fileId", [{ fileId: "gemi_att_1" }], /put this one in `attachmentId`/],
      ["neither id", [{ name: "a.png" }], /neither a `fileId` nor an `attachmentId`/],
      ["an empty fileId and nothing else", [{ fileId: "" }], /neither/],
      ["two empty ids", [{ fileId: "", attachmentId: "" }], /neither/],
    ])("%s is a 400, and no run starts", async (_label, files, message) => {
      const { response, calls } = await send(files);
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("invalid_request");
      expect(body.error.message).toMatch(message);
      expect(calls).toHaveLength(0);
    });

    test('the known fields pass, unknown ones are dropped, and null or "" reads as absent', async () => {
      const { response, calls } = await send([
        {
          fileId: "file_1",
          attachmentId: "gemi_att_1",
          name: "a.png",
          mimeType: "image/png",
          size: 3,
        },
        { fileId: null, attachmentId: "gemi_att_2", downgraded: "no_scope" },
        // A blank attachmentId is no attachment id, not a malformed one.
        { fileId: "file_3", attachmentId: "", name: "", mimeType: "" },
        { fileId: "", attachmentId: "gemi_att_4" },
      ]);
      expect(response.status).toBe(200);
      expect(calls[0]!.turn!.files).toStrictEqual([
        { fileId: "file_1", attachmentId: "gemi_att_1", name: "a.png", mimeType: "image/png" },
        { attachmentId: "gemi_att_2" },
        { fileId: "file_3" },
        { attachmentId: "gemi_att_4" },
      ]);
    });
  });
});

/**
 * #617: a threaded turn is written while it runs, so a process that dies
 * mid-run leaves the turn behind, marked interrupted, instead of nothing.
 *
 * A real `Agent` over a scripted provider throughout: what reaches the store
 * mid-run is what the run reports and emits, and a stub run would only report
 * what the test handed it. The tool is a real app's case: `buildPage` has saved
 * something and is still going when the process dies.
 */
describe("a turn written as it runs", () => {
  /** A `buildPage` that runs until `release` is called, which may be never. */
  function builder() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saved: string[] = [];
    const buildPage = AgentTool.create({
      name: "buildPage",
      description: "Builds the page",
      inputSchema: s.object({ title: s.string() }),
      outputSchema: s.object({ ok: s.boolean() }),
      execute: async ({ title }) => {
        saved.push(title);
        await gate;
        return { ok: true };
      },
    });
    const provider = fakeProvider(
      [
        { type: "tool-call", toolCallId: "c1", name: "buildPage", args: '{"title":"Home"}' },
        finish(),
      ],
      [{ type: "text-delta", delta: "built" }, finish()],
    );
    const agent = Agent.create({ name: "builder", provider, tools: [buildPage] });
    return { agent, provider, release, saved };
  }

  function controllerFor(agent: any, store: MemoryAgentStore, liveRuns = new MemoryLiveRuns()) {
    return class extends AgentController {
      agent = agent;
      liveRuns = liveRuns;
      store = store;
    };
  }

  /** Waits until the store holds what `done` looks for, a tick at a time. */
  async function until(done: () => Promise<boolean>) {
    for (let tick = 0; tick < 50; tick++) {
      if (await done()) return;
      await settle();
    }
    throw new Error("the store never got there");
  }

  const toolCallStored = (store: MemoryAgentStore, threadId: string) => async () =>
    ((await store.loadThread(threadId)) ?? []).some((m) =>
      m.content.some((part) => part.type === "tool-call" && !part.partial),
    );

  test("stores the user's turn and the assistant message in progress while the run is going", async () => {
    const { agent, release, saved } = builder();
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    const Chat = controllerFor(agent, store);

    const response = await new Chat().stream(jsonRequest({ threadId, text: "build my page" }));
    await until(toolCallStored(store, threadId));
    expect(saved).toEqual(["Home"]);

    const [user, assistant, ...rest] = (await store.loadThread(threadId))!;
    expect(rest).toEqual([]);
    expect(user!.role).toBe("user");
    expect(user!.content).toEqual([{ type: "text", text: "build my page" }]);
    expect(user!.finishReason).toBe("stop");
    // In progress: no finish reason, and the run writing it named.
    expect(assistant!.role).toBe("assistant");
    expect(assistant!.finishReason).toBeUndefined();
    expect(assistant!.runId).toMatch(/^run_/);
    expect(assistant!.content).toEqual([
      { type: "tool-call", toolCallId: "c1", name: "buildPage", input: { title: "Home" } },
    ]);

    // Its run is live here, so a reader sees it still being written.
    const read = (await new Chat().readThread(threadId))!;
    expect(read[1]!.finishReason).toBeUndefined();

    release();
    await eventsOf(response);
    await settle();
  });

  test("a run that completes replaces its in-progress copies with the finished messages", async () => {
    const { agent, release } = builder();
    const writes: AgentMessage[][] = [];
    class RecordingStore extends MemoryAgentStore {
      async appendMessages(threadId: string, messages: AgentMessage[]) {
        writes.push(structuredClone(messages));
        return super.appendMessages(threadId, messages);
      }
    }
    const store = new RecordingStore();
    const { threadId } = await store.createThread({});
    const Chat = controllerFor(agent, store);

    const response = await new Chat().stream(jsonRequest({ threadId, text: "build my page" }));
    await until(toolCallStored(store, threadId));
    release();
    await eventsOf(response);
    await settle();

    const held = (await store.loadThread(threadId))!;
    expect(held.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(new Set(held.map((m) => m.id)).size).toBe(held.length);
    const [, call, answer] = held;
    expect(call!.finishReason).toBe("stop");
    expect(call!.runId).toBeUndefined();
    expect(call!.content.map((part) => part.type)).toEqual(["tool-call", "tool-result"]);
    expect(answer!.finishReason).toBe("stop");
    expect(answer!.content).toEqual([{ type: "text", text: "built" }]);

    // The last write of every message is its finished copy: an in-progress
    // one never lands after it.
    const last = new Map<string, AgentMessage>();
    for (const batch of writes) for (const m of batch) last.set(m.id, m);
    for (const m of last.values()) expect(m.finishReason).toBeDefined();
    // And it was written before the run ended, not only at the end.
    expect(writes.length).toBeGreaterThan(1);
  });

  test("after a restart mid-run, the turn reads as interrupted and the model is told", async () => {
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});

    // The first process: the run gets as far as `buildPage` and never returns.
    const first = builder();
    await new (controllerFor(first.agent, store))().stream(
      jsonRequest({ threadId, text: "build my page" }),
    );
    await until(toolCallStored(store, threadId));

    // The second process: the same store, and none of the first one's runs.
    const provider = fakeProvider([{ type: "text-delta", delta: "it did" }, finish()]);
    const agent = Agent.create({ name: "builder", provider, tools: [] });
    const Chat = controllerFor(agent, store, new MemoryLiveRuns());

    const read = (await new Chat().readThread(threadId))!;
    expect(read.map((m) => m.role)).toEqual(["user", "assistant"]);
    const interrupted = read[1]!;
    expect(interrupted.finishReason).toBe("interrupted");
    expect(interrupted.runId).toMatch(/^run_/);
    expect(interrupted.content).toEqual([
      { type: "tool-call", toolCallId: "c1", name: "buildPage", input: { title: "Home" } },
      {
        type: "tool-result",
        toolCallId: "c1",
        name: "buildPage",
        status: "denied",
        cause: "interrupted",
      },
    ]);
    // A read does not write: the next turn does, under the thread's lock.
    expect((await store.loadThread(threadId))![1]!.finishReason).toBeUndefined();

    await eventsOf(await new Chat().stream(jsonRequest({ threadId, text: "did it save?" })));
    await settle();

    // The model saw the interrupted call, worded so it does not assume the
    // save never happened.
    const input = toResponsesInput(provider.calls[0]!.messages, provider.capabilities);
    const output = input.find((item) => item.type === "function_call_output") as any;
    expect(output.call_id).toBe("c1");
    expect(output.output).toMatch(/interrupted/);
    expect(output.output).toMatch(/may have run/);

    const held = (await store.loadThread(threadId))!;
    expect(held.map((m) => `${m.role}:${m.finishReason}`)).toEqual([
      "user:stop",
      "assistant:interrupted",
      "user:stop",
      "assistant:stop",
    ]);
    expect(held[1]).toEqual(interrupted);
  });

  test("settling is idempotent: a second read or turn adds nothing to the interrupted message", async () => {
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    await new (controllerFor(builder().agent, store))().stream(
      jsonRequest({ threadId, text: "build my page" }),
    );
    await until(toolCallStored(store, threadId));

    const agent = Agent.create({ name: "builder", provider: fakeProvider(), tools: [] });
    const Chat = controllerFor(agent, store, new MemoryLiveRuns());

    const once = await new Chat().readThread(threadId);
    expect(await new Chat().readThread(threadId)).toEqual(once);
    await eventsOf(await new Chat().stream(jsonRequest({ threadId, text: "again" })));
    await settle();
    await eventsOf(await new Chat().stream(jsonRequest({ threadId, text: "and again" })));
    await settle();

    const held = (await store.loadThread(threadId))!;
    expect(new Set(held.map((m) => m.id)).size).toBe(held.length);
    const results = held.flatMap((m) => m.content).filter((part) => part.type === "tool-result");
    expect(results).toHaveLength(1);
  });

  test("a start written twice leaves one copy of each message", async () => {
    // What a retried start amounts to at the store: the same messages under
    // the same ids again. A journal fed the run's report and frames twice is
    // the whole of it, replayed.
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    const { TurnJournal } = await import("./store/TurnJournal");
    const user = message("u1", "user", "build my page");
    const frames = [
      { seq: 1, event: { type: "run-start", runId: "run_1", threadId } },
      { seq: 2, event: { type: "message-start", messageId: "a1", role: "assistant" } },
      {
        seq: 3,
        event: {
          type: "tool-call",
          messageId: "a1",
          part: { type: "tool-call", toolCallId: "c1", name: "buildPage", input: {} },
        },
      },
    ] as const;

    for (let attempt = 0; attempt < 2; attempt++) {
      const journal = new TurnJournal(store, threadId, [], (err) => {
        throw err;
      });
      journal.finish(user);
      for (const frame of frames) journal.frame(frame as any);
      await journal.settled();
    }

    const held = (await store.loadThread(threadId))!;
    expect(held.map((m) => m.id)).toEqual(["u1", "a1"]);
    expect(held[1]!.runId).toBe("run_1");
    expect(held[1]!.content).toHaveLength(1);
  });

  test("isRunLive is the seam for runs this process cannot see", async () => {
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    await new (controllerFor(builder().agent, store))().stream(
      jsonRequest({ threadId, text: "build my page" }),
    );
    await until(toolCallStored(store, threadId));

    // Another instance, whose registry of running runs (#459) says it is live.
    class Elsewhere extends controllerFor(builder().agent, store, new MemoryLiveRuns()) {
      protected isRunLive() {
        return true;
      }
    }
    const read = (await new Elsewhere().readThread(threadId))!;
    expect(read[1]!.finishReason).toBeUndefined();
  });

  test("the wire is unchanged: a threaded run sends the frames a stateless one does", async () => {
    const script = (): ProviderEvent[][] => [
      [{ type: "tool-call", toolCallId: "c1", name: "noop", args: "{}" }, finish()],
      [{ type: "text-delta", delta: "done" }, finish()],
    ];
    const noop = AgentTool.create({
      name: "noop",
      description: "Does nothing",
      inputSchema: s.object({}),
      outputSchema: s.object({}),
      execute: async () => ({}),
    });
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    const threaded = await eventsOf(
      await new (controllerFor(
        Agent.create({ name: "a", provider: fakeProvider(...script()), tools: [noop] }),
        store,
      ))().stream(jsonRequest({ threadId, text: "go" })),
    );
    const stateless = await eventsOf(
      await new (controllerFor(
        Agent.create({ name: "a", provider: fakeProvider(...script()), tools: [noop] }),
        new MemoryAgentStore(),
      ))().stream(jsonRequest({ text: "go" })),
    );
    await settle();

    const shape = (events: AgentStreamEvent[]) =>
      events.map((event) => ({
        type: event.type,
        finishReason: (event as any).finishReason,
      }));
    expect(shape(threaded)).toEqual(shape(stateless));
    expect(JSON.stringify(threaded)).not.toMatch(/interrupted/);
  });

  test("a finished assistant message with nothing in it is not stored, and its in-progress copy goes (#1466)", async () => {
    const buildPage = AgentTool.create({
      name: "buildPage",
      description: "Builds the page",
      inputSchema: s.object({ title: s.string() }),
      outputSchema: s.object({ ok: s.boolean() }),
      execute: async () => ({ ok: true }),
    });
    // The last step closes with nothing to say.
    const provider = fakeProvider(
      [
        { type: "tool-call", toolCallId: "c1", name: "buildPage", args: '{"title":"Home"}' },
        finish(),
      ],
      [finish()],
    );
    const agent = Agent.create({ name: "builder", provider, tools: [buildPage] });
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    const seen: AgentMessage[] = [];
    class Chat extends controllerFor(agent, store) {
      protected onMessage(m: AgentMessage) {
        seen.push(m);
      }
    }

    await eventsOf(await new Chat().stream(jsonRequest({ threadId, text: "build my page" })));
    await settle();
    await settle();

    const thread = (await store.loadThread(threadId))!;
    expect(thread.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(thread[1]!.content.some((part) => part.type === "tool-call")).toBe(true);
    expect(thread.every((m) => m.finishReason !== undefined)).toBe(true);
    expect(seen.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("an answer with only an empty text part is not stored either (#1466)", async () => {
    const provider = fakeProvider([{ type: "text-delta", delta: "" }, finish()]);
    const agent = Agent.create({ name: "quiet", provider });
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    const Chat = controllerFor(agent, store);

    await eventsOf(await new Chat().stream(jsonRequest({ threadId, text: "hi" })));
    await settle();
    await settle();

    const thread = (await store.loadThread(threadId))!;
    expect(thread.map((m) => m.role)).toEqual(["user"]);
  });
});

/**
 * #603. A stateless chat with no user names its subject only in `body` — a page
 * builder posting `{ pageId }` — so `attachmentScope` and `authorizeRequest`
 * are handed that body, on `stream` and on `upload` both.
 */
describe("the client's body reaches attachmentScope and authorizeRequest", () => {
  /** The pages that exist. A `publicId` is a capability: holding it is access. */
  const PAGES = new Set(["pg_live"]);

  /**
   * The documented pattern: the id is looked up, and the key is built from what
   * the lookup returned — never interpolated straight from the body.
   */
  function PageChat(agent: any) {
    return class extends AgentController<any, { pageId?: string; selected?: string }> {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      attachments = new MemoryAttachmentStore();
      attachmentStorage: FakeStorage = new FakeStorage();
      scopeCalls: unknown[][] = [];
      authorized: unknown[] = [];

      protected async attachmentScope(
        req: HttpRequest<any, any>,
        threadId?: string,
        extra?: { body: { pageId?: string } },
      ) {
        this.scopeCalls.push([threadId, extra]);
        const scope = await super.attachmentScope(req, threadId);
        if (scope) return scope;
        const pageId = extra?.body.pageId;
        return pageId && PAGES.has(pageId) ? { key: `page:${pageId}` } : null;
      }

      protected authorizeRequest(_req: HttpRequest<any, any>, params: unknown) {
        this.authorized.push(params);
      }
    };
  }

  function uploadWithBody(body: unknown, f = file("hero.png", "image/png", "PNG")) {
    const form = new FormData();
    form.set("body", typeof body === "string" ? body : JSON.stringify(body));
    return uploadRequest(f, form);
  }

  test("stream hands both the app's fields, with the envelope taken out", async () => {
    const run = new StubAgentRun("run_603a");
    const { agent, calls } = stubAgent(run);
    const Chat = PageChat(agent);
    const controller = new Chat();

    await controller.stream(
      jsonRequest({ turn: { text: "hi" }, clientRunId: "c1", pageId: "pg_live", text: "mine" }),
    );
    run.finish();

    // `text` is the app's here: the turn came in an envelope.
    const body = { pageId: "pg_live", text: "mine" };
    expect(controller.authorized).toEqual([{ route: "stream", threadId: undefined, body }]);
    expect(controller.scopeCalls).toEqual([[undefined, { body }]]);
    // The same object instructions and the tools get, so they cannot disagree.
    expect((controller.scopeCalls[0]![1] as { body: unknown }).body).toBe(calls[0]!.body);
    expect(calls[0]!.attachments).not.toBeNull();
  });

  test("upload parses its body part into the same shape and hands it over", async () => {
    const run = new StubAgentRun("run_603b");
    const { agent } = stubAgent(run);
    const Chat = PageChat(agent);
    const controller = new Chat();

    const result = await controller.upload(
      uploadWithBody({ pageId: "pg_live", count: 3, threadId: "not-a-thread", text: "mine" }),
    );

    // The envelope's names are the framework's on this route too, so an app
    // field called `threadId` never shows up here and not on `stream`. `text`
    // is kept, as it is on an enveloped turn.
    const body = { pageId: "pg_live", count: 3, text: "mine" };
    expect(controller.authorized).toEqual([{ route: "upload", threadId: undefined, body }]);
    expect(controller.scopeCalls).toEqual([[undefined, { body }]]);
    expect(result.attachmentId).toMatch(/^gemi_att_/);
    expect(result.downgraded).toBeUndefined();
    run.finish();
  });

  test("an upload and the turn after it, both naming the page, resolve the same file", async () => {
    // The whole feature: no user, no thread, and the id minted on upload is one
    // a tool of the next turn can read. Neither route could see the page before.
    const run = new StubAgentRun("run_603c");
    const { agent, calls } = stubAgent(run);
    const controller = new (PageChat(agent))();

    const upload = await controller.upload(uploadWithBody({ pageId: "pg_live" }));
    await controller.stream(
      jsonRequest({ turn: { text: "use it" }, pageId: "pg_live", selected: "hero" }),
    );
    run.finish();

    const file = await calls[0]!.attachments!.file(upload.attachmentId!);
    expect(await file.text()).toBe("PNG");
  });

  test("a scope derived from a different body is a miss, not a leak", async () => {
    const run = new StubAgentRun("run_603d");
    const { agent, calls } = stubAgent(run);
    PAGES.add("pg_other");
    const controller = new (PageChat(agent))();

    const upload = await controller.upload(uploadWithBody({ pageId: "pg_live" }));
    await controller.stream(jsonRequest({ turn: { text: "x" }, pageId: "pg_other" }));
    run.finish();
    PAGES.delete("pg_other");

    await expect(calls[0]!.attachments!.file(upload.attachmentId!)).rejects.toBeInstanceOf(
      AttachmentNotFoundError,
    );
  });

  test("a page nobody minted is no scope, so the upload downgrades as before", async () => {
    const run = new StubAgentRun("run_603e");
    const { agent } = stubAgent(run);
    const controller = new (PageChat(agent))();

    const result = await controller.upload(uploadWithBody({ pageId: "pg_invented" }));
    expect(result.attachmentId).toBeUndefined();
    expect(result.downgraded).toBe("no_scope");
    run.finish();
  });

  test("no body part is an empty body, and the upload is what it was", async () => {
    const run = new StubAgentRun("run_603f");
    const { agent } = stubAgent(run);
    const controller = new (PageChat(agent))();

    const result = await controller.upload(uploadRequest(file("a.png", "image/png", "PNG")));
    expect(controller.scopeCalls).toEqual([[undefined, { body: {} }]]);
    expect(controller.authorized).toEqual([{ route: "upload", threadId: undefined, body: {} }]);
    expect(result.downgraded).toBe("no_scope");
    run.finish();
  });

  test.each([
    ["JSON that does not parse", "{pageId:", /not valid JSON/],
    ["an array", "[1,2]", /must be a JSON object/],
    ["null", "null", /must be a JSON object/],
    ["a string", '"pg_live"', /must be a JSON object/],
  ])(
    "a body part that is %s is a 400, before authorization and before any bytes move",
    async (_, part, message) => {
      const run = new StubAgentRun("run_603g");
      const { agent, uploads } = stubAgent(run);
      const controller = new (PageChat(agent))();

      const error = await controller.upload(uploadWithBody(part)).catch((err) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(message);
      // A request breaker, so the router answers it as a 400 in the shape
      // `stream`'s own 400s have, not as a 500.
      expect(error.payload.api).toEqual({
        status: 400,
        data: { error: { code: "invalid_request", message: error.message } },
      });
      expect(controller.authorized).toEqual([]);
      expect(controller.scopeCalls).toEqual([]);
      expect(uploads).toHaveLength(0);
      expect(controller.attachmentStorage.objects.size).toBe(0);
      run.finish();
    },
  );

  test("a file where the body part should be is a 400 too", async () => {
    const run = new StubAgentRun("run_603h");
    const { agent } = stubAgent(run);
    const controller = new (PageChat(agent))();
    const form = new FormData();
    form.set("body", file("body.json", "application/json", '{"pageId":"pg_live"}'));

    await expect(
      controller.upload(uploadRequest(file("a.png", "image/png", "PNG"), form)),
    ).rejects.toThrow(/must be a JSON object/);
    run.finish();
  });

  test("the body arrives as an argument because the request's own is spent", async () => {
    // The ordering this change exists for: by the time either method runs, the
    // route has read the body, and reading it again throws. The argument is
    // the only way to it.
    const run = new StubAgentRun("run_603i");
    const { agent } = stubAgent(run);
    const spent: boolean[] = [];
    class Chat extends PageChat(agent) {
      protected async attachmentScope(
        req: HttpRequest<any, any>,
        threadId?: string,
        extra?: { body: { pageId?: string } },
      ) {
        spent.push(req.rawRequest.bodyUsed);
        return super.attachmentScope(req, threadId, extra);
      }
    }
    const controller = new Chat();

    await controller.stream(jsonRequest({ turn: { text: "hi" }, pageId: "pg_live" }));
    await controller.upload(uploadWithBody({ pageId: "pg_live" }));
    run.finish();

    expect(spent).toEqual([true, true]);
    expect(controller.scopeCalls.map((c) => (c[1] as { body: unknown }).body)).toEqual([
      { pageId: "pg_live" },
      { pageId: "pg_live" },
    ]);
  });

  test("the pre-#603 workaround, cloning the body in a stream override, keeps working", async () => {
    // What an app shipped while this was open. An app upgrading must not break
    // before it gets round to deleting it.
    const run = new StubAgentRun("run_603j");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      attachments = new MemoryAttachmentStore();
      attachmentStorage = new FakeStorage();
      private pageId?: string;

      async stream(req: HttpRequest<any, any>) {
        this.pageId = (await req.rawRequest.clone().json())?.pageId;
        return super.stream(req);
      }

      protected async attachmentScope() {
        return this.pageId ? { key: `page:${this.pageId}` } : null;
      }
    }

    const response = await new Chat().stream(
      jsonRequest({ turn: { text: "hi" }, pageId: "pg_live" }),
    );
    run.finish();
    expect(response.status).toBe(200);
    expect(calls[0]!.body).toEqual({ pageId: "pg_live" });
    expect(calls[0]!.attachments).not.toBeNull();
  });
});

/**
 * #682: a provider that refuses the FILE is the person's problem to fix, not a
 * 500. Both sentences below are verbatim Azure refusals (2026-10-01): the
 * first for `.docx` under `purpose: "user_data"`, the second for `.exe` under
 * `assistants`.
 */
describe("AgentController.upload when the provider refuses the file", () => {
  function refusingChat(error: unknown) {
    const run = new StubAgentRun("run_682");
    const { agent } = stubAgent(run);
    agent.provider.upload = async () => {
      throw error;
    };
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      attachments = new MemoryAttachmentStore();
      attachmentStorage = new FakeStorage();
    }
    return new Chat();
  }

  test.each([
    [
      "brief.docx",
      "Unsupported extension: .docx. Supported extensions: .txt, .md, .pdf, .csv, .json, .xml, .html, .png, .jpg, .jpeg, .gif, .tiff, .tif, .svg",
    ],
    [
      "setup.exe",
      'Invalid extension exe. Supported formats: "c", "cpp", "css", "csv", "doc", "docx"',
    ],
  ])(
    "%s refused for its type is a 422 unsupported_file_type carrying the vendor's sentence",
    async (name, message) => {
      const controller = refusingChat(
        new ProviderHttpError(400, { error: { message, code: "invalid_request" } }),
      );
      const error = await controller
        .upload(uploadRequest(file(name, "application/octet-stream", "PK")))
        .catch((err) => err);
      expect(error.name).toBe("RejectedUploadError");
      expect(error.payload.api).toEqual({
        status: 422,
        data: { error: { code: "unsupported_file_type", message } },
      });
    },
  );

  test("any other refusal of the body is a 422 file_rejected", async () => {
    const controller = refusingChat(
      new ProviderHttpError(413, { error: { message: "File too large." } }),
    );
    const error = await controller
      .upload(uploadRequest(file("big.pdf", "application/pdf", "%PDF")))
      .catch((err) => err);
    expect(error.payload.api).toEqual({
      status: 422,
      data: { error: { code: "file_rejected", message: "File too large." } },
    });
  });

  test.each([401, 429, 500])(
    "a %i is not the file's fault and stays a server error",
    async (status) => {
      const original = new ProviderHttpError(status, { error: { message: "nope" } });
      const controller = refusingChat(original);
      const error = await controller
        .upload(uploadRequest(file("a.pdf", "application/pdf", "%PDF")))
        .catch((err) => err);
      expect(error).toBe(original);
    },
  );
});

/**
 * #683. A limit is a rule about the file, so it is answered before the thread
 * is looked up, the policy asked, or a byte stored or sent anywhere.
 */
describe("AgentController.attachmentLimits", () => {
  function limitedChat(limits: AttachmentLimits | null) {
    const run = new StubAgentRun("run_683");
    const { agent, uploads } = stubAgent(run);
    const asked: string[] = [];
    class Chat extends ScopedChat(agent) {
      attachmentLimits() {
        return limits;
      }
      attachmentDestination(f: File) {
        asked.push(f.name);
        return "both" as const;
      }
    }
    const controller = new Chat();
    return { controller, uploads, asked };
  }

  test("a file over maxBytes is a 422 file_too_large, and nothing is stored or uploaded", async () => {
    const { controller, uploads, asked } = limitedChat({ maxBytes: 4 });
    const error = await controller
      .upload(uploadRequest(file("big.pdf", "application/pdf", "%PDF-1")))
      .catch((err) => err);

    expect(error.payload.api).toEqual({
      status: 422,
      data: {
        error: { code: "file_too_large", message: '"big.pdf" is 6 B; the limit is 4 B.' },
      },
    });
    expect(uploads).toHaveLength(0);
    expect(asked).toEqual([]);
    expect(controller.attachmentStorage.objects.size).toBe(0);
  });

  test("a type outside accept is a 422 unsupported_file_type", async () => {
    const { controller, uploads } = limitedChat({ accept: [".pdf", "image/*"] });
    const error = await controller
      .upload(uploadRequest(file("setup.exe", "application/x-msdownload", "MZ")))
      .catch((err) => err);

    expect(error.payload.api).toEqual({
      status: 422,
      data: {
        error: {
          code: "unsupported_file_type",
          message: '"setup.exe" is not a type this chat accepts. Accepted: .pdf, image/*.',
        },
      },
    });
    expect(uploads).toHaveLength(0);
  });

  test("a file inside the limits goes through as before", async () => {
    const { controller, uploads } = limitedChat({ maxBytes: 1024, accept: ["image/*"] });
    const result = await controller.upload(uploadRequest(file("p.png", "image/png", "PNG")));
    expect(result.attachmentId).toMatch(/^gemi_att_/);
    expect(uploads).toHaveLength(1);
  });

  test("no limits is the default, and changes nothing", async () => {
    const { controller, uploads } = limitedChat(null);
    await controller.upload(uploadRequest(file("setup.exe", "application/x-msdownload", "MZ")));
    expect(uploads).toHaveLength(1);
  });

  test.each([
    [".PDF", "Report.pdf", "application/octet-stream", true],
    [".pdf", "report.pdf.exe", "application/octet-stream", false],
    ["image/*", "x", "image/png", true],
    ["image/*", "x", "imagery/png", false],
    ["text/csv", "x", "text/csv; charset=utf-8", true],
    ["text/csv", "x", "text/plain", false],
  ])("accept %s against %s (%s) is %s", (rule, name, type, ok) => {
    const refusal = limitRefusal({ accept: [rule] }, new Blob(["x"]), name, type);
    expect(refusal === null).toBe(ok);
  });

  test("sizes are said in units a person reads", () => {
    const big = { size: 15 * 1024 * 1024 + 1 } as Blob;
    expect(limitRefusal({ maxBytes: 10 * 1024 * 1024 }, big, "a.mov", "video/mp4")?.message).toBe(
      '"a.mov" is 15 MB; the limit is 10 MB.',
    );
  });
});

/**
 * #442: a thread id, a run id and a client-minted run id are all handles a
 * third party can come to hold. The run records who started it, and only that
 * caller may read it, stop it, or supersede it with a turn on its thread.
 */
describe("a live run belongs to whoever started it", () => {
  function owned(runId = "run_owned") {
    const run = new StubAgentRun(runId);
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = new MemoryAgentStore({ clientOwnedIds: true });
    }
    return { run, controller: new Chat() };
  }

  /** Runs `fn` as the user `id`, or anonymously for `null`. */
  function as<T>(id: number | null, req: HttpRequest<any, any>, fn: () => Promise<T>): Promise<T> {
    return RequestContext.run(req as any, async () => {
      if (id !== null) RequestContext.getStore().setUser({ id });
      return await fn();
    });
  }

  async function startAs(
    controller: AgentController,
    id: number | null,
    body: Record<string, unknown>,
  ) {
    const req = jsonRequest({ text: "hi", ...body });
    return await as(id, req, () => controller.stream(req));
  }

  async function expectRefused(response: unknown) {
    expect(response).toBeInstanceOf(Response);
    const res = response as Response;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: { kind: "permission", message: "This run belongs to someone else.", status: 403 },
    });
  }

  test("records the authenticated user as the owner", async () => {
    const { run, controller } = owned();
    await startAs(controller, 1, { threadId: "t1" });
    expect(controller.liveRuns.ownerOf("run_owned")).toBe("user:1");
    run.finish();
  });

  test("another user cannot attach to it", async () => {
    const { run, controller } = owned();
    await startAs(controller, 1, { threadId: "t1" });
    run.emit({ type: "text-delta", messageId: "m1", delta: "secret" });
    await settle();

    const req = jsonRequest({ threadId: "t1" });
    await expectRefused(await as(2, req, () => controller.attach(req)));
    run.finish();
  });

  test("an anonymous caller cannot attach to it", async () => {
    const { run, controller } = owned();
    await startAs(controller, 1, { threadId: "t1" });

    const req = jsonRequest({ threadId: "t1" });
    await expectRefused(await as(null, req, () => controller.attach(req)));
    run.finish();
  });

  test("not even once it has ended and is kept for the tail", async () => {
    const { run, controller } = owned();
    await startAs(controller, 1, { threadId: "t1" });
    run.emit({ type: "text-delta", messageId: "m1", delta: "secret" });
    run.finish();
    await settle();

    const req = jsonRequest({ threadId: "t1" });
    await expectRefused(await as(2, req, () => controller.attach(req)));
  });

  test("the owner still attaches", async () => {
    const { run, controller } = owned();
    await startAs(controller, 1, { threadId: "t1" });
    run.emit({ type: "text-delta", messageId: "m1", delta: "mine" });
    run.finish();
    await settle();

    const req = jsonRequest({ threadId: "t1" });
    const response = await as(1, req, () => controller.attach(req));
    expect(response.status).toBe(200);
    expect(await readSse(response)).toContain('"delta":"mine"');
  });

  test.each([
    ["threadId", { threadId: "t1" }],
    ["runId", { runId: "run_owned" }],
    ["clientRunId", { clientRunId: "local_1" }],
  ])("another user cannot stop it by %s", async (_name, handle) => {
    const { run, controller } = owned();
    await startAs(controller, 1, { threadId: "t1", clientRunId: "local_1" });

    const req = jsonRequest(handle);
    await expectRefused(await as(2, req, () => controller.stop(req)));
    expect(run.stopped).toBe(false);

    const mine = jsonRequest(handle);
    expect(await as(1, mine, () => controller.stop(mine))).toEqual({ stopped: true });
    expect(run.stopped).toBe(true);
    run.finish({ finishReason: "aborted" });
  });

  test("another user cannot stop a turn still waiting for authorizeRequest", async () => {
    const run = new StubAgentRun("run_wait");
    const { agent, calls } = stubAgent(run);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected async authorizeRequest(_req: HttpRequest<any, any>, { route }: { route: string }) {
        if (route === "stream") await gate;
      }
    }
    const controller = new Chat();
    const turn = startAs(controller, 1, { clientRunId: "local_wait" });
    await settle();

    const req = jsonRequest({ clientRunId: "local_wait" });
    await expectRefused(await as(2, req, () => controller.stop(req)));

    release();
    await turn;
    expect(calls).toHaveLength(1);
    run.finish();
  });

  test("another user's turn on the thread does not supersede it while it runs", async () => {
    const { run, controller } = owned();
    await startAs(controller, 1, { threadId: "t1" });

    await expectRefused(await startAs(controller, 2, { threadId: "t1" }));
    expect(run.stopped).toBe(false);
    run.finish();
  });

  test("an anonymous run is unowned, and answers whoever holds the handle", async () => {
    const { run, controller } = owned();
    await startAs(controller, null, { threadId: "t1" });
    expect(controller.liveRuns.ownerOf("run_owned")).toBeNull();

    const attach = jsonRequest({ threadId: "t1" });
    expect((await as(2, attach, () => controller.attach(attach))).status).toBe(200);
    const stop = jsonRequest({ threadId: "t1" });
    expect(await as(null, stop, () => controller.stop(stop))).toEqual({ stopped: true });
    run.finish({ finishReason: "aborted" });
  });

  test("a run the server registered itself is unowned", async () => {
    const run = new StubAgentRun("run_server");
    const liveRuns = new MemoryLiveRuns();
    void liveRuns.register(run as any, { threadId: "t9" });
    expect(liveRuns.ownerOf("run_server")).toBeNull();
    expect(liveRuns.mayAccess("run_server", "user:1")).toBe(true);
    expect(liveRuns.mayAccess("run_server", null)).toBe(true);
    run.finish();
  });

  test("runOwner can widen the owner, e.g. to a team", async () => {
    const run = new StubAgentRun("run_team");
    const { agent } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      store = new MemoryAgentStore({ clientOwnedIds: true });
      protected runOwner() {
        return "team:acme";
      }
    }
    const controller = new Chat();
    await startAs(controller, 1, { threadId: "t1" });
    const req = jsonRequest({ threadId: "t1" });
    expect(await as(2, req, () => controller.stop(req))).toEqual({ stopped: true });
    run.finish({ finishReason: "aborted" });
  });
});

/**
 * #443: a provider file id is the org's, not the user's — the vendor shows the
 * file to whichever request names it. `upload` records who uploaded it, and a
 * turn naming someone else's id is refused before anything runs.
 */
describe("a provider file id belongs to whoever uploaded it", () => {
  function owning(extra: { requireKnownFiles?: boolean; runOwner?: string | null } = {}) {
    const run = new StubAgentRun("run_files");
    const calls: AgentStreamParams[] = [];
    let n = 0;
    const agent = {
      name: "stub",
      tools: [] as const,
      skills: [] as const,
      output: undefined,
      provider: { upload: async () => `file-${++n}` },
      stream: (params: AgentStreamParams) => {
        calls.push(params);
        return run;
      },
    } as any;
    class Chat extends ScopedChat(agent) {
      store = new MemoryAgentStore({ clientOwnedIds: true });
      fileOwners = new MemoryFileOwners();
      requireKnownFiles = extra.requireKnownFiles ?? false;
      runOwner(req: HttpRequest<any, any>) {
        return "runOwner" in extra ? extra.runOwner! : super.runOwner(req);
      }
    }
    return { run, calls, controller: new Chat() };
  }

  function as<T>(id: number | null, req: HttpRequest<any, any>, fn: () => Promise<T>): Promise<T> {
    return RequestContext.run(req as any, async () => {
      if (id !== null) RequestContext.getStore().setUser({ id });
      return await fn();
    });
  }

  async function uploadAs(controller: AgentController, id: number | null, form?: FormData) {
    const req = uploadRequest(file("contract.pdf", "application/pdf", "%PDF"), form);
    return await as(id, req, () => controller.upload(req));
  }

  async function turnAs(controller: AgentController, id: number | null, body: unknown) {
    const req = jsonRequest(body);
    return await as(id, req, () => controller.stream(req));
  }

  async function expectRefused(response: Response) {
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: {
        kind: "permission",
        message: "A file in this turn was uploaded by someone else.",
        status: 403,
      },
    });
  }

  test("upload records the uploader against the provider's id", async () => {
    const { controller } = owning();
    const { fileId } = await uploadAs(controller, 1);
    expect(await controller.fileOwners.get(fileId!)).toMatchObject({
      owner: "user:1",
      name: "contract.pdf",
      mimeType: "application/pdf",
      size: 4,
    });
  });

  test("a provider-only upload is recorded too", async () => {
    const { controller } = owning();
    const form = new FormData();
    form.set("destination", "storage");
    // Storage-only: no provider id, nothing to record.
    const kept = await uploadAs(controller, 1, form);
    expect(kept.fileId).toBeUndefined();

    class ProviderOnly extends (controller.constructor as any) {
      attachmentDestination() {
        return "provider" as const;
      }
    }
    const providerOnly = new ProviderOnly() as AgentController;
    const { fileId } = await uploadAs(providerOnly, 1);
    expect((await providerOnly.fileOwners.get(fileId!))?.owner).toBe("user:1");
  });

  test("another user's turn naming it is refused before the agent runs", async () => {
    const { controller, calls } = owning();
    const { fileId } = await uploadAs(controller, 1);

    await expectRefused(
      await turnAs(controller, 2, { text: "summarize", files: [{ fileId }] }),
    );
    expect(calls).toHaveLength(0);
  });

  test("so is an anonymous turn naming it", async () => {
    const { controller, calls } = owning();
    const { fileId } = await uploadAs(controller, 1);

    await expectRefused(await turnAs(controller, null, { text: "x", files: [{ fileId }] }));
    expect(calls).toHaveLength(0);
  });

  test("the uploader's own turn runs", async () => {
    const { controller, calls, run } = owning();
    const { fileId } = await uploadAs(controller, 1);

    const response = await turnAs(controller, 1, { text: "summarize", files: [{ fileId }] });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.turn?.files).toEqual([{ fileId }]);
    run.finish();
  });

  test("a foreign fileId beside the caller's own attachmentId is still refused", async () => {
    const { controller, calls } = owning();
    const theirs = await uploadAs(controller, 1);
    const mine = await uploadAs(controller, 2);

    await expectRefused(
      await turnAs(controller, 2, {
        text: "x",
        files: [{ fileId: theirs.fileId, attachmentId: mine.attachmentId }],
      }),
    );
    expect(calls).toHaveLength(0);
  });

  test("a stateless history carrying someone else's file is refused", async () => {
    const { controller, calls } = owning();
    const { fileId } = await uploadAs(controller, 1);
    const forged: AgentMessage = {
      ...message("m1", "user", "earlier"),
      content: [{ type: "file", fileId: fileId!, name: "contract.pdf" }],
    };

    await expectRefused(await turnAs(controller, 2, { text: "again", messages: [forged] }));
    expect(calls).toHaveLength(0);
  });

  test("on a thread the client's `messages` are ignored, so they are not checked", async () => {
    const { controller, calls, run } = owning();
    const { fileId } = await uploadAs(controller, 1);
    const forged: AgentMessage = {
      ...message("m1", "user", "earlier"),
      content: [{ type: "file", fileId: fileId!, name: "contract.pdf" }],
    };

    const response = await turnAs(controller, 2, {
      threadId: "t_mine",
      text: "hi",
      messages: [forged],
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    run.finish();
  });

  test("an anonymous upload is unowned: anyone holding the id may use it", async () => {
    const { controller, calls, run } = owning();
    const { fileId } = await uploadAs(controller, null);
    expect((await controller.fileOwners.get(fileId!))?.owner).toBeNull();

    const response = await turnAs(controller, 2, { text: "x", files: [{ fileId }] });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    run.finish();
  });

  test("an id nobody recorded is let through by default", async () => {
    const { controller, calls, run } = owning();
    const response = await turnAs(controller, 2, { text: "x", files: [{ fileId: "file-old" }] });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    run.finish();
  });

  test("and refused with requireKnownFiles", async () => {
    const { controller, calls } = owning({ requireKnownFiles: true });
    await expectRefused(
      await turnAs(controller, 2, { text: "x", files: [{ fileId: "file-old" }] }),
    );
    expect(calls).toHaveLength(0);
  });

  test("the owner is runOwner's: a shared key shares the file", async () => {
    const { controller, calls, run } = owning({ runOwner: "team:7" });
    const { fileId } = await uploadAs(controller, 1);
    expect((await controller.fileOwners.get(fileId!))?.owner).toBe("team:7");

    const response = await turnAs(controller, 2, { text: "x", files: [{ fileId }] });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    run.finish();
  });

  test("the run's owner is the subject its pending calls are bound to (#447)", async () => {
    const signedIn = owning();
    expect((await turnAs(signedIn.controller, 1, { text: "x" })).status).toBe(200);
    expect(signedIn.calls[0].subject).toBe("user:1");
    signedIn.run.finish();

    const anonymous = owning();
    await turnAs(anonymous.controller, null, { text: "x" });
    expect(anonymous.calls[0].subject).toBeNull();
    anonymous.run.finish();
  });
});

describe("MemoryFileOwners", () => {
  const record = (owner: string | null) => ({ owner, createdAt: new Date(0).toISOString() });

  test("the first owner of an id keeps it", async () => {
    const owners = new MemoryFileOwners();
    await owners.record("file-1", record("user:1"));
    await owners.record("file-1", record("user:2"));
    expect((await owners.get("file-1"))?.owner).toBe("user:1");
  });

  test("is bounded, oldest first", async () => {
    const owners = new MemoryFileOwners(2);
    await owners.record("file-1", record("user:1"));
    await owners.record("file-2", record("user:1"));
    await owners.record("file-3", record("user:1"));
    expect(await owners.get("file-1")).toBeNull();
    expect((await owners.get("file-3"))?.owner).toBe("user:1");
  });
});

describe("nonces (#445)", () => {
  test("hands the controller's nonce store to the run", async () => {
    const run = new StubAgentRun("run_nonce");
    const { agent, calls } = stubAgent(run);
    const nonces = new MemoryNonceStore();

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      nonces = nonces;
    }

    await new Chat().stream(jsonRequest({ messages: [], text: "hi" }));
    run.finish({ messages: [] });
    await settle();
    expect(calls[0]!.nonces).toBe(nonces);
  });

  /**
   * The issue itself: a stateless chat, two instances (two controllers, two
   * agents, two live-run maps), one rewound history. With a store the two
   * share, the second instance refuses the answer the first already acted on.
   */
  test("a stateless approval replayed on another instance is refused", async () => {
    const refunded: string[] = [];
    const refundOrder = AgentTool.create({
      name: "refundOrder",
      description: "Refund an order",
      inputSchema: s.object({ orderId: s.string() }),
      outputSchema: s.object({ refundId: s.string() }),
      requiresApproval: true,
      execute: async ({ orderId }) => {
        refunded.push(orderId);
        return { refundId: `rf_${orderId}` };
      },
    });
    const tools = [refundOrder];
    const instance = (nonces: NonceStore) => {
      const agent = Agent.create({
        name: "support",
        provider: fakeProvider([{ type: "text-delta", delta: "refunded" }, finish()]),
        tools,
      });
      const liveRuns = new MemoryLiveRuns();
      return class extends AgentController {
        agent = agent;
        liveRuns = liveRuns;
        nonces = nonces;
      };
    };
    const shared = new MemoryNonceStore();
    const A = instance(shared);
    const B = instance(shared);

    // The first turn ends awaiting the approval; its history is what a
    // stateless client holds.
    const asking = Agent.create({
      name: "support",
      provider: fakeProvider([
        { type: "tool-call", toolCallId: "c1", name: "refundOrder", args: '{"orderId":"ord_1"}' },
        finish(),
      ]),
      tools,
    }).stream({ messages: [], turn: { text: "refund it" } });
    const firstEvents: AgentStreamEvent[] = [];
    const draining = (async () => {
      for await (const event of asking as AsyncIterable<AgentStreamEvent>) firstEvents.push(event);
    })();
    const asked = await asking.result();
    await draining;
    const awaiting = firstEvents.find((event) => event.type === "awaiting-input") as any;
    const answer = {
      messages: asked.messages,
      toolResults: [{ toolCallId: "c1", signature: awaiting.pending[0].signature, approve: true }],
    };

    await eventsOf(await new A().stream(jsonRequest(answer)));
    await settle();
    expect(refunded).toEqual(["ord_1"]);

    // The same history, rewound to before the result, sent to B.
    const replayed = await eventsOf(await new B().stream(jsonRequest(answer)));
    await settle();
    expect(refunded).toEqual(["ord_1"]);
    expect(replayed.find((event) => event.type === "error")).toMatchObject({
      error: { code: "invalid_tool_result" },
    });
  });

  test("hands the controller's receipt store to the run (#458)", async () => {
    const run = new StubAgentRun("run_receipts");
    const { agent, calls } = stubAgent(run);
    const receipts = new MemoryReceiptStore();

    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      receipts = receipts;
    }

    await new Chat().stream(jsonRequest({ messages: [], text: "hi" }));
    run.finish({ messages: [] });
    await settle();
    expect(calls[0]!.receipts).toBe(receipts);
  });

  test("warns once in production when a stateless chat spends nonces in memory", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      for (const id of ["run_w1", "run_w2"]) {
        const run = new StubAgentRun(id);
        const { agent } = stubAgent(run);
        class Chat extends AgentController {
          agent = agent;
          liveRuns = new MemoryLiveRuns();
        }
        await new Chat().stream(jsonRequest({ messages: [], text: "hi" }));
        run.finish({ messages: [] });
        await settle();
      }
      const warned = warn.mock.calls.filter((call) => String(call[0]).includes("RedisNonceStore"));
      expect(warned).toHaveLength(1);
    } finally {
      process.env.NODE_ENV = env;
      warn.mockRestore();
    }
  });
});

/**
 * #836: an app's own rule about one upload and its subject (a storage quota per
 * site named in `body`) gets the file and the body together, and refuses with
 * the same 422 shape as `attachmentLimits`.
 */
describe("AgentController.checkUpload", () => {
  type PageBody = { pageId?: string };

  function quotaChat(opts: { cap?: number; throws?: unknown } = {}) {
    const run = new StubAgentRun("run_836");
    const { agent, uploads } = stubAgent(run);
    const checked: unknown[][] = [];
    const destinations: unknown[][] = [];
    class Chat extends AgentController<any, PageBody> {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      attachments = new MemoryAttachmentStore();
      attachmentStorage: FakeStorage = new FakeStorage();

      attachmentScope() {
        return { key: "org:acme" };
      }
      attachmentLimits() {
        return { maxBytes: 100 };
      }
      protected checkUpload(
        f: { name: string; size: number; mimeType: string },
        _req: HttpRequest<any, any>,
        ctx: { body: PageBody; threadId?: string },
      ) {
        checked.push([f, ctx]);
        if (opts.throws) throw opts.throws;
        if (opts.cap !== undefined && f.size > opts.cap) {
          return { code: "storage_full", message: `Page ${ctx.body.pageId} is full.` };
        }
      }
      protected attachmentDestination(
        f: File,
        _req: HttpRequest<any, any>,
        extra?: { body: PageBody; threadId?: string },
      ) {
        destinations.push([f.name, extra]);
        return "both" as const;
      }
    }
    return { controller: new Chat(), uploads, checked, destinations };
  }

  function upload(f: File, fields: Record<string, string> = {}) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    return uploadRequest(f, form);
  }

  test("gets the file and the body, and attachmentDestination gets the same context", async () => {
    const { controller, checked, destinations, uploads } = quotaChat({ cap: 10 });
    const result = await controller.upload(
      upload(file("a.png", "image/png", "PNG"), { body: JSON.stringify({ pageId: "pg_1" }) }),
    );

    const ctx = { body: { pageId: "pg_1" }, threadId: undefined };
    expect(checked).toEqual([[{ name: "a.png", size: 3, mimeType: "image/png" }, ctx]]);
    expect(destinations).toEqual([["a.png", ctx]]);
    expect(result.attachmentId).toMatch(/^gemi_att_/);
    expect(uploads).toHaveLength(1);
  });

  test("a refusal is a 422 with the app's code, and nothing is stored or uploaded", async () => {
    const { controller, uploads, destinations } = quotaChat({ cap: 2 });
    const error = await controller
      .upload(
        upload(file("a.png", "image/png", "PNG"), { body: JSON.stringify({ pageId: "pg_1" }) }),
      )
      .catch((err) => err);

    expect(error.payload.api).toEqual({
      status: 422,
      data: { error: { code: "storage_full", message: "Page pg_1 is full." } },
    });
    expect(uploads).toHaveLength(0);
    expect(destinations).toEqual([]);
    expect(controller.attachmentStorage.objects.size).toBe(0);
  });

  test("a refusal without a code answers upload_refused", async () => {
    const run = new StubAgentRun("run_836b");
    const { agent } = stubAgent(run);
    class Chat extends ScopedChat(agent) {
      checkUpload() {
        return { message: "No." };
      }
    }
    const error = await new Chat()
      .upload(uploadRequest(file("a.png", "image/png", "PNG")))
      .catch((err) => err);
    expect(error.payload.api.data).toEqual({ error: { code: "upload_refused", message: "No." } });
  });

  test("runs after attachmentLimits: a file over the limit never reaches it", async () => {
    const { controller, checked } = quotaChat();
    const error = await controller
      .upload(upload(file("big.bin", "application/octet-stream", "x".repeat(101))))
      .catch((err) => err);
    expect(error.payload.api.data.error.code).toBe("file_too_large");
    expect(checked).toEqual([]);
  });

  test("threadId is passed only for a thread the store knows", async () => {
    const { controller, checked } = quotaChat();
    const { threadId } = await controller.store.createThread({});
    await controller.upload(upload(file("a.png", "image/png", "PNG"), { threadId }));
    await controller.upload(upload(file("b.png", "image/png", "PNG"), { threadId: "thr_invented" }));

    expect(checked.map((call) => (call[1] as { threadId?: string }).threadId)).toEqual([
      threadId,
      undefined,
    ]);
  });

  test("a thrown request breaker is answered as itself", async () => {
    const { controller, uploads } = quotaChat({
      throws: new InsufficientPermissionsError(),
    });
    const error = await controller
      .upload(upload(file("a.png", "image/png", "PNG")))
      .catch((err) => err);
    expect(error).toBeInstanceOf(InsufficientPermissionsError);
    expect(uploads).toHaveLength(0);
  });

  test("the default accepts every file", async () => {
    const run = new StubAgentRun("run_836c");
    const { agent, uploads } = stubAgent(run);
    const controller = new (ScopedChat(agent))();
    await controller.upload(uploadRequest(file("a.png", "image/png", "PNG")));
    expect(uploads).toHaveLength(1);
  });
});

/** The file kept in place of the one sent (#1525): an iPhone's HEIC as a JPEG. */
describe("AgentController.prepareUpload", () => {
  function convertingChat(prepare: (f: File) => unknown) {
    const run = new StubAgentRun("run_1525");
    const { agent, uploads } = stubAgent(run);
    const seen: { limits: string[]; checked: string[]; destination: string[] } = {
      limits: [],
      checked: [],
      destination: [],
    };
    class Chat extends ScopedChat(agent) {
      attachmentLimits() {
        return { maxBytes: 10, accept: ["image/heic", "image/jpeg"] };
      }
      checkUpload(f: { mimeType: string }) {
        seen.checked.push(f.mimeType);
      }
      prepareUpload(f: File) {
        return prepare(f) as File | undefined;
      }
      attachmentDestination(f: File) {
        seen.destination.push(`${f.name} ${f.type}`);
        return "both" as const;
      }
    }
    return { controller: new Chat(), uploads, seen };
  }

  test("the file it returns is the one stored, uploaded and answered", async () => {
    const { controller, uploads, seen } = convertingChat(
      (f) => new File(["JPEG BYTES!"], f.name.replace(".heic", ".jpg"), { type: "image/jpeg" }),
    );
    const result = await controller.upload(uploadRequest(file("IMG_1.heic", "image/heic", "HEIC")));

    expect(seen.checked).toEqual(["image/heic"]);
    expect(seen.destination).toEqual(["IMG_1.jpg image/jpeg"]);
    expect(result).toMatchObject({ name: "IMG_1.jpg", mimeType: "image/jpeg", size: 11 });
    expect(await uploads[0]!.text()).toBe("JPEG BYTES!");
    const record = await controller.attachments.find({ key: "org:acme" }, result.attachmentId!);
    expect(record).toMatchObject({ name: "IMG_1.jpg", mimeType: "image/jpeg", size: 11 });
    expect(await controller.attachmentStorage.objects.get(record!.objectName!)!.text()).toBe(
      "JPEG BYTES!",
    );
  });

  test("limits judge the file as sent, before it is prepared", async () => {
    let prepared = 0;
    const { controller } = convertingChat(() => {
      prepared++;
    });
    const error = await controller
      .upload(uploadRequest(file("big.heic", "image/heic", "x".repeat(11))))
      .catch((err) => err);
    expect(error.payload.api.data.error.code).toBe("file_too_large");
    expect(prepared).toBe(0);
  });

  test("answering nothing keeps the file as sent", async () => {
    const { controller, uploads } = convertingChat(() => undefined);
    const result = await controller.upload(uploadRequest(file("a.jpg", "image/jpeg", "JPG")));
    expect(result).toMatchObject({ name: "a.jpg", mimeType: "image/jpeg", size: 3 });
    expect(await uploads[0]!.text()).toBe("JPG");
  });

  test("a refusal is a 422 and nothing is stored or uploaded", async () => {
    const { controller, uploads, seen } = convertingChat(() => ({
      code: "unreadable_photo",
      message: "This photo couldn't be read.",
    }));
    const error = await controller
      .upload(uploadRequest(file("a.heic", "image/heic", "HEIC")))
      .catch((err) => err);
    expect(error.payload.api).toEqual({
      status: 422,
      data: { error: { code: "unreadable_photo", message: "This photo couldn't be read." } },
    });
    expect(uploads).toHaveLength(0);
    expect(seen.destination).toEqual([]);
    expect(controller.attachmentStorage.objects.size).toBe(0);
  });

  test("a hook stands in for it", async () => {
    const run = new StubAgentRun("run_1525b");
    const { agent, uploads } = stubAgent(run);
    class Chat extends ScopedChat(agent) {
      hooks = defineAgentHooks({
        prepareUpload: (f) => new File(["small"], f.name, { type: "image/jpeg" }),
      });
    }
    const result = await new Chat().upload(uploadRequest(file("a.png", "image/png", "PNG!!!!")));
    expect(result).toMatchObject({ mimeType: "image/jpeg", size: 5 });
    expect(await uploads[0]!.text()).toBe("small");
  });
});

/** A per-turn reasoning effort from the controller (#975). */
describe("reasoning()", () => {
  test("answers the run's effort for the turn, from the request body", async () => {
    const run = new StubAgentRun("run_reasoning");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected reasoning(_req: any, { body }: { body: Record<string, unknown> }) {
        return body.selection ? "none" : undefined;
      }
    }

    await new Chat().stream(jsonRequest({ turn: { text: "pad it" }, selection: "hero" }));
    expect(calls[0]!.reasoning).toBe("none");
    run.finish();
  });

  test("answering nothing leaves the agent's", async () => {
    const run = new StubAgentRun("run_reasoning_default");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
    }

    await new Chat().stream(jsonRequest({ turn: { text: "hi" } }));
    expect("reasoning" in calls[0]!).toBe(false);
    run.finish();
  });
});

/** Per-turn skills from the controller (#950). */
describe("skills()", () => {
  test("answers the run's own skills for the turn", async () => {
    const run = new StubAgentRun("run_skills");
    const { agent, calls } = stubAgent(run);
    const pack = { name: "brutalist", description: "The page's pack", instructions: "…" };
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected skills(_req: any, { body }: { body: Record<string, unknown> }) {
        return body.pageId === "p1" ? [pack] : [];
      }
    }

    await new Chat().stream(jsonRequest({ turn: { text: "pop" }, pageId: "p1" }));
    expect(calls[0]!.skills).toEqual([pack]);
    run.finish();
  });

  test("answering none adds nothing to the run", async () => {
    const run = new StubAgentRun("run_skills_none");
    const { agent, calls } = stubAgent(run);
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      protected skills() {
        return [];
      }
    }

    await new Chat().stream(jsonRequest({ turn: { text: "hi" } }));
    expect("skills" in calls[0]!).toBe(false);
    run.finish();
  });

  test("a hooks object can answer them", async () => {
    const run = new StubAgentRun("run_skills_hooks");
    const { agent, calls } = stubAgent(run);
    const pack = { name: "brutalist", description: "Pack", instructions: "…" };
    class Chat extends AgentController {
      agent = agent;
      liveRuns = new MemoryLiveRuns();
      hooks = defineAgentHooks({ skills: () => [pack] });
    }

    await new Chat().stream(jsonRequest({ turn: { text: "hi" } }));
    expect(calls[0]!.skills).toEqual([pack]);
    run.finish();
  });
});

/**
 * #1052: a turn ended awaiting an approval, and the page was reloaded (or the
 * chat opened in another tab, or on another instance) before it was answered.
 * The run is over, so `attach` has nothing; the thread is what is left, and it
 * has to be enough to answer the question.
 */
describe("a question still open when the page is reloaded", () => {
  function setup() {
    const refunded: string[] = [];
    const refund = AgentTool.create({
      name: "refund",
      description: "Refund an order",
      inputSchema: s.object({ orderId: s.string() }),
      requiresApproval: true,
      execute: async ({ orderId }: { orderId: string }) => {
        refunded.push(orderId);
        return { refunded: orderId };
      },
    });
    const store = new MemoryAgentStore();
    let owner: string | null = "user:1";
    // A new controller class per "process": its own live runs, the shared store.
    const instance = (...scripts: ProviderEvent[][]) => {
      const agent = Agent.create({
        name: "support",
        provider: fakeProvider(...scripts),
        tools: [refund],
      });
      return class extends AgentController {
        agent = agent;
        liveRuns = new MemoryLiveRuns();
        store = store;
        protected runOwner() {
          return owner;
        }
      };
    };
    return { refunded, store, instance, as: (next: string | null) => (owner = next) };
  }

  test("the thread read back hands the open call to the new page, which can answer it", async () => {
    const { refunded, store, instance } = setup();
    const { threadId } = await store.createThread({});
    const First = instance([
      { type: "tool-call", toolCallId: "c1", name: "refund", args: '{"orderId":"o1"}' },
      finish(),
    ]);
    const asked = await eventsOf(
      await new First().stream(jsonRequest({ threadId, text: "refund o1" })),
    );
    await settle();
    const frame = asked.find((event) => event.type === "awaiting-input") as any;

    const Reloaded = instance([{ type: "text-delta", delta: "refunded" }, finish()]);
    // Nothing to attach to: the run ended, and this is another process anyway.
    expect((await new Reloaded().attach(jsonRequest({ threadId }))).status).toBe(404);

    const read = (await new Reloaded().readThread(threadId))!;
    const pending = openPending(read);
    expect(pending).toEqual(frame.pending);

    const answered = await eventsOf(
      await new Reloaded().stream(
        jsonRequest({
          threadId,
          toolResults: [{ toolCallId: "c1", signature: pending[0]!.signature, approve: true }],
        }),
      ),
    );
    await settle();
    expect(answered.find((event) => event.type === "error")).toBeUndefined();
    expect(refunded).toEqual(["o1"]);
    expect(openPending((await new Reloaded().readThread(threadId))!)).toEqual([]);
  });

  test("a second tab answering the same restored call is refused, and runs nothing", async () => {
    const { refunded, store, instance } = setup();
    const { threadId } = await store.createThread({});
    const First = instance([
      { type: "tool-call", toolCallId: "c1", name: "refund", args: '{"orderId":"o1"}' },
      finish(),
    ]);
    await eventsOf(await new First().stream(jsonRequest({ threadId, text: "refund o1" })));
    await settle();

    const Tabs = instance(
      [{ type: "text-delta", delta: "refunded" }, finish()],
      [{ type: "text-delta", delta: "refunded twice" }, finish()],
    );
    const [restored] = openPending((await new Tabs().readThread(threadId))!);
    const answer = {
      threadId,
      toolResults: [{ toolCallId: "c1", signature: restored!.signature, approve: true }],
    };
    await eventsOf(await new Tabs().stream(jsonRequest(answer)));
    await settle();
    const before = (await store.loadThread(threadId))!.length;

    const late = await eventsOf(await new Tabs().stream(jsonRequest(answer)));
    await settle();
    expect(refunded).toEqual(["o1"]);
    expect(late.find((event) => event.type === "error")).toMatchObject({
      error: { code: "invalid_tool_result" },
    });
    // No second reply: the model was not called again.
    expect((await store.loadThread(threadId))!.length).toBe(before);
  });

  test("the signatures stay the owner's: another user holding the thread cannot answer", async () => {
    const { refunded, store, instance, as } = setup();
    const { threadId } = await store.createThread({});
    const First = instance([
      { type: "tool-call", toolCallId: "c1", name: "refund", args: '{"orderId":"o1"}' },
      finish(),
    ]);
    await eventsOf(await new First().stream(jsonRequest({ threadId, text: "refund o1" })));
    await settle();

    const Other = instance([{ type: "text-delta", delta: "refunded" }, finish()]);
    const [restored] = openPending((await new Other().readThread(threadId))!);
    as("user:2");
    const refused = await eventsOf(
      await new Other().stream(
        jsonRequest({
          threadId,
          toolResults: [{ toolCallId: "c1", signature: restored!.signature, approve: true }],
        }),
      ),
    );
    await settle();
    expect(refunded).toEqual([]);
    expect(refused.find((event) => event.type === "error")).toMatchObject({
      error: { code: "invalid_tool_result" },
    });
  });
});
