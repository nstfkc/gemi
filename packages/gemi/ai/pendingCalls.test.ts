process.env.SECRET ??= "pending-calls-test-secret";

import { describe, expect, test } from "vitest";

import { Agent, AgentTool } from "./Agent";
import type { ProviderEvent } from "./AgentProvider";
import { pendingCalls } from "./pendingCalls";
import { fakeProvider } from "./providers/fakeProvider";
import { s } from "./Schema";
import type { AgentMessage, AgentStreamEvent, PendingToolCall, ToolResultPart } from "./types";

// Client-answered calls kept as stored state on the thread (#1473): each
// settled one carries how it settled (`held`), and `pendingCalls` reads every
// call the thread held, with its state, from the messages alone.

const finish = (reason: "stop" | "tool-calls" = "stop"): ProviderEvent => ({
  type: "finish",
  reason,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
});
const say = (text: string): ProviderEvent[] => [{ type: "text-delta", delta: text }, finish()];
const call = (id: string, name: string, args: unknown): ProviderEvent[] => [
  { type: "tool-call", toolCallId: id, name, args: JSON.stringify(args) },
  finish("tool-calls"),
];

const pickColour = AgentTool.ask({
  name: "pickColour",
  description: "Ask the user for a colour",
  outputSchema: s.object({ colour: s.string() }),
});
const publish = AgentTool.create({
  name: "publish",
  description: "Publish the page",
  inputSchema: s.object({ page: s.number() }),
  requiresApproval: true,
  execute: async ({ page }: { page: number }) => ({ published: page }),
});

async function drain(stream: ReturnType<Agent<any>["stream"]>) {
  const events: AgentStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return { result: await stream.result(), events };
}

/** The thread after a run: its messages upserted by id, as a store keeps them. */
function upsert(history: AgentMessage[], produced: readonly AgentMessage[]): AgentMessage[] {
  const next = [...history];
  for (const message of produced) {
    const at = next.findIndex((other) => other.id === message.id);
    if (at >= 0) next[at] = message;
    else next.push(message);
  }
  return next;
}

const awaiting = (events: AgentStreamEvent[]) =>
  (events.find((event) => event.type === "awaiting-input") as { pending: PendingToolCall[] })
    .pending;
const resultOf = (messages: AgentMessage[], id: string) =>
  messages
    .flatMap((message) => message.content)
    .find((part): part is ToolResultPart => part.type === "tool-result" && part.toolCallId === id);

async function asked(first: ProviderEvent[], ...rest: ProviderEvent[][]) {
  const provider = fakeProvider(first, ...rest);
  const agent = Agent.create({ name: "cards", provider, tools: [pickColour, publish] });
  const run = await drain(agent.stream({ messages: [], turn: { text: "make me a page" } }));
  const pending = awaiting(run.events);
  return { agent, history: run.result.messages as AgentMessage[], pending };
}

describe("the turn that settles a held call records how (#1473)", () => {
  test("an open call is listed open, with what to answer", async () => {
    const { history, pending } = await asked(call("q1", "pickColour", { question: "Colour?" }));
    const calls = pendingCalls(history);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      toolCallId: "q1",
      name: "pickColour",
      kind: "question",
      state: "open",
      messageId: history[1]!.id,
      turn: history[0]!.id,
      pending,
    });
    expect(calls[0]!.result).toBeUndefined();
  });

  test("an answer sent with words: answered, by that turn's message", async () => {
    const { agent, history, pending } = await asked(
      call("q1", "pickColour", { question: "Colour?" }),
      say("Green it is."),
    );
    const run = await drain(
      agent.stream({
        messages: history,
        turn: {
          text: "green please",
          toolResults: [
            { toolCallId: "q1", signature: pending[0]!.signature, output: { colour: "green" } },
          ],
        },
      }),
    );
    const thread = upsert(history, run.result.messages as AgentMessage[]);
    const said = thread.find(
      (message) => message.role === "user" && message.id !== history[0]!.id,
    )!;

    expect(resultOf(thread, "q1")!.held).toMatchObject({
      kind: "question",
      state: "answered",
      messageId: said.id,
    });
    expect(pendingCalls(thread)).toEqual([
      expect.objectContaining({
        toolCallId: "q1",
        state: "answered",
        settledBy: said.id,
        settledAt: expect.any(String),
        result: expect.objectContaining({ status: "ok", output: { colour: "green" } }),
      }),
    ]);
    expect(pendingCalls(thread)[0]!.pending).toBeUndefined();
  });

  test("answers alone add no message, so the record names none", async () => {
    const { agent, history, pending } = await asked(
      call("q1", "pickColour", { question: "Colour?" }),
      say("Green it is."),
    );
    const run = await drain(
      agent.stream({
        messages: history,
        turn: {
          toolResults: [
            { toolCallId: "q1", signature: pending[0]!.signature, output: { colour: "green" } },
          ],
        },
      }),
    );
    const thread = upsert(history, run.result.messages as AgentMessage[]);
    const held = resultOf(thread, "q1")!.held!;
    expect(held).toMatchObject({ kind: "question", state: "answered" });
    expect(held.messageId).toBeUndefined();
    expect(pendingCalls(thread)[0]).toMatchObject({ state: "answered" });
    expect(pendingCalls(thread)[0]!.settledBy).toBeUndefined();
    // The turn it settled in is still named: the asking turn, carried on.
    expect(held.turn).toBe(history[0]!.id);
    expect(pendingCalls(thread)[0]).toMatchObject({ settledTurn: history[0]!.id });
  });

  test("a refused approval: refused", async () => {
    const { agent, history, pending } = await asked(
      call("a1", "publish", { page: 1 }),
      say("Not publishing."),
    );
    const run = await drain(
      agent.stream({
        messages: history,
        turn: {
          toolResults: [{ toolCallId: "a1", signature: pending[0]!.signature, approve: false }],
        },
      }),
    );
    const thread = upsert(history, run.result.messages as AgentMessage[]);
    expect(resultOf(thread, "a1")!.held).toMatchObject({ kind: "approval", state: "refused" });
    expect(pendingCalls(thread)).toEqual([
      expect.objectContaining({ toolCallId: "a1", kind: "approval", state: "refused" }),
    ]);
  });

  test("an approved approval: answered, with the tool's result", async () => {
    const { agent, history, pending } = await asked(
      call("a1", "publish", { page: 1 }),
      say("Published."),
    );
    const run = await drain(
      agent.stream({
        messages: history,
        turn: {
          toolResults: [{ toolCallId: "a1", signature: pending[0]!.signature, approve: true }],
        },
      }),
    );
    const thread = upsert(history, run.result.messages as AgentMessage[]);
    expect(pendingCalls(thread)[0]).toMatchObject({
      kind: "approval",
      state: "answered",
      result: { status: "ok", output: { published: 1 } },
    });
  });

  test("a later turn that goes on without answering supersedes it, explicitly", async () => {
    const { agent, history } = await asked(
      call("q1", "pickColour", { question: "Colour?" }),
      say("Sure, something else."),
    );
    const run = await drain(
      agent.stream({ messages: history, turn: { text: "actually, never mind the colour" } }),
    );
    const thread = upsert(history, run.result.messages as AgentMessage[]);
    const said = thread.at(-2)!;
    expect(said.role).toBe("user");

    expect(resultOf(thread, "q1")).toMatchObject({
      status: "denied",
      cause: "refused",
      held: { kind: "question", state: "superseded", messageId: said.id },
    });
    expect(pendingCalls(thread)[0]).toMatchObject({ state: "superseded", settledBy: said.id });
  });

  test("an answer the server did not accept is recorded as rejected, not superseded", async () => {
    const { agent, history } = await asked(
      call("q1", "pickColour", { question: "Colour?" }),
      say("Let me ask again."),
    );
    const run = await drain(
      agent.stream({
        messages: history,
        turn: {
          text: "green",
          toolResults: [{ toolCallId: "q1", signature: "forged", output: { colour: "green" } }],
        },
      }),
    );
    const thread = upsert(history, run.result.messages as AgentMessage[]);
    expect(resultOf(thread, "q1")).toMatchObject({
      status: "denied",
      cause: "refused",
      held: { kind: "question", state: "rejected" },
    });
    expect(pendingCalls(thread)[0]).toMatchObject({ state: "rejected" });
  });

  test("a server-run tool's result carries no record and is not listed", async () => {
    const lookup = AgentTool.create({
      name: "lookup",
      description: "Look something up",
      inputSchema: s.object({ q: s.string() }),
      execute: async () => ({ found: true }),
    });
    const provider = fakeProvider(call("t1", "lookup", { q: "x" }), say("Found it."));
    const agent = Agent.create({ name: "cards", provider, tools: [lookup] });
    const run = await drain(agent.stream({ messages: [], turn: { text: "look" } }));
    const thread = run.result.messages as AgentMessage[];
    expect(resultOf(thread, "t1")!.held).toBeUndefined();
    expect(pendingCalls(thread)).toEqual([]);
  });
});

describe("threads stored before #1473 are read from the transcript", () => {
  const at = new Date(0).toISOString();
  const asking = (id: string, turn: string, parts: AgentMessage["content"]): AgentMessage => ({
    id,
    role: "assistant",
    content: parts,
    createdAt: at,
    finishReason: "stop",
    turn,
  });
  const user = (id: string, text: string, turn?: string): AgentMessage => ({
    id,
    role: "user",
    content: [{ type: "text", text }],
    createdAt: at,
    ...(turn ? { turn } : {}),
  });
  const tc = (toolCallId: string, name: string, input: unknown) =>
    ({ type: "tool-call", toolCallId, name, input }) as const;

  const thread: AgentMessage[] = [
    user("u1", "make me a page", "u1"),
    asking("m1", "u1", [
      tc("a1", "publish", { page: 1 }),
      {
        type: "tool-result",
        toolCallId: "a1",
        name: "publish",
        status: "denied",
        cause: "refused",
        approval: { approved: false, at, by: null },
      },
      tc("q1", "pickColour", { question: "Colour?" }),
      {
        type: "tool-result",
        toolCallId: "q1",
        name: "pickColour",
        status: "ok",
        output: { colour: "red" },
      },
      tc("q2", "pickColour", { question: "And the accent?" }),
      {
        type: "tool-result",
        toolCallId: "q2",
        name: "pickColour",
        status: "denied",
        cause: "refused",
      },
      tc("a2", "publish", { page: 2 }),
      {
        type: "tool-result",
        toolCallId: "a2",
        name: "publish",
        status: "error",
        error: { code: "tool_error", message: "failed", retryable: false },
        approval: { approved: true, at, by: null },
      },
      tc("c1", "pickFile", {}),
      {
        type: "tool-result",
        toolCallId: "c1",
        name: "pickFile",
        status: "error",
        error: { code: "tool_error", message: "failed", retryable: false },
      },
      tc("t1", "lookup", { q: "x" }),
      { type: "tool-result", toolCallId: "t1", name: "lookup", status: "ok", output: {} },
    ]),
    user("u2", "something else", "u2"),
  ];

  test("approval records are enough on their own", () => {
    expect(pendingCalls(thread).map((c) => [c.toolCallId, c.kind, c.state])).toEqual([
      ["a1", "approval", "refused"],
      ["a2", "approval", "answered"],
    ]);
  });

  test("with the client tools named, their results are listed too, and a bare refusal is superseded by the next turn", () => {
    const calls = pendingCalls(thread, { kinds: { pickColour: "question", pickFile: "client" } });
    expect(calls.map((c) => [c.toolCallId, c.kind, c.state, c.settledBy])).toEqual([
      ["a1", "approval", "refused", undefined],
      ["q1", "question", "answered", undefined],
      ["q2", "question", "superseded", "u2"],
      ["a2", "approval", "answered", undefined],
      ["c1", "client", "answered", undefined],
    ]);
  });

  test("a call still listed in `pending` is open, as `openPending` reads it", () => {
    const open: AgentMessage = {
      ...asking("m2", "u2", [tc("q3", "pickColour", { question: "Size?" })]),
      finishReason: "awaiting-input",
      pending: [
        {
          toolCallId: "q3",
          name: "pickColour",
          input: { question: "Size?" },
          kind: "question",
          signature: "sig",
          turn: "u2",
        },
      ],
    };
    const calls = pendingCalls([...thread, open]);
    expect(calls.at(-1)).toMatchObject({
      toolCallId: "q3",
      state: "open",
      turn: "u2",
      messageId: "m2",
    });
  });
});
