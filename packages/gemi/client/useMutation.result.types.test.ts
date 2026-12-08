import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, test } from "vitest";

/**
 * #1441: 0.256.0 spelled the mutation hooks' result as `MutationResult` (to
 * get past TS7056 once per-call params came in) and changed it on the way:
 * `trigger` of `usePost`/`usePut`/`usePatch`/`useDelete` resolved
 * `T | undefined`, `T` came from `config.updates` instead of the route, and
 * `error` gained `| null`. Two apps stopped type-checking.
 *
 * Each snippet asserts, with an exact type equality, what 0.255.0's published
 * declarations (`dist/client/useMutation.d.ts`) said, so any drift fails here
 * rather than in an application. Checked under `strict` with a real `RPC`
 * augmentation, the way an application checks them; see
 * `useMutation.types.test.ts` for the harness.
 */

const CLIENT = import.meta.dirname;

const prelude = `
import type { ApiRouterHandler } from "../http/ApiRouter";
import type { MutationError, WithMutationErrorHelpers } from "./MutationError";
import { useDelete, useMutation, usePatch, usePost, usePut } from "./useMutation";
type Review = { number: number; body: string };
type Answer = { review: Review };
type Taken = { kind: "taken"; message: string };
declare module "./rpc" {
  interface RPC {
    "GET:/projects/:appId/reviews": ApiRouterHandler<{}, Promise<{ reviews: Review[] }>, {}>;
    "POST:/projects/:appId/reviews": ApiRouterHandler<{ body: string }, Promise<Answer>, {}, Taken>;
    "PUT:/projects/:appId/reviews/:reviewId": ApiRouterHandler<{ body: string }, Promise<Answer>, {}, Taken>;
    "PATCH:/projects/:appId/reviews/:reviewId": ApiRouterHandler<{ body: string }, Promise<Answer>, {}, Taken>;
    "DELETE:/projects/:appId/reviews/:reviewId": ApiRouterHandler<{}, Promise<Answer>, {}, Taken>;
  }
}
type Equal<A, B> =
  (<X>() => X extends A ? 1 : 2) extends (<X>() => X extends B ? 1 : 2) ? true : false;
type Resolved<F> = F extends (...args: any[]) => Promise<infer R> ? R : never;
type RouteError = WithMutationErrorHelpers<MutationError | Taken>;
`;

// The 0.255.0 shape of a wrapper's result, field by field.
const wrapperChecks = (hook: string) => `
  const trigger: Equal<Resolved<typeof ${hook}.trigger>, Answer> = true;
  const formData: Equal<Resolved<typeof ${hook}.trigger.formData>, Answer> = true;
  const data: Equal<typeof ${hook}.data, Answer> = true;
  const error: Equal<typeof ${hook}.error, RouteError> = true;
`;

const snippets = {
  post: `
    export function f() {
      const post = usePost("/projects/:appId/reviews", { params: { appId: "a1" } });
      ${wrapperChecks("post")}
    }`,
  put: `
    export function f() {
      const put = usePut("/projects/:appId/reviews/:reviewId");
      ${wrapperChecks("put")}
    }`,
  patch: `
    export function f() {
      const patch = usePatch("/projects/:appId/reviews/:reviewId");
      ${wrapperChecks("patch")}
    }`,
  delete: `
    export function f() {
      const del = useDelete("/projects/:appId/reviews/:reviewId");
      ${wrapperChecks("del")}
    }`,
  // The issue's repro: `updates` with a typed `data` must not change what
  // `trigger` resolves.
  postWithUpdates: `
    export async function f(appId: string) {
      const params = { appId };
      const post = usePost("/projects/:appId/reviews", { params }, {
        updates: [{
          path: "/projects/:appId/reviews" as const,
          params,
          data: <T,>(answer: { reviews: Review[] }, current: T): T => ({ ...current, ...answer }),
        }],
      });
      ${wrapperChecks("post")}
      const answer = await post.trigger({ body: "ok" }, { params: { appId: "a2" } });
      return answer.review.number;
    }`,
  // What apps wrote against 0.255.0 and 0.256.0 rejected with TS18048.
  readWithoutCheck: `
    export async function f(reviewId: string) {
      const created = await usePost("/projects/:appId/reviews").trigger({ body: "x" });
      const updated = await usePut("/projects/:appId/reviews/:reviewId").trigger({ body: "y" }, { params: { reviewId } });
      return created.review.number + updated.review.number;
    }`,
  // useMutation kept #623's `T | undefined` in 0.255.0, and formData `T`.
  mutation: `
    export function f() {
      const m = useMutation("POST", "/projects/:appId/reviews");
      const trigger: Equal<Resolved<typeof m.trigger>, Answer | undefined> = true;
      const formData: Equal<Resolved<typeof m.trigger.formData>, Answer> = true;
      const data: Equal<typeof m.data, Answer> = true;
      const error: Equal<typeof m.error, RouteError> = true;
    }`,
};

type Snippet = keyof typeof snippets;
let diagnostics: Record<Snippet, string[]>;

beforeAll(() => {
  const files = new Map(
    Object.entries(snippets).map(([name, body]) => [
      path.join(CLIENT, `__result_${name}__.ts`),
      prelude + body,
    ]),
  );
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile;
  host.getSourceFile = (name, version, ...rest) =>
    files.has(name)
      ? ts.createSourceFile(name, files.get(name)!, version)
      : getSourceFile.call(host, name, version, ...rest);
  const fileExists = host.fileExists;
  host.fileExists = (name) => files.has(name) || fileExists.call(host, name);

  const program = ts.createProgram([...files.keys()], options, host);
  diagnostics = Object.fromEntries(
    Object.keys(snippets).map((name) => [
      name,
      ts
        .getPreEmitDiagnostics(
          program,
          program.getSourceFile(path.join(CLIENT, `__result_${name}__.ts`)),
        )
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
    ]),
  ) as Record<Snippet, string[]>;
}, 60_000);

describe("mutation hooks return what 0.255.0 declared (#1441)", () => {
  test("usePost, usePut, usePatch and useDelete: the route's answer and errors", () => {
    expect(diagnostics.post).toEqual([]);
    expect(diagnostics.put).toEqual([]);
    expect(diagnostics.patch).toEqual([]);
    expect(diagnostics.delete).toEqual([]);
  });

  test("typed updates don't change what trigger resolves", () => {
    expect(diagnostics.postWithUpdates).toEqual([]);
  });

  test("trigger's answer reads without a check", () => {
    expect(diagnostics.readWithoutCheck).toEqual([]);
  });

  test("useMutation: trigger may resolve undefined, formData doesn't", () => {
    expect(diagnostics.mutation).toEqual([]);
  });
});
