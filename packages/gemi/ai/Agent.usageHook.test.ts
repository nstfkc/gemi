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
      cost: (1000 * 1 + 1000 * 0.1 + 2 * 10) / 1_000_000,
    });
    const total = calls.reduce((sum, call) => sum + call.cost!, 0);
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

  test("without pricing a call has no cost", async () => {
    const { agent } = worker([text("ok"), finish(10, 1)]);
    const calls: ModelCallReport[] = [];
    await agent.stream({ messages: [], usageLimits: { onModelCall: (call) => void calls.push(call) } }).result();
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("cost");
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

  test("an unknown cost (no price for the model) isn't checked", async () => {
    const { agent } = worker([toolCall("c1"), finish(1_000_000, 0)], [text("ok"), finish(10, 1)]);
    const result = await agent.stream({ messages: [], usageLimits: { run: { costUsd: 0 } } }).result();
    expect(result.finishReason).toBe("stop");
  });

  test("a limit that can't be meant throws at stream", () => {
    const { agent } = worker([text("ok"), finish(10, 1)]);
    expect(() => agent.stream({ messages: [], usageLimits: { run: { costUsd: -1 } } })).toThrow(
      /usageLimits\.run\.costUsd` to -1/,
    );
    expect(() => agent.stream({ messages: [], usageLimits: { run: { costUsd: Number.NaN } } })).toThrow();
  });
});
