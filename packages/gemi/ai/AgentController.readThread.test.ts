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
import { Log } from "../facades/Log";
import { repairThread, warnedKeys, warnThreadOnce } from "./store/repairThread";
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

  test("a message finished as error keeps its calls that never ran, with no result claiming they may have", async () => {
    // Agent.ts: a model call that fails after streaming a tool call finalizes
    // the message `error` before the call runs. An `interrupted` result ("it
    // may have run") would be false, and the next turn would store it.
    const message = {
      id: "m2",
      role: "assistant",
      createdAt: at,
      finishReason: "error",
      content: [{ type: "tool-call", toolCallId: "c1", name: "buildPage", input: {} }],
    };
    const { Chat, threadId } = setup([user("m1", "Build it"), message]);
    expect((await new Chat().readThread(threadId))![1]).toEqual(message);
  });

  test("a finished stop message with an open call is read as stored too", async () => {
    const message = {
      id: "m2",
      role: "assistant",
      createdAt: at,
      finishReason: "stop",
      content: [{ type: "tool-call", toolCallId: "c1", name: "buildPage", input: {} }],
    };
    const { Chat, threadId } = setup([user("m1", "Build it"), message]);
    expect((await new Chat().readThread(threadId))![1]).toEqual(message);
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

  test("a run registry that can't be reached still throws, as it is not what the thread holds", async () => {
    spyWarn();
    const store = new RawStore();
    store.raw.set("t1", [
      user("m1", "Hello"),
      { id: "m2", role: "assistant", createdAt: at, runId: "run_x", content: [{ type: "text", text: "Hi" }] },
    ]);
    const down = new Error("the run registry is down");
    class Chat extends AgentController {
      agent = Agent.create({ name: "chat", provider: fakeProvider() }) as any;
      liveRuns = new MemoryLiveRuns();
      store = store;
      protected isRunLive(): boolean {
        throw down;
      }
    }
    await expect(new Chat().readThread("t1")).rejects.toBe(down);
  });

  test("a tool call whose nested sub-run isn't a list keeps the call and loses the nested field", async () => {
    const warns = spyWarn();
    const { Chat, threadId } = setup([
      user("m1", "Research"),
      {
        id: "m2",
        role: "assistant",
        createdAt: at,
        runId: "run_dead",
        content: [
          { type: "tool-call", toolCallId: "c1", name: "research", input: {}, nested: "oops" },
          {
            type: "tool-call",
            toolCallId: "c2",
            name: "research",
            input: {},
            nested: [
              { runId: "r1", agent: "sub", messages: "oops" },
              {
                runId: "r2",
                agent: "sub",
                messages: [
                  { id: "n1", role: "assistant", createdAt: at, content: [{ type: "text", text: "half" }, { type: "gif" }] },
                ],
              },
            ],
          },
        ],
      },
    ]);
    const read = (await new Chat().readThread(threadId))!;
    expect(read[1]!.finishReason).toBe("interrupted");
    const calls = read[1]!.content.filter((part) => part.type === "tool-call") as any[];
    expect(calls[0]).toEqual({ type: "tool-call", toolCallId: "c1", name: "research", input: {} });
    expect(calls[1].nested).toHaveLength(1);
    expect(calls[1].nested[0].runId).toBe("r2");
    expect(calls[1].nested[0].finishReason).toBe("interrupted");
    expect(calls[1].nested[0].messages[0].content).toEqual([{ type: "text", text: "half" }]);
    expect(warns).toHaveBeenCalledTimes(1);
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

describe("a turn writes back what it settled, not what repair left out", () => {
  function jsonRequest(body: unknown) {
    const raw = new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return new HttpRequest(raw, {}, "api", "/chat");
  }

  test("a dead message with a part this version doesn't know keeps that part in the store", async () => {
    spyWarn();
    const provider = fakeProvider([
      { type: "text-delta", delta: "ok" },
      { type: "finish", reason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    ]);
    const store = new MemoryAgentStore();
    const { threadId } = await store.createThread({});
    const dead = {
      id: "m2",
      role: "assistant",
      createdAt: at,
      runId: "run_dead",
      content: [
        { type: "text", text: "Working" },
        { type: "citation", source: "a later version wrote this" },
      ],
    } as unknown as AgentMessage;
    const sound = { id: "m3", role: "assistant", createdAt: at, runId: "run_dead2", content: [{ type: "text", text: "Also" }] } as AgentMessage;
    await store.appendMessages(threadId, [user("m1", "Go"), dead, sound]);
    class Chat extends AgentController {
      agent = Agent.create({ name: "chat", provider }) as any;
      liveRuns = new MemoryLiveRuns();
      store = store;
    }
    const response = await new Chat().stream(jsonRequest({ threadId, text: "again" }));
    expect(response.status).toBe(200);
    await response.text();

    // The model read it without the unknown part, closed.
    const seen = provider.calls[0]!.messages.find((m) => m.id === "m2")!;
    expect(seen.content.map((part) => part.type)).toEqual(["text"]);
    // The store kept the part; only the sound message was written back settled.
    const stored = (await store.loadThread(threadId))!;
    const m2 = stored.find((m) => m.id === "m2")! as any;
    expect(m2.content.map((part: { type: string }) => part.type)).toEqual(["text", "citation"]);
    expect(stored.find((m) => m.id === "m3")!.finishReason).toBe("interrupted");
  });
});

describe("warnThreadOnce", () => {
  test("logs through the app's logger when there is one", () => {
    const warning = vi.spyOn(Log, "warning").mockImplementation(() => {});
    const warns = spyWarn();
    try {
      warnThreadOnce("t-log", "left out what it can't use", ["message m1: no id, left out"]);
      expect(warning).toHaveBeenCalledWith("[gemi/ai] Thread t-log: left out what it can't use", {
        threadId: "t-log",
        details: ["message m1: no id, left out"],
      });
      if (process.env.NODE_ENV !== "development") expect(warns).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  test("keys a fault by a short hash of its details, however many there are", () => {
    spyWarn();
    const details = Array.from({ length: 5000 }, (_, i) => `message m${i}: no id, left out`);
    warnThreadOnce("t-big", "left out what it can't use", details);
    const key = [...warnedKeys()].find((k) => k.startsWith("t-big\u0000"))!;
    expect(key.length).toBeLessThan(100);
    // The same details again are the same key: logged once.
    warnThreadOnce("t-big", "left out what it can't use", [...details]);
    expect(warn).toHaveBeenCalledTimes(1);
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
        runId: "run_dead",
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
