import { describe, expect, expectTypeOf, test } from "vitest";
import { s, supportsStrict } from "./Schema";

/**
 * `s.object(shape, { unknownKeys: "passthrough" })` (#1508): an object whose
 * listed fields are checked and whose other keys are kept, emitted without
 * `additionalProperties: true`. Written for a remote MCP route tool's
 * `output`, which names the fields it is sure of and passes the rest through.
 */
describe("s.object passthrough", () => {
  const answer = s.object({ id: s.string(), status: s.string() }, { unknownKeys: "passthrough" });

  test("keeps keys the shape does not list, and still checks the ones it does", () => {
    const value = { id: "j1", status: "done", url: "https://x.test/a.png", meta: { w: 2 } };
    expect(answer.parse(value)).toEqual(value);
    const bad = answer.validate({ id: 1, status: "done", extra: 1n });
    expect(bad.ok === false && bad.issues.map((i) => [i.path, i.code])).toEqual([
      [["id"], "type"],
      [["extra"], "type"],
    ]);
  });

  test("emits additionalProperties: true, and is not strict", () => {
    expect(answer.toJSONSchema()).toEqual({
      type: "object",
      properties: { id: { type: "string" }, status: { type: "string" } },
      required: ["id", "status"],
      additionalProperties: true,
    });
    expect(supportsStrict(answer)).toBe(false);
    expect(supportsStrict(s.object({ id: s.string() }))).toBe(true);
  });

  test("an open object nested in a closed one makes the whole schema non-strict", () => {
    const outer = s.object({ detail: answer });
    expect(outer.toJSONSchema().additionalProperties).toBe(false);
    expect(outer.toJSONSchema().properties?.detail?.additionalProperties).toBe(true);
    expect(supportsStrict(outer)).toBe(false);
  });

  test("read back off a hand-built schema that carries it, as McpRegistry's are", () => {
    const json = s.object({ detail: answer }).toJSONSchema();
    const handBuilt = {
      toJSONSchema: () => json,
      safeParse: answer.safeParse,
      parse: answer.parse,
    };
    expect(supportsStrict(handBuilt as never)).toBe(false);
    const closed = s.object({ detail: s.object({ id: s.string() }) }).toJSONSchema();
    expect(supportsStrict({ ...handBuilt, toJSONSchema: () => closed } as never)).toBe(true);
  });

  test("s.fromJSONSchema reads additionalProperties: true back as an open object", () => {
    const read = s.fromJSONSchema(answer.toJSONSchema());
    expect(read.toJSONSchema()).toEqual(answer.toJSONSchema());
    expect(read.parse({ id: "a", status: "b", more: 1 })).toEqual({
      id: "a",
      status: "b",
      more: 1,
    });
    expect(supportsStrict(read)).toBe(false);
  });

  test("a plain s.object still drops unknown keys", () => {
    expect(s.object({ id: s.string() }).parse({ id: "a", extra: 1 })).toEqual({ id: "a" });
  });

  test("refuses an option it does not know", () => {
    expect(() => s.object({}, { unknownKeys: "error" } as never)).toThrow(/must be "passthrough"/);
  });

  test("types the listed fields and lets other keys through", () => {
    const value = answer.parse({ id: "a", status: "b" });
    expectTypeOf(value.id).toEqualTypeOf<string>();
    expectTypeOf(value.other).toEqualTypeOf<unknown>();
  });
});
