process.env.SECRET ??= "agent-run-current-test-secret";

import { describe, expect, test } from "vitest";

import { HttpRequest } from "../http/HttpRequest";
import { RequestContext } from "../http/requestContext";
import { stateKey } from "../http/requestState";
import { Agent, AgentRun, AgentTool, type CurrentAgentRun } from "./Agent";
import { AgentController, MemoryAgentStore, MemoryLiveRuns } from "./AgentController";
import type { ProviderEvent } from "./AgentProvider";
import { fakeProvider } from "./providers/fakeProvider";
import { s } from "./Schema";
import type { AgentMessage } from "./types";

// `AgentRun.current()` (#1421): the run the calling code is in, read without
// passing it down.

const finish = (reason: "stop" | "tool-calls" = "stop"): ProviderEvent => ({
  type: "finish",
  reason,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
});
const call = (name: string, id = "c1", args = "{}"): ProviderEvent[] => [
  { type: "tool-call", toolCallId: id, name, args },
  finish("tool-calls"),
];
const say = (text: string): ProviderEvent[] => [{ type: "text-delta", delta: text }, finish()];

/** What a helper three calls below a tool reads: the shape an app's save function has. */
type Seen = { runId: string; threadId?: string; turnId?: string; context: unknown };
function snapshot(run: CurrentAgentRun | null): Seen | null {
  if (!run) return null;
  return {
    runId: run.runId,
    ...(run.threadId !== undefined ? { threadId: run.threadId } : {}),
    ...(run.turn ? { turnId: run.turn.id } : {}),
    context: run.context,
  };
}
async function saveChange(): Promise<Seen | null> {
  await Promise.resolve();
  return deeper();
}
async function deeper(): Promise<Seen | null> {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return new Promise((resolve) => setImmediate(() => resolve(snapshot(AgentRun.current()))));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const userMessage = (messages: AgentMessage[]) => messages.find((message) => message.role === "user")!;

describe("AgentRun.current() (#1421)", () => {
  test("is null outside a run", async () => {
    expect(AgentRun.current()).toBeNull();
    const req = new HttpRequest(new Request("http://localhost/api/x"), {}, "api", "/x");
    expect(await RequestContext.run(req, async () => AgentRun.current())).toBeNull();
  });

  test("a tool and a helper it calls see the run, its thread and its turn, after awaits and timers", async () => {
    const seen: { tool: Seen | null; helper: Seen | null }[] = [];
    const save = AgentTool.create({
      name: "save",
      description: "Save",
      inputSchema: s.object({}),
      execute: async () => {
        const tool = snapshot(AgentRun.current());
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.push({ tool, helper: await saveChange() });
        return { ok: true };
      },
    });
    const agent = Agent.create({ name: "saver", provider: fakeProvider(call("save"), say("saved")), tools: [save] });

    const run = agent.stream({ messages: [], turn: { text: "save it" }, threadId: "t_1", context: { userId: 4 } as any });
    const result = await run.result();

    const expected = { runId: run.runId, threadId: "t_1", turnId: userMessage(result.messages as AgentMessage[]).id, context: { userId: 4 } };
    expect(seen).toEqual([{ tool: expected, helper: expected }]);
    // And not after it.
    expect(AgentRun.current()).toBeNull();
  });

  test("two runs going at once each see their own", async () => {
    const bothIn = deferred();
    let inside = 0;
    const seen = new Map<string, Seen | null>();
    const save = AgentTool.create({
      name: "save",
      description: "Save",
      inputSchema: s.object({ who: s.string() }),
      execute: async ({ who }) => {
        // Both tools are mid-call before either reads: the runs interleave.
        if (++inside === 2) bothIn.resolve();
        await bothIn.promise;
        seen.set(who, await saveChange());
        return { ok: true };
      },
    });
    const make = (who: string) =>
      Agent.create({
        name: `saver-${who}`,
        provider: fakeProvider(call("save", "c1", JSON.stringify({ who })), say("ok")),
        tools: [save],
      }).stream({ messages: [], turn: { text: who }, threadId: `t_${who}` });

    const a = make("a");
    const b = make("b");
    const [resultA, resultB] = await Promise.all([a.result(), b.result()]);

    expect(seen.get("a")).toMatchObject({ runId: a.runId, threadId: "t_a", turnId: userMessage(resultA.messages as AgentMessage[]).id });
    expect(seen.get("b")).toMatchObject({ runId: b.runId, threadId: "t_b", turnId: userMessage(resultB.messages as AgentMessage[]).id });
    expect(a.runId).not.toBe(b.runId);
  });

  test("holds once the request that started the run has ended", async () => {
    const release = deferred();
    let seen: Seen | null = null;
    const save = AgentTool.create({
      name: "save",
      description: "Save",
      inputSchema: s.object({}),
      execute: async () => {
        await release.promise;
        seen = await saveChange();
        return { ok: true };
      },
    });
    const agent = Agent.create({ name: "late", provider: fakeProvider(call("save"), say("ok")), tools: [save] });
    const req = new HttpRequest(new Request("http://localhost/api/chat", { method: "POST" }), {}, "api", "/chat");

    const run = await RequestContext.run(req, async () => agent.stream({ messages: [], turn: { text: "go" } }));
    // The request's scope is gone; the run goes on.
    release.resolve();
    await run.result();
    expect(seen).toMatchObject({ runId: run.runId });
  });

  test("state set in one tool is read by the next, and a sub-run shares it with the root's turn", async () => {
    const edits = stateKey<string[]>("edits");
    const seen: { sub?: CurrentAgentRun; edits?: string[] } = {};

    const note = AgentTool.create({
      name: "note",
      description: "Note",
      inputSchema: s.object({}),
      execute: async () => {
        const run = AgentRun.current()!;
        (run.state.get(edits) ?? run.state.set(edits, [])).push(run.runId);
        return { ok: true };
      },
    });
    const sub = Agent.create({ name: "sub", provider: fakeProvider(call("note", "s1"), say("noted")), tools: [note] });
    const delegate = AgentTool.create({
      name: "delegate",
      description: "Delegate",
      inputSchema: s.object({}),
      execute: async (_input, ctx) => {
        await ctx.runAgent(sub, { prompt: "go" });
        seen.edits = AgentRun.current()!.state.get(edits);
        return { ok: true };
      },
    });
    const peek = AgentTool.create({
      name: "peek",
      description: "Peek",
      inputSchema: s.object({}),
      execute: async () => {
        seen.sub = AgentRun.current()!;
        return { ok: true };
      },
    });
    const subPeek = Agent.create({ name: "sub-peek", provider: fakeProvider(call("peek", "p1"), say("ok")), tools: [peek] });
    const peekVia = AgentTool.create({
      name: "peekVia",
      description: "Peek via a sub-agent",
      inputSchema: s.object({}),
      execute: async (_input, ctx) => {
        await ctx.runAgent(subPeek, { prompt: "go" });
        return { ok: true };
      },
    });

    const agent = Agent.create({
      name: "root",
      provider: fakeProvider(call("note"), call("delegate", "c2"), call("peekVia", "c3"), say("done")),
      tools: [note, delegate, peekVia],
    });
    const run = agent.stream({ messages: [], turn: { text: "go" }, threadId: "t_root" });
    const result = await run.result();

    expect(seen.edits).toHaveLength(2);
    expect(seen.edits![0]).toBe(run.runId);
    expect(seen.edits![1]).not.toBe(run.runId);
    expect(seen.sub!.runId).not.toBe(run.runId);
    expect(seen.sub!.threadId).toBe("t_root");
    expect(seen.sub!.turn?.id).toBe(userMessage(result.messages as AgentMessage[]).id);
  });

  test("a startTurn run is covered: its tools see the run, the thread and the stored turn", async () => {
    const store = new MemoryAgentStore();
    let seen: Seen | null = null;
    const save = AgentTool.create({
      name: "save",
      description: "Save",
      inputSchema: s.object({}),
      execute: async () => {
        seen = await saveChange();
        return { ok: true };
      },
    });
    class Chat extends AgentController<any> {
      agent = Agent.create({ name: "chat", provider: fakeProvider(call("save"), say("saved")), tools: [save] }) as any;
      store = store;
      liveRuns = new MemoryLiveRuns();
      context() {
        return { from: "server" } as any;
      }
    }
    const { threadId } = await store.createThread({});

    const turn = await Chat.startTurn({ threadId, text: "save it" });
    await turn.result();

    const stored = (await store.loadThread(threadId))!;
    expect(seen).toEqual({ runId: turn.runId, threadId, turnId: userMessage(stored).id, context: { from: "server" } });
  });
});
