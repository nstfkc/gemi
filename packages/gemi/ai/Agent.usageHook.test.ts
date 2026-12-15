process.env.SECRET ??= "agent-usage-hook-test-secret";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Agent, AgentTool, type ToolContext } from "./Agent";
import type { ProviderEvent } from "./AgentProvider";
import { fakeProvider } from "./providers/fakeProvider";
import { s } from "./Schema";
import type { AgentStreamEvent } from "./types";
import type { ModelCallReport, UsageReport } from "./usageLimits";
import { resetUnpricedWarnings, Usage } from "./usageMeter";

/**
 * #1477: every model call of a run told with its model, tokens and cost
 * (`usageLimits.onModelCall`), the turn's split usage on `onUsage`, and a
 * per-run cost budget (`usageLimits.run.costUsd`).
 */

/** USD per million tokens: $1 in, $0.10 cached in, $10 out. */
const prices = { fake: { input: 1, cachedInput: 0.1, output: 10 } };

const finish = (inputTokens: number, outputTokens: number, cachedInputTokens = 0): ProviderEvent => ({
  type: "finish",
  reason: "stop",
  usage: {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(cachedInputTokens ? { cachedInputTokens } : {}),
  },
});
const toolCall = (toolCallId: string, name = "work"): ProviderEvent => ({
  type: "tool-call",
  toolCallId,
  name,
  args: "{}",
});
const text = (delta: string): ProviderEvent => ({ type: "text-delta", delta });

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetUnpricedWarnings();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  Usage.configure({ pricing: undefined });
  warn.mockRestore();
  vi.restoreAllMocks();
});

function worker(...scripts: ProviderEvent[][]) {
  const work = AgentTool.create({
    name: "work",
    description: "Work",
    inputSchema: s.object({}),
    execute: async () => "done",
  });
  const provider = fakeProvider(...scripts);
  return { agent: Agent.create({ name: "worker", provider, tools: [work], maxSteps: 20 }), provider };
}

describe("onModelCall", () => {
  test("hears every call inside the run: its steps, a tool's generate, a sub-run's steps", async () => {
    Usage.configure({ pricing: prices });
    const sub = Agent.create({ name: "sub", provider: fakeProvider([text("ok"), finish(1000, 10)]) });
    const review = AgentTool.create({
      name: "review",
      description: "x",
      inputSchema: s.object({}),
      outputSchema: s.object({ ok: s.boolean() }),
      execute: async (_input: unknown, ctx: ToolContext) => {
        await ctx.generate({
          provider: fakeProvider([{ type: "output-delta", delta: '{"ok":true}' }, finish(100, 1)]),
          prompt: "x",
          output: s.object({ ok: s.boolean() }),
        });
        await ctx.runAgent(sub, { prompt: "go" });
        return { ok: true };
      },
    });
    const agent = Agent.create({
      name: "lead",
      provider: fakeProvider([toolCall("c1", "review"), finish(10, 1)], [text("done"), finish(2000, 2, 1000)]),
      tools: [review],
    });
    const calls: ModelCallReport[] = [];
    const reports: UsageReport[] = [];
    const result = await agent
      .stream({
        messages: [],
        threadId: "t_1",
        usageLimits: {
          onModelCall: (call) => void calls.push(call),
          onUsage: (report) => void reports.push(report),
        },
      })
      .result();

    expect(calls.map((call) => [call.usage.inputTokens, call.usage.outputTokens])).toEqual([
      [10, 1],
      [100, 1],
      [1000, 10],
      [2000, 2],
    ]);
    expect(calls[3]).toEqual({
      runId: result.runId,
      threadId: "t_1",
      agent: "lead",
      model: "fake",
      usage: { inputTokens: 2000, outputTokens: 2, totalTokens: 2002, cachedInputTokens: 1000 },
      // 1000 fresh at $1, 1000 cached at $0.10, 2 out at $10.
      costUsd: (1000 * 1 + 1000 * 0.1 + 2 * 10) / 1_000_000,
    });
    const total = calls.reduce((sum, call) => sum + call.costUsd!, 0);
    expect(result.usage.costUsd).toBeCloseTo(total);

    // The turn: its usage split as the providers report it, and its cost.
    const final = reports.at(-1)!;
    expect(final.final).toBe(true);
    expect(final.usage).toMatchObject({
      inputTokens: 3110,
      outputTokens: 14,
      totalTokens: 3124,
      cachedInputTokens: 1000,
    });
    expect(final.usage).not.toHaveProperty("costUsd");
    expect(final.costUsd!.total).toBeCloseTo(total);
  });

  test("without pricing, or with a pricing function, a call has no costUsd", async () => {
    const calls: ModelCallReport[] = [];
    const onModelCall = (call: ModelCallReport) => void calls.push(call);
    await worker([text("ok"), finish(10, 1)]).agent.stream({ messages: [], usageLimits: { onModelCall } }).result();
    Usage.configure({ pricing: () => 5 });
    await worker([text("ok"), finish(10, 1)]).agent.stream({ messages: [], usageLimits: { onModelCall } }).result();
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call).not.toHaveProperty("costUsd");
  });

  test("a call the table can't price in full has no costUsd, as Usage.costUsd", async () => {
    // No cachedInput price: a call with cache reads is unknown, not priced at `input`.
    Usage.configure({ pricing: { fake: { input: 1, output: 10 } } });
    const { agent } = worker([toolCall("c1"), finish(2000, 2, 1000)], [text("ok"), finish(10, 1)]);
    const calls: ModelCallReport[] = [];
    const result = await agent
      .stream({ messages: [], usageLimits: { onModelCall: (call) => void calls.push(call) } })
      .result();
    expect(calls[0]).not.toHaveProperty("costUsd");
    expect(calls[1]!.costUsd).toBeCloseTo((10 + 10) / 1_000_000);
    expect(result.usage.costUsd).toBeNull();
  });

  test("the hook gets a copy of the usage", async () => {
    const { agent } = worker([toolCall("c1"), finish(10, 1)], [text("ok"), finish(4, 0)]);
    const result = await agent
      .stream({
        messages: [],
        usageLimits: {
          onModelCall: (call) => {
            call.usage.inputTokens = 1_000_000;
          },
        },
      })
      .result();
    expect(result.usage.inputTokens).toBe(14);
  });

  test("a throw or a rejection is logged and the run goes on", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { agent } = worker([toolCall("c1"), finish(10, 1)], [text("ok"), finish(10, 1)]);
    let n = 0;
    const result = await agent
      .stream({
        messages: [],
        usageLimits: {
          onModelCall: () => {
            if (n++ === 0) throw new Error("boom");
            return Promise.reject(new Error("later"));
          },
        },
      })
      .result();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(result.finishReason).toBe("stop");
    const messages = logged.mock.calls.map((call) => String(call[0]));
    expect(messages.filter((message) => message.includes("usageLimits.onModelCall threw"))).toHaveLength(2);
  });
});

describe("run.costUsd", () => {
  test("stops the run before the model call after its cost reached the limit", async () => {
    Usage.configure({ pricing: prices });
    // Each step costs $1: a million tokens in at $1.
    const { agent, provider } = worker(
      [toolCall("c1"), finish(1_000_000, 0)],
      [toolCall("c2"), finish(1_000_000, 0)],
      [toolCall("c3"), finish(1_000_000, 0)],
    );
    const run = agent.stream({ messages: [], usageLimits: { run: { costUsd: 1.5 } } });
    const events: AgentStreamEvent[] = [];
    for await (const event of run) events.push(event);
    const result = await run.result();

    expect(provider.calls).toHaveLength(2);
    expect(result.finishReason).toBe("error");
    expect(result.error).toMatchObject({
      code: "usage_limit",
      retryable: false,
      usageLimit: { scope: "run", metric: "costUsd", limit: 1.5, used: 2 },
    });
    const frame = events.find((event) => event.type === "error") as any;
    expect(frame.error.message).toBe("The run reached its usage limit of 1.5 USD and was stopped.");
    // The transcript is whole: both steps' tools ran and their results are kept.
    const results = result.messages.flatMap((message) =>
      message.content.filter((part) => part.type === "tool-result"),
    );
    expect(results).toHaveLength(2);
  });

  test("a run under its cost limit ends as usual", async () => {
    Usage.configure({ pricing: prices });
    const { agent } = worker([toolCall("c1"), finish(10, 1)], [text("ok"), finish(10, 1)]);
    const result = await agent.stream({ messages: [], usageLimits: { run: { costUsd: 1 } } }).result();
    expect(result.finishReason).toBe("stop");
  });

  test("an unpriced call counts 0 and is warned once; the priced ones still reach the cap", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // "other" has no price: its calls count 0, "fake"'s count $1 each.
    Usage.configure({ pricing: prices });
    const generating = AgentTool.create({
      name: "work",
      description: "x",
      inputSchema: s.object({}),
      execute: async (_input: unknown, ctx: ToolContext) => {
        const other = Object.assign(
          fakeProvider([{ type: "output-delta", delta: '{"ok":true}' }, finish(5_000_000, 0)]),
          { model: "other" },
        );
        await ctx.generate({
          provider: other as ReturnType<typeof fakeProvider>,
          prompt: "x",
          output: s.object({ ok: s.boolean() }),
        });
        return "done";
      },
    });
    const provider = fakeProvider(
      [toolCall("c1"), finish(1_000_000, 0)],
      [toolCall("c2"), finish(1_000_000, 0)],
      [toolCall("c3"), finish(1_000_000, 0)],
    );
    const agent = Agent.create({ name: "worker", provider, tools: [generating], maxSteps: 20 });
    const result = await agent.stream({ messages: [], usageLimits: { run: { costUsd: 2 } } }).result();

    expect(result.usage.costUsd).toBeNull();
    expect(provider.calls).toHaveLength(2);
    expect(result.error?.usageLimit).toMatchObject({ metric: "costUsd", used: 2 });
    const warnings = logged.mock.calls
      .map((call) => String(call[0]))
      .filter((message) => message.includes("the cap counts the priced calls only"));
    expect(warnings).toHaveLength(1);
  });

  test("a sub-run gets what is left of the budget", async () => {
    Usage.configure({ pricing: prices });
    const subProvider = fakeProvider(
      [toolCall("s1"), finish(1_000_000, 0)],
      [toolCall("s2"), finish(1_000_000, 0)],
      [toolCall("s3"), finish(1_000_000, 0)],
    );
    const sub = worker().agent;
    const subAgent = Agent.create({ name: "sub", provider: subProvider, tools: sub.tools, maxSteps: 20 });
    const delegate = AgentTool.create({
      name: "delegate",
      description: "x",
      inputSchema: s.object({}),
      execute: async (_input: unknown, ctx: ToolContext) => {
        await ctx.runAgent(subAgent, { prompt: "go" });
        return "done";
      },
    });
    const provider = fakeProvider([toolCall("c1", "delegate"), finish(1_000_000, 0)], [text("ok"), finish(10, 1)]);
    const agent = Agent.create({ name: "lead", provider, tools: [delegate], maxSteps: 20 });
    const result = await agent.stream({ messages: [], usageLimits: { run: { costUsd: 2.5 } } }).result();

    // The lead spent $1; the sub-run had $1.5 left: two calls, then stopped.
    expect(subProvider.calls).toHaveLength(2);
    // The lead stops before its next call: $3 spent across the tree.
    expect(provider.calls).toHaveLength(1);
    expect(result.error?.usageLimit).toMatchObject({ metric: "costUsd", limit: 2.5, used: 3 });
  });

  test("a limit that can't be meant throws at stream", () => {
    const { agent } = worker([text("ok"), finish(10, 1)]);
    expect(() => agent.stream({ messages: [], usageLimits: { run: { costUsd: -1 } } })).toThrow(
      /usageLimits\.run\.costUsd` to -1/,
    );
    expect(() => agent.stream({ messages: [], usageLimits: { run: { costUsd: Number.NaN } } })).toThrow();
  });
});
