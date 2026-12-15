/**
 * Type-level tests for `ToolRefusal` (#1474): a refusal an `execute` returns
 * is not part of the tool's `Output`. Run with `bun run test:types`.
 */
import { describe, expectTypeOf, test } from "vitest";

import { Agent, AgentTool, type RepeatedToolRefusal } from "./Agent";
import { fakeProvider } from "./providers/fakeProvider";
import { ToolRefusal } from "./redact";
import { s } from "./Schema";

type OutputOfTool<T> = T extends AgentTool<any, any, infer O, any, any, any> ? O : never;

describe("ToolRefusal", () => {
  test("a returned refusal stays out of Output, for execute, toModel and endsRun", () => {
    const tool = AgentTool.create({
      name: "start",
      description: "Start",
      inputSchema: s.object({ id: s.string() }),
      execute: async ({ id }) => {
        if (id === "") return new ToolRefusal("missing_id", "Give an id.");
        return { started: id };
      },
      toModel: (output) => {
        expectTypeOf(output).toEqualTypeOf<{ started: string }>();
        return output.started;
      },
      endsRun: (output) => {
        expectTypeOf(output).toEqualTypeOf<{ started: string }>();
        return false;
      },
    });
    expectTypeOf<OutputOfTool<typeof tool>>().toEqualTypeOf<{ started: string }>();
  });

  test("a generator may return a refusal too", () => {
    const tool = AgentTool.create({
      name: "slow",
      description: "Slow",
      inputSchema: s.object({}),
      async *execute() {
        yield { pct: 50 };
        if (Math.random() > 2) return new ToolRefusal("busy", "Busy.");
        return { done: true };
      },
    });
    expectTypeOf<OutputOfTool<typeof tool>>().toEqualTypeOf<{ done: boolean }>();
  });

  test("the code can be typed", () => {
    type Code = "not_at_checkin" | "checkin_waits";
    const refusal = new ToolRefusal<Code>("checkin_waits", "A check-in is open.");
    expectTypeOf(refusal.code).toEqualTypeOf<Code>();
    // @ts-expect-error not one of the codes
    new ToolRefusal<Code>("other", "No.");
  });

  test("endRunOnRepeatedRefusal is a boolean or a function of the repeat with the agent's context", () => {
    const tool = AgentTool.create({
      name: "t",
      description: "t",
      inputSchema: s.object({}),
      execute: async () => 1,
    });
    Agent.create({ name: "a", provider: fakeProvider(), tools: [tool], endRunOnRepeatedRefusal: true });
    Agent.withContext<{ locale: string }>().agent({
      name: "a",
      provider: fakeProvider(),
      tools: [tool],
      endRunOnRepeatedRefusal: (refusal) => {
        expectTypeOf(refusal).toEqualTypeOf<RepeatedToolRefusal<{ locale: string }>>();
        return refusal.context.locale === "en" ? "Stopped." : undefined;
      },
    });
    Agent.create({
      name: "a",
      provider: fakeProvider(),
      tools: [tool],
      // @ts-expect-error neither a boolean nor a function
      endRunOnRepeatedRefusal: "yes",
    });
  });
});
