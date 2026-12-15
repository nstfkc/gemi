process.env.SECRET ??= "agent-test-secret";

import { describe, expect, test, vi } from "vitest";
import { Agent, AgentTool, type RepeatedToolRefusal } from "./Agent";
import type { ProviderEvent } from "./AgentProvider";
import { fakeProvider } from "./providers/fakeProvider";
import { toolResultOutput } from "./providers/request";
import { ToolError, ToolRefusal } from "./redact";
import { s } from "./Schema";
import type { AgentMessage, ToolResultPart } from "./types";

// A tool declining a call with a `ToolRefusal`, and the opt-in rule that the
// same refusal twice ends the run (#1474).

const toolCall = (toolCallId: string, name: string, args: unknown): ProviderEvent => ({
  type: "tool-call",
  toolCallId,
  name,
  args: JSON.stringify(args),
});

const finish = (): ProviderEvent => ({
  type: "finish",
  reason: "stop",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
});

const reply = (text: string): ProviderEvent[] => [{ type: "text-delta", delta: text }, finish()];
const step = (...calls: ProviderEvent[]): ProviderEvent[] => [...calls, finish()];

/** Refuses with `not_at_checkin` until `ready` is set; answers `{ started: true }` then. */
function startTool(how: "return" | "throw" = "return", ready = () => false) {
  return AgentTool.create({
    name: "start",
    description: "Start the build",
    inputSchema: s.object({ note: s.string() }),
    execute: async () => {
      if (!ready()) {
        const refusal = new ToolRefusal("not_at_checkin", "The check-in has to be answered first.");
        if (how === "throw") throw refusal;
        return refusal;
      }
      return { started: true };
    },
  });
}

function assignTool() {
  return AgentTool.create({
    name: "assign",
    description: "Assign work",
    inputSchema: s.object({}),
    execute: async () => new ToolRefusal("checkin_waits", "A check-in is open."),
  });
}

async function run(agent: { stream: (params: any) => any }, params: Record<string, unknown> = {}) {
  const stream = agent.stream({ messages: [], turn: { text: "start it" }, ...params });
  const done = (async () => {
    for await (const _ of stream);
  })();
  const result = await stream.result();
  await done;
  return result;
}

const results = (messages: AgentMessage[]) =>
  messages.flatMap((m) => m.content).filter((p): p is ToolResultPart => p.type === "tool-result");

const texts = (message: AgentMessage | undefined) =>
  (message?.content ?? [])
    .filter((part: any) => part.type === "text")
    .map((part: any) => part.text)
    .join("");

describe("ToolRefusal", () => {
  test("is a ToolError that is not retryable and keeps its code", () => {
    const refusal = new ToolRefusal("not_found", "There is no page 7.");
    expect(refusal).toBeInstanceOf(ToolError);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal.name).toBe("ToolRefusal");
    expect(refusal.code).toBe("not_found");
    expect(refusal.message).toBe("There is no page 7.");
    expect(refusal.retryable).toBe(false);
  });

  test.each(["return", "throw"] as const)(
    "a %sed refusal is a tool_refused error result, and the run carries on",
    async (how) => {
      const provider = fakeProvider(step(toolCall("c1", "start", { note: "go" })), reply("Answer the check-in first."));
      const agent = Agent.create({ name: "builder", provider, tools: [startTool(how)] });

      const result = await run(agent);

      expect(provider.calls).toHaveLength(2);
      expect(result.finishReason).toBe("stop");
      expect(results(result.messages)).toEqual([
        {
          type: "tool-result",
          toolCallId: "c1",
          name: "start",
          status: "error",
          error: {
            code: "tool_refused",
            message: "The check-in has to be answered first.",
            toolCallId: "c1",
            retryable: false,
          },
          refusal: { code: "not_at_checkin" },
        },
      ]);
    },
  );

  test("the model reads a refusal, with its code and message, not a failure", () => {
    const text = toolResultOutput({
      type: "tool-result",
      toolCallId: "c1",
      name: "start",
      status: "error",
      error: { code: "tool_refused", message: "The check-in has to be answered first.", retryable: false },
      refusal: { code: "not_at_checkin" },
    });
    expect(text).toContain("The tool refused this call, so it did not run.");
    expect(text).toContain("Refusal (not_at_checkin): The check-in has to be answered first.");
    expect(text).not.toContain("failed");
  });

  test("a refusal is not logged as a tool failure, and goes through redactError", async () => {
    const provider = fakeProvider(step(toolCall("c1", "start", { note: "go" })), reply("ok"));
    const agent = Agent.create({ name: "builder", provider, tools: [startTool()] });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const redactError = vi.fn((error: any) => ({ ...error, message: "redacted" }));

    const result = await run(agent, { redactError });

    expect(errorLog).not.toHaveBeenCalled();
    errorLog.mockRestore();
    expect(redactError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "tool_refused" }),
      expect.objectContaining({ source: "tool", toolName: "start", cause: expect.any(ToolRefusal) }),
    );
    const [part] = results(result.messages);
    expect(part).toMatchObject({ status: "error", error: { message: "redacted" }, refusal: { code: "not_at_checkin" } });
  });

  test("a tool returning a plain refusal-shaped object is an ordinary ok result, as before", async () => {
    const legacy = AgentTool.create({
      name: "legacy",
      description: "Refuses by hand",
      inputSchema: s.object({}),
      execute: async () => ({ refused: { code: "nope", message: "No." } }),
    });
    const provider = fakeProvider(
      step(toolCall("c1", "legacy", {})),
      step(toolCall("c2", "legacy", {})),
      reply("done"),
    );
    const agent = Agent.create({
      name: "builder",
      provider,
      tools: [legacy],
      endRunOnRepeatedRefusal: true,
    });

    const result = await run(agent);

    expect(provider.calls).toHaveLength(3);
    expect(results(result.messages).map((part) => part.status)).toEqual(["ok", "ok"]);
    expect(results(result.messages)[0]).toMatchObject({ output: { refused: { code: "nope", message: "No." } } });
  });
});

describe("endRunOnRepeatedRefusal", () => {
  const loop = () =>
    fakeProvider(
      step(toolCall("c1", "start", { note: "a" })),
      step(toolCall("c2", "start", { note: "b" })),
      step(toolCall("c3", "start", { note: "c" })),
      reply("never"),
    );

  test("off by default: the model is asked after every refusal", async () => {
    const provider = loop();
    const agent = Agent.create({ name: "builder", provider, tools: [startTool()] });

    const result = await run(agent);

    expect(provider.calls).toHaveLength(4);
    expect(results(result.messages)).toHaveLength(3);
    expect(result.finishReason).toBe("stop");
  });

  test("true: the second identical refusal ends the run, whatever the input, with no closing text", async () => {
    const provider = loop();
    const agent = Agent.create({
      name: "builder",
      provider,
      tools: [startTool("throw")],
      endRunOnRepeatedRefusal: true,
    });

    const result = await run(agent);

    expect(provider.calls).toHaveLength(2);
    expect(result.finishReason).toBe("stop");
    expect(results(result.messages).map((part) => part.toolCallId)).toEqual(["c1", "c2"]);
    // The tool results are the run's last message.
    expect(result.messages.at(-1)!.content.map((part) => part.type)).toEqual(["tool-call", "tool-result"]);
  });

  test("a string from the function is the closing message; it gets the repeat and the run's context", async () => {
    const provider = loop();
    const decide = vi.fn(
      (refusal: RepeatedToolRefusal<{ locale: string }>) =>
        `(${refusal.context.locale}) I could not start: ${refusal.message}`,
    );
    const agent = Agent.withContext<{ locale: string }>().agent({
      name: "builder",
      provider,
      tools: [startTool()],
      endRunOnRepeatedRefusal: decide,
    });

    const result = await run(agent, { context: { locale: "en" } });

    expect(provider.calls).toHaveLength(2);
    expect(result.finishReason).toBe("stop");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0]).toEqual({
      name: "start",
      code: "not_at_checkin",
      message: "The check-in has to be answered first.",
      toolCallId: "c2",
      input: { note: "b" },
      context: { locale: "en" },
    });
    const closing = result.messages.at(-1)!;
    expect(closing.role).toBe("assistant");
    expect(texts(closing)).toBe("(en) I could not start: The check-in has to be answered first.");
    expect(closing.finishReason).toBe("stop");
  });

  test("false from the function carries on, and it is asked again on the next repeat", async () => {
    const provider = loop();
    const decide = vi.fn(() => false);
    const agent = Agent.create({
      name: "builder",
      provider,
      tools: [startTool()],
      endRunOnRepeatedRefusal: decide,
    });

    const result = await run(agent);

    expect(provider.calls).toHaveLength(4);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(texts(result.messages.at(-1))).toBe("never");
  });

  test("a function that throws is logged and ends the run with no text", async () => {
    const provider = loop();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const agent = Agent.create({
      name: "builder",
      provider,
      tools: [startTool()],
      endRunOnRepeatedRefusal: () => {
        throw new Error("boom");
      },
    });

    const result = await run(agent);

    expect(provider.calls).toHaveLength(2);
    expect(result.finishReason).toBe("stop");
    expect(errorLog.mock.calls.some((call) => String(call[0]).includes("endRunOnRepeatedRefusal threw"))).toBe(true);
    errorLog.mockRestore();
  });

  test("different codes, or the same code from different tools, are not a repeat", async () => {
    const shared = AgentTool.create({
      name: "other",
      description: "Also refuses with not_at_checkin",
      inputSchema: s.object({}),
      execute: async () => new ToolRefusal("not_at_checkin", "Not yet."),
    });
    const provider = fakeProvider(
      step(toolCall("c1", "start", { note: "a" })),
      step(toolCall("c2", "assign", {})),
      step(toolCall("c3", "other", {})),
      reply("stopped asking"),
    );
    const agent = Agent.create({
      name: "builder",
      provider,
      tools: [startTool(), assignTool(), shared],
      endRunOnRepeatedRefusal: true,
    });

    const result = await run(agent);

    expect(provider.calls).toHaveLength(4);
    expect(texts(result.messages.at(-1))).toBe("stopped asking");
  });

  test("two identical refusals in one step are not a repeat: the model has seen neither", async () => {
    const provider = fakeProvider(
      step(toolCall("c1", "assign", {}), toolCall("c2", "assign", {})),
      step(toolCall("c3", "assign", {})),
      reply("never"),
    );
    const decide = vi.fn(() => "Nothing could be assigned while the check-in is open.");
    const agent = Agent.create({
      name: "builder",
      provider,
      tools: [assignTool()],
      endRunOnRepeatedRefusal: decide,
    });

    const result = await run(agent);

    // The parallel pair goes back to the model; the next step's call repeats.
    expect(provider.calls).toHaveLength(2);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0]).toMatchObject({ toolCallId: "c3" });
    expect(texts(result.messages.at(-1))).toBe("Nothing could be assigned while the check-in is open.");
  });

  test("each distinct repeat in a step is asked about, in call order, until one ends the run", async () => {
    const provider = fakeProvider(
      step(toolCall("c1", "start", { note: "a" }), toolCall("c2", "assign", {})),
      step(
        toolCall("c3", "start", { note: "b" }),
        toolCall("c4", "start", { note: "c" }),
        toolCall("c5", "assign", {}),
      ),
      reply("never"),
    );
    const decide = vi.fn((refusal: RepeatedToolRefusal) =>
      refusal.code === "checkin_waits" ? "A check-in is open, so nothing was assigned." : false,
    );
    const agent = Agent.create({
      name: "builder",
      provider,
      tools: [startTool(), assignTool()],
      endRunOnRepeatedRefusal: decide,
    });

    const result = await run(agent);

    expect(provider.calls).toHaveLength(2);
    // Once per tool and code: c4 repeats what c3 already reported.
    expect(decide.mock.calls.map(([refusal]) => [refusal.toolCallId, refusal.code])).toEqual([
      ["c3", "not_at_checkin"],
      ["c5", "checkin_waits"],
    ]);
    expect(texts(result.messages.at(-1))).toBe("A check-in is open, so nothing was assigned.");
  });

  test("every repeat in a step answered with carry-on carries on", async () => {
    const provider = fakeProvider(
      step(toolCall("c1", "start", { note: "a" }), toolCall("c2", "assign", {})),
      step(toolCall("c3", "start", { note: "b" }), toolCall("c4", "assign", {})),
      reply("carried on"),
    );
    const decide = vi.fn(() => null);
    const agent = Agent.create({
      name: "builder",
      provider,
      tools: [startTool(), assignTool()],
      endRunOnRepeatedRefusal: decide,
    });

    const result = await run(agent);

    expect(provider.calls).toHaveLength(3);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(texts(result.messages.at(-1))).toBe("carried on");
  });

  test("the count is per run: the next run starts from zero", async () => {
    const provider = fakeProvider(
      step(toolCall("c1", "start", { note: "a" })),
      reply("first run done"),
      step(toolCall("c2", "start", { note: "b" })),
      reply("second run done"),
    );
    const agent = Agent.create({
      name: "builder",
      provider,
      tools: [startTool()],
      endRunOnRepeatedRefusal: true,
    });

    const first = await run(agent);
    expect(texts(first.messages.at(-1))).toBe("first run done");
    // One refusal in the first run, one in the second: never twice in a run.
    const second = await run(agent, { messages: first.messages });
    expect(texts(second.messages.at(-1))).toBe("second run done");
    expect(provider.calls).toHaveLength(4);
  });

  test("Agent.create rejects a value that is neither a boolean nor a function", () => {
    expect(() =>
      Agent.create({
        name: "builder",
        provider: loop(),
        tools: [startTool()],
        endRunOnRepeatedRefusal: "yes" as any,
      }),
    ).toThrow(/endRunOnRepeatedRefusal that is neither a boolean nor a function/);
  });
});
