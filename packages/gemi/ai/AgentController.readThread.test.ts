process.env.SECRET ??= "agent-controller-read-thread-test-secret";

import { afterEach, describe, expect, test, vi } from "vitest";

import { HttpRequest } from "../http/HttpRequest";
import { Agent } from "./Agent";
import {
  AgentController,
  MemoryAgentStore,
  MemoryLiveRuns,
} from "./AgentController";
import { fakeProvider } from "./providers/fakeProvider";
import { repairThread } from "./store/repairThread";
import { settleInterrupted } from "./store/TurnJournal";
import type { AgentMessage } from "./types";

/**
 * #1476: reading a stored thread never throws for what the thread holds. What
 * this version can't use is left out, a broken tail is settled, it is logged
 * once, and the valid history comes back whole.
 */

const at = "2026-12-15T10:00:00.000Z";
const user = (id: string, text: string) =>
  ({
    id,
    role: "user",
    content: [{ type: "text", text }],
    createdAt: at,
    finishReason: "stop",
  }) as AgentMessage;
const answer = (id: string, text: string) =>
  ({
    id,
    role: "assistant",
    content: [{ type: "text", text }],
    createdAt: at,
    finishReason: "stop",
  }) as AgentMessage;

/** A store that answers whatever it was given, as a database holding old rows would. */
class RawStore extends MemoryAgentStore {
  raw = new Map<string, unknown[]>();
  async loadThread(threadId: string): Promise<AgentMessage[] | null> {
    const raw = this.raw.get(threadId);
    if (raw) return structuredClone(raw) as AgentMessage[];
    return super.loadThread(threadId);
  }
}

function setup(raw: unknown[], provider = fakeProvider()) {
  const store = new RawStore();
  const threadId = "t1";
  store.raw.set(threadId, raw);
  class Chat extends AgentController {
    agent = Agent.create({ name: "chat", provider }) as any;
    liveRuns = new MemoryLiveRuns();
    store = store;
  }
  return { Chat, store, threadId, provider };
}

let warn: ReturnType<typeof vi.spyOn>;
afterEach(() => warn?.mockRestore());
function spyWarn() {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  return warn;
}

describe("readThread on a thread it can't fully use", () => {
  test("a message with an unknown role or no content is left out; the rest is whole", async () => {
    const warns = spyWarn();
    const { Chat, threadId } = setup([
      user("m1", "Hello"),
      {
        id: "m2",
        role: "tool",
        content: [{ type: "text", text: "?" }],
        createdAt: at,
      },
      { id: "m3", role: "assistant", createdAt: at },
      null,
      answer("m4", "Hi"),
    ]);
    const read = (await new Chat().readThread(threadId))!;
    expect(read).toEqual([user("m1", "Hello"), answer("m4", "Hi")]);
    expect(warns).toHaveBeenCalledTimes(1);
    expect(String(warns.mock.calls[0]![0])).toContain(`Thread ${threadId}`);
  });

  test("content stored as a plain string is kept as a text part", async () => {
    spyWarn();
    const { Chat, threadId } = setup([
      user("m1", "Hello"),
      {
        id: "m2",
        role: "assistant",
        content: "Hi",
        createdAt: at,
        finishReason: "stop",
      },
    ]);
    const read = (await new Chat().readThread(threadId))!;
    expect(read[1]!.content).toEqual([{ type: "text", text: "Hi" }]);
  });

  test("an unknown part type and a malformed part are left out of their message", async () => {
    spyWarn();
    const { Chat, threadId } = setup([
      user("m1", "Hello"),
      {
        id: "m2",
        role: "assistant",
        createdAt: at,
        finishReason: "stop",
        content: [
          { type: "text", text: "Here it is" },
          { type: "widget-from-the-future", data: 1 },
          { type: "text" },
          { type: "tool-call", input: {} },
          "loose string",
          null,
        ],
      },
      // Nothing usable left in it: the message goes too.
      {
        id: "m3",
        role: "assistant",
        createdAt: at,
        finishReason: "stop",
        content: [{ kind: "x" }],
      },
    ]);
    const read = (await new Chat().readThread(threadId))!;
    expect(read.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(read[1]!.content).toEqual([{ type: "text", text: "Here it is" }]);
  });

  test("a finished message with a tool call a crash left without a result gets an interrupted one", async () => {
    spyWarn();
    const { Chat, threadId } = setup([
      user("m1", "Build it"),
      {
        id: "m2",
        role: "assistant",
        createdAt: at,
        finishReason: "stop",
        content: [
          { type: "tool-call", toolCallId: "c1", name: "buildPage", input: {} },
        ],
      },
    ]);
    const read = (await new Chat().readThread(threadId))!;
    expect(read[1]!.finishReason).toBe("stop");
    expect(read[1]!.content).toEqual([
      { type: "tool-call", toolCallId: "c1", name: "buildPage", input: {} },
      {
        type: "tool-result",
        toolCallId: "c1",
        name: "buildPage",
        status: "denied",
        cause: "interrupted",
      },
    ]);
  });

  test("an awaiting-input message keeps its open call for the next turn", async () => {
    const message = {
      id: "m2",
      role: "assistant",
      createdAt: at,
      finishReason: "awaiting-input",
      content: [
        { type: "tool-call", toolCallId: "c1", name: "deploy", input: {} },
      ],
    };
    const { Chat, threadId } = setup([user("m1", "Deploy"), message]);
    expect((await new Chat().readThread(threadId))![1]).toEqual(message);
  });

  test("a dangling partial assistant message is closed as interrupted, its partial parts settled", async () => {
    const { Chat, threadId } = setup([
      user("m1", "Plan it"),
      {
        id: "m2",
        role: "assistant",
        createdAt: at,
        runId: "run_dead",
        content: [
          { type: "text", text: "Working on" },
          {
            type: "tool-call",
            toolCallId: "c1",
            name: "plan",
            input: { a: 1 },
            partial: true,
          },
          { type: "output", value: { title: "Hal" }, partial: true },
        ],
      },
    ]);
    const read = (await new Chat().readThread(threadId))!;
    expect(read[1]!.finishReason).toBe("interrupted");
    expect(read[1]!.content).toEqual([
      { type: "text", text: "Working on" },
      { type: "tool-call", toolCallId: "c1", name: "plan", input: { a: 1 } },
      {
        type: "tool-result",
        toolCallId: "c1",
        name: "plan",
        status: "denied",
        cause: "interrupted",
      },
    ]);
  });

  test("a thread that can't be settled is answered as stored, less what it can't use", async () => {
    const warns = spyWarn();
    const { threadId } = setup([]);
    const store = new RawStore();
    store.raw.set(threadId, [
      user("m1", "Hello"),
      {
        id: "m2",
        role: "assistant",
        createdAt: at,
        runId: "run_x",
        content: [{ type: "text", text: "Hi" }],
      },
      { id: "m3", role: 7, content: [] },
    ]);
    class Chat extends AgentController {
      agent = Agent.create({ name: "chat", provider: fakeProvider() }) as any;
      liveRuns = new MemoryLiveRuns();
      store = store;
      protected isRunLive(): boolean {
        throw new Error("the run registry is down");
      }
    }
    const read = (await new Chat().readThread(threadId))!;
    expect(read.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(read[1]!.finishReason).toBeUndefined();
    expect(
      warns.mock.calls.some(([line]) =>
        String(line).includes("couldn't be settled"),
      ),
    ).toBe(true);
  });

  test("the same fault is logged once, not on every read", async () => {
    const warns = spyWarn();
    const { Chat } = setup([]);
    const store = new RawStore();
    store.raw.set("t-once", [
      user("m1", "Hello"),
      { id: "m2", role: "bot", content: [] },
    ]);
    class Once extends Chat {
      store = store;
    }
    await new Once().readThread("t-once");
    await new Once().readThread("t-once");
    await new Once().readThread("t-once");
    expect(warns).toHaveBeenCalledTimes(1);
  });

  test("a sound thread is read as stored, with no log line", async () => {
    const warns = spyWarn();
    const thread = [user("m1", "Hello"), answer("m2", "Hi")];
    const { Chat, threadId } = setup(thread);
    expect(await new Chat().readThread(threadId)).toEqual(thread);
    expect(warns).not.toHaveBeenCalled();
  });
});

describe("a turn on a thread it can't fully use", () => {
  function jsonRequest(body: unknown) {
    const raw = new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return new HttpRequest(raw, {}, "api", "/chat");
  }

  test("runs, and the model reads the usable history with the open call closed", async () => {
    spyWarn();
    const provider = fakeProvider([
      { type: "text-delta", delta: "ok" },
      {
        type: "finish",
        reason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    ]);
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    await store.appendMessages(threadId, [
      user("m1", "Build it"),
      {
        id: "m2",
        role: "assistant",
        createdAt: at,
        finishReason: "stop",
        content: [
          { type: "tool-call", toolCallId: "c1", name: "buildPage", input: {} },
          { type: "mystery" },
        ],
      } as unknown as AgentMessage,
    ]);
    class Chat extends AgentController {
      agent = Agent.create({ name: "chat", provider }) as any;
      liveRuns = new MemoryLiveRuns();
      store = store;
    }
    const response = await new Chat().stream(
      jsonRequest({ threadId, text: "again" }),
    );
    expect(response.status).toBe(200);
    await response.text();

    const seen = provider.calls[0]!.messages;
    expect(seen.map((m) => m.id).slice(0, 2)).toEqual(["m1", "m2"]);
    expect(seen[1]!.content.map((part) => part.type)).toEqual([
      "tool-call",
      "tool-result",
    ]);
  });
});

describe("repairThread", () => {
  test("hands a sound thread back as the same objects", () => {
    const thread = [user("m1", "Hello"), answer("m2", "Hi")];
    const { messages, repairs } = repairThread(thread);
    expect(repairs).toEqual([]);
    expect(messages[0]).toBe(thread[0]);
    expect(messages[1]).toBe(thread[1]);
  });

  test("keeps every known part type that is well formed", () => {
    const content = [
      { type: "text", text: "a" },
      { type: "reasoning" },
      { type: "file", attachmentId: "gemi_att_1" },
      { type: "tool-call", toolCallId: "c1", name: "t", input: {} },
      {
        type: "tool-result",
        toolCallId: "c1",
        name: "t",
        status: "ok",
        output: 1,
      },
      { type: "output", value: { a: 1 } },
    ];
    const { messages, repairs } = repairThread([
      { id: "m1", role: "assistant", content, createdAt: at },
    ]);
    expect(repairs).toEqual([]);
    expect(messages[0]!.content).toEqual(content);
  });

  test("says what it left out", () => {
    const { repairs } = repairThread([
      "nope",
      { role: "user", content: [] },
      {
        id: "m3",
        role: "user",
        content: [{ type: "text", text: "x" }, { type: "gif" }],
      },
    ]);
    expect(repairs).toEqual([
      "message #0: not an object, left out",
      "message #1: no id, left out",
      "message m3: 1 part(s) left out (gif)",
    ]);
  });
});

describe("settleInterrupted", () => {
  test("running it on its own output changes nothing", async () => {
    const thread = [
      user("m1", "Build"),
      {
        id: "m2",
        role: "assistant",
        createdAt: at,
        finishReason: "stop",
        content: [
          { type: "tool-call", toolCallId: "c1", name: "b", input: {} },
        ],
      } as AgentMessage,
    ];
    const once = await settleInterrupted(thread, () => false);
    expect(once.settled).toHaveLength(1);
    const twice = await settleInterrupted(once.messages, () => false);
    expect(twice.settled).toEqual([]);
    expect(twice.messages).toEqual(once.messages);
  });
});
