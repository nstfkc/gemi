import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, expect, test } from "vitest";
import { loadTypeScript } from "../ai-client/extract";
import { swiftString } from "../ai-client/swift";
import { extractHttpApi } from "./extract";
import { httpCalls, type HttpNamespace } from "./calls";
import type { HttpApiModel, HttpRouteModel } from "./model";
import { renderHttpKotlin, renderHttpSwift } from "./render";

const cwd = path.join(import.meta.dirname, "../..");
const file = "bin/http-client/__fixtures__/notes.ts";
let api: HttpApiModel;

beforeAll(async () => {
  api = extractHttpApi(
    await loadTypeScript(cwd),
    { file, exportName: "default" },
    { cwd },
  );
  expect(api.warnings).toEqual([expect.stringContaining("createdAt")]);
  expect(api.routes.map((route) => route.key)).toEqual([
    "GET:/notes",
    "GET:/notes/:id",
    "PATCH:/notes/:id",
    "POST:/notes",
  ]);
}, 60_000);

const kotlinPackage = "dev.gemijs.chat.generated";
test.each([
  [
    "../gemi-swift/Tests/GemiChatTests/Generated/NotesApi.swift",
    (model: HttpApiModel) => renderHttpSwift(model, "Api"),
  ],
  [
    "../gemi-kotlin/gemi-chat/src/test/kotlin/dev/gemijs/chat/generated/NotesApi.kt",
    (model: HttpApiModel) => renderHttpKotlin(model, kotlinPackage, "Api"),
  ],
] as const)(
  "checked-in HTTP models match the router in %s",
  (relative, render) => {
    const target = path.resolve(cwd, relative);
    const source = render(api);
    if (process.env.GEMI_UPDATE_FIXTURES === "1") writeFileSync(target, source);
    expect(
      source,
      `${relative} is stale. Rerun with GEMI_UPDATE_FIXTURES=1.`,
    ).toBe(readFileSync(target, "utf8"));
  },
);

test("escapes Swift wire strings as Unicode scalars", () => {
  expect(swiftString("\b\f\u0000\\u0000😀")).toBe(
    '"\\u{8}\\u{c}\\u{0000}\\\\u0000😀"',
  );
  expect(() => swiftString("\ud800")).toThrow("lone surrogate");
});

test("an object with ordinary keys imports only Serializable in Kotlin", () => {
  const type = api.types.find((type) => type.name === "PATCHNotesIdInput")!;
  const source = renderHttpKotlin({ ...api, types: [type] }, kotlinPackage);
  expect(source.match(/^import .*$/gm)).toEqual([
    "import kotlinx.serialization.Serializable",
  ]);
});

test("a union with a raw variant preserves the complete JSON payload", () => {
  const model: HttpApiModel = {
    ...api,
    types: [
      {
        kind: "union",
        name: "Event",
        discriminant: "kind",
        variants: [{ value: "custom", type: { kind: "json" } }],
      },
    ],
  };
  expect(renderHttpSwift(model)).toContain(
    "public typealias Event = JSONValue",
  );
  expect(renderHttpKotlin(model, kotlinPackage)).toContain(
    "public typealias Event = JsonElement",
  );
});

/** A route as the extractor would describe it, with no input, no params type and no errors. */
function route(
  key: string,
  rest: Partial<HttpRouteModel> = {},
): HttpRouteModel {
  const [method, path] = key.split(":/", 2) as [
    HttpRouteModel["method"],
    string,
  ];
  return {
    key,
    method,
    path: "/" + path,
    pathParameters: [...path.matchAll(/:(\w+)([?*]?)/g)].map(
      ([, name, mark]) => ({
        name: name!,
        optional: mark === "?",
        catchAll: mark === "*",
      }),
    ),
    params: { kind: "none" },
    input: {
      location: method === "GET" ? "query" : "body",
      type: { kind: "none" },
    },
    response: { kind: "string" },
    error: { kind: "never" },
    ...rest,
  };
}
const model = (...routes: HttpRouteModel[]): HttpApiModel => ({
  source: "test",
  routes,
  types: [],
  warnings: [],
});
/** `notes.get(id)`, for every call in the tree. */
function spelled(node: HttpNamespace, prefix = ""): string[] {
  return [
    ...node.calls.map((call) => `${prefix}${call.name}(${call.param ?? ""})`),
    ...node.children.flatMap((child) =>
      spelled(child, `${prefix}${child.name}.`),
    ),
  ];
}

test("the notes fixture is called through one namespace", () => {
  const { root, warnings } = httpCalls(api);
  expect(spelled(root)).toEqual([
    "notes.list()",
    "notes.get(id)",
    "notes.patch(id)",
    "notes.create()",
  ]);
  expect(warnings).toEqual([]);
});

test("collection and item routes share a namespace and stay apart", () => {
  const list = {
    response: { kind: "array", item: { kind: "string" } },
  } as const;
  const { root, warnings } = httpCalls(
    model(
      route("GET:/notes", list),
      route("GET:/notes/:noteId"),
      route("GET:/settings"),
      route("PATCH:/notes"),
      route("PATCH:/notes/:id"),
      route("PUT:/notes/:id"),
      route("DELETE:/notes/:id"),
      route("POST:/admin/user-notes"),
    ),
  );
  expect(spelled(root).sort()).toEqual([
    "admin.userNotes.create()",
    "notes.delete(id)",
    "notes.get(noteId)",
    "notes.list()",
    "notes.patch()",
    "notes.patch(id)",
    "notes.update(id)",
    "settings.get()",
  ]);
  expect(warnings).toEqual([]);
});

test("namespaces that collide after casing, or with a function, are numbered", () => {
  const colliding = model(
    route("GET:/user-notes"),
    route("GET:/userNotes/:id"),
    route("GET:/notes/list"),
    route("GET:/class"),
    route("GET:/in/:in"),
    route("GET:/when/:body"),
  );
  const { root, warnings } = httpCalls(colliding);
  expect(spelled(root)).toEqual([
    "class2.get()",
    "in.get(in)",
    "notes.list2.get()",
    "userNotes.get()",
    "userNotes2.get(id)",
    "when.get(body2)",
  ]);
  expect(warnings).toEqual([
    "/class: namespace class renamed to class2.",
    "/notes/list: namespace list renamed to list2.",
    "/userNotes: namespace userNotes renamed to userNotes2.",
  ]);
  const swift = renderHttpSwift(colliding, "Api");
  expect(swift).toContain(
    "public var `in`: InRoutes { InRoutes(client: client) }",
  );
  expect(swift).toContain(
    "public func get(`in`: String) async throws -> String {",
  );
  const kotlin = renderHttpKotlin(colliding, kotlinPackage, "Api");
  expect(kotlin).toContain(
    "public val `when`: WhenRoutes = WhenRoutes(client)",
  );
  expect(kotlin).toContain('segments = listOf("user-notes")');
});

test("routes without a supported shape are left out with a warning", async () => {
  const broad = extractHttpApi(
    await loadTypeScript(cwd),
    { file: "bin/http-client/__fixtures__/api.ts", exportName: "default" },
    { cwd },
  );
  const { root, warnings } = httpCalls(broad);
  expect(spelled(root)).toEqual(
    expect.arrayContaining([
      "resources.list()",
      "resources.get(id)",
      "resources.update(id)",
    ]),
  );
  expect(
    warnings.filter((warning) => warning.includes("no native call")),
  ).toEqual([
    "DELETE:/resources/:id: no native call, a void response is not supported.",
    "GET:/errors: no native call, a never response is not supported.",
    "GET:/files/:path*: no native call, only static segments and at most one trailing required :param are supported.",
    "GET:/maybe-empty: no native call, a json response is not supported.",
    "GET:/maybe-undefined: no native call, a json response is not supported.",
    "GET:/maybe-void: no native call, a json response is not supported.",
    "GET:/mismatch/:noteId: no native call, :noteId is not a required string.",
    "GET:/mixed-tags: no native call, a json response is not supported.",
    "GET:/null: no native call, a null response is not supported.",
    "GET:/search/:org/:cursor?: no native call, only static segments and at most one trailing required :param are supported.",
    "POST:/upload: no native call, the input has a field with no JSON type.",
    "POST:/void: no native call, a void response is not supported.",
  ]);
  const repeated = httpCalls(
    model(route("GET:/notes/:id"), route("GET:/notes/:slug")),
  );
  expect(repeated.warnings).toEqual([
    "GET:/notes/:slug: no native call, another route has the same path.",
  ]);
}, 60_000);

test("a Kotlin exception steps aside for a model of the same name", () => {
  const taken = {
    kind: "object" as const,
    name: "GETNotesIdErrorException",
    properties: [],
  };
  const source = renderHttpKotlin(
    { ...api, types: [...api.types, taken] },
    kotlinPackage,
    "Api",
  );
  expect(source).toContain("public class GETNotesIdErrorException2(");
  expect(source).toContain("exception = ::GETNotesIdErrorException2,");
});
