import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, test } from "vitest";

/**
 * `trigger(body, { params })` (#1438): the call's params are typed from the
 * route's param names, on every mutation hook and `useUpload`. Checked the way
 * an application checks them (`strict`, a real `RPC` augmentation), since this
 * package compiles with `strict: false`. See `useMutation.types.test.ts` for
 * the harness.
 */

const CLIENT = import.meta.dirname;

const prelude = `
import type { ApiRouterHandler } from "../http/ApiRouter";
import { useDelete, usePatch, usePost, usePut, useUpload } from "./useMutation";
type Picture = { id: string };
declare module "./rpc" {
  interface RPC {
    "POST:/stores/:storeId/products/:productId/pictures": ApiRouterHandler<{ prompt: string }, Promise<Picture>, {}>;
    "PUT:/products/:productId": ApiRouterHandler<{ name: string }, Promise<Picture>, {}>;
    "PATCH:/products/:productId": ApiRouterHandler<{ name: string }, Promise<Picture>, {}>;
    "DELETE:/products/:productId": ApiRouterHandler<{}, Promise<Picture>, {}>;
    "POST:/products": ApiRouterHandler<{ name: string }, Promise<Picture>, {}>;
  }
}
`;

const snippets = {
  callParams: `
    export async function f(storeId: string, productId: string) {
      const { trigger } = usePost("/stores/:storeId/products/:productId/pictures", { params: { storeId } });
      const picture = await trigger({ prompt: "a chair" }, { params: { productId } });
      return picture?.id;
    }`,
  callParamsOnly: `
    export function f(productId: number) {
      return usePost("/stores/:storeId/products/:productId/pictures").trigger(
        { prompt: "a chair" },
        { params: { storeId: "s1", productId }, onSuccess: (picture) => picture.id },
      );
    }`,
  otherMethods: `
    export function f(productId: string) {
      usePut("/products/:productId").trigger({ name: "x" }, { params: { productId } });
      usePatch("/products/:productId").trigger({ name: "x" }, { params: { productId } });
      useDelete("/products/:productId").trigger({}, { params: { productId } });
      useUpload("/stores/:storeId/products/:productId/pictures").trigger(null, { params: { productId } });
    }`,
  unknownParam: `
    export function f() {
      return usePost("/stores/:storeId/products/:productId/pictures").trigger(
        { prompt: "a chair" },
        { params: { pictureId: "p1" } },
      );
    }`,
  uploadUnknownParam: `
    export function f(file: File) {
      return useUpload("/stores/:storeId/products/:productId/pictures").trigger(file, { params: { nope: "1" } });
    }`,
};

type Snippet = keyof typeof snippets;
let diagnostics: Record<Snippet, string[]>;

beforeAll(() => {
  const files = new Map(
    Object.entries(snippets).map(([name, body]) => [
      path.join(CLIENT, `__callparams_${name}__.ts`),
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
          program.getSourceFile(path.join(CLIENT, `__callparams_${name}__.ts`)),
        )
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
    ]),
  ) as Record<Snippet, string[]>;
}, 60_000);

describe("per-call params are typed from the route", () => {
  test("a call names the params the hook left out", () => {
    expect(diagnostics.callParams).toEqual([]);
    expect(diagnostics.callParamsOnly).toEqual([]);
  });

  test("usePut, usePatch, useDelete and useUpload take them too", () => {
    expect(diagnostics.otherMethods).toEqual([]);
  });

  test("a param the route doesn't have is rejected", () => {
    expect(diagnostics.unknownParam).toEqual([expect.stringMatching(/pictureId/)]);
    expect(diagnostics.uploadUnknownParam).toEqual([expect.stringMatching(/nope/)]);
  });
});
