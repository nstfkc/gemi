import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

const fetched: { url: string; options: Record<string, unknown> }[] = [];
let answer: () => Response = () => new Response("bytes");
vi.mock("../../http/safeFetch", () => ({
  safeFetch: async (url: string, options: Record<string, unknown>) => {
    fetched.push({ url, options });
    return answer();
  },
}));

import { s } from "../../ai/Schema";
import { App } from "../../app/App";
import { createRoot } from "../../client/createRoot";
import { app as resolve } from "../../foundation/app";
import { ApiRouter, type CreateRPC } from "../../http/ApiRouter";
import { Controller } from "../../http/Controller";
import { HttpRequest } from "../../http/HttpRequest";
import { McpRouter } from "../../http/McpRouter";
import { ViewRouter } from "../../http/ViewRouter";
import { Kernel } from "../../kernel";
import { ApiRouteDispatcher } from "../router/ApiRouteDispatcher";
import { DEFAULT_MCP_SCOPE, McpRegistry, McpToolError, type McpCaller } from "./McpRegistry";

/**
 * A file field a tool names in `_meta["openai/fileParams"]` (#1499): ChatGPT
 * is listed OpenAI's file object for it and sends that object; every other
 * client keeps gemi's `{ name, mimeType, data | url }`.
 */

const BOB = { id: 2, name: "bob" };
const handled: unknown[] = [];

class Items extends Controller {
  async update(req = new HttpRequest<{ name: string; image?: File; doc?: File }, { itemId: string }>()) {
    const input = await req.input();
    const seen: Record<string, unknown> = { name: input.get("name") };
    for (const key of ["image", "doc"] as const) {
      const file = input.get(key) as File | undefined | null;
      if (file instanceof File) seen[key] = { name: file.name, type: file.type, text: await file.text() };
    }
    handled.push(seen);
    return seen;
  }
}

class Api extends ApiRouter {
  routes = {
    "/items/:itemId": this.put(Items, "update"),
    "/mcp-stand-in": this.post(async () => await inside(new HttpRequest<any, any>())),
  };
}

let inside: (req: HttpRequest<any, any>) => Promise<unknown> = async () => ({});

class Mcp extends McpRouter<CreateRPC<Api>> {
  routes = {
    "update-item": this.fromApiRoute("PUT", "/items/:itemId", {
      description: "Update an item with the picture the user attached",
      input: s.object({ name: s.string() }),
      params: { itemId: "input" },
      files: { image: "input", doc: this.optionalFile("input") },
      _meta: { "openai/fileParams": ["image", "doc"] },
    }),
    "update-item-plain": this.fromApiRoute("PUT", "/items/:itemId", {
      description: "Update an item",
      input: s.object({ name: s.string() }),
      params: { itemId: "input" },
      files: { image: "input" },
    }),
  };
}

class AppKernel extends Kernel {
  config = {
    route: {
      api: { rootRouter: Api },
      view: { root: createRoot(() => createElement("div")), rootRouter: class extends ViewRouter {} },
      mcp: { router: Mcp },
    },
  };
}

const app = new App({ kernel: AppKernel });

async function remote<T>(
  fileParams: "openai" | undefined,
  fn: (caller: McpCaller, registry: McpRegistry) => Promise<T>,
): Promise<T> {
  let out: { ok: true; value: T } | { ok: false; error: unknown } = { ok: false, error: null };
  inside = async (req) => {
    req.ctx().setUser(BOB as any);
    const caller: McpCaller = {
      kind: "remote",
      req,
      principal: { user: BOB as any, via: "oauth", id: "grant_1", scopes: [DEFAULT_MCP_SCOPE] },
      ...(fileParams ? { fileParams } : {}),
    };
    try {
      out = { ok: true, value: await fn(caller, resolve(McpRegistry)) };
    } catch (error) {
      out = { ok: false, error };
    }
    return {};
  };
  await app.fetch(new Request("http://gemi.dev/api/mcp-stand-in", { method: "POST" }));
  if (out.ok === false) throw out.error;
  return out.value;
}

const call = (args: Record<string, unknown>, client: "openai" | "other" = "openai") =>
  remote(client === "openai" ? "openai" : undefined, (caller, r) => r.execute(caller, "update-item", { itemId: "i1", name: "Lamp", ...args }));

beforeEach(() => {
  handled.length = 0;
  fetched.length = 0;
  answer = () => new Response("bytes", { headers: { "Content-Type": "image/png" } });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the listing", () => {
  test("ChatGPT gets OpenAI's file object for the named fields, exactly download_url and file_id required", async () => {
    const [tool] = await remote("openai", async (caller, r) => r.list(caller, { names: ["update-item"] }));
    const json = tool.inputSchema.toJSONSchema() as any;
    expect(json.properties.image).toMatchObject({ type: "object", required: ["download_url", "file_id"] });
    expect(Object.keys(json.properties.image.properties)).toEqual(["download_url", "file_id", "mime_type", "file_name"]);
    // An optional file stays optional, and takes null.
    expect(json.properties.doc).toMatchObject({ type: ["object", "null"], required: ["download_url", "file_id"] });
    expect(json.required).toEqual(["name", "itemId", "image"]);
  });

  test("any other client, and a tool naming no field, keep gemi's file object", async () => {
    const [named] = await remote(undefined, async (caller, r) => r.list(caller, { names: ["update-item"] }));
    expect((named.inputSchema.toJSONSchema() as any).properties.image.required).toEqual(["name", "mimeType"]);
    const [plain] = await remote("openai", async (caller, r) => r.list(caller, { names: ["update-item-plain"] }));
    expect((plain.inputSchema.toJSONSchema() as any).properties.image.required).toEqual(["name", "mimeType"]);
  });
});

describe("a call", () => {
  test("fetches download_url and sends the file under its own name and type", async () => {
    const output = await call({
      image: { download_url: "https://files.oaiusercontent.test/x?sig=1", file_id: "file_1", mime_type: "image/webp", file_name: "input.webp" },
    });
    expect(fetched).toEqual([
      { url: "https://files.oaiusercontent.test/x?sig=1", options: expect.objectContaining({ maxSize: 10 * 1024 * 1024 }) },
    ]);
    expect(output).toEqual({ name: "Lamp", image: { name: "input.webp", type: "image/webp", text: "bytes" } });
  });

  test("fills a missing type from the response and a missing name from the URL, else the file id and the type's extension", async () => {
    await call({ image: { download_url: "https://files.test/dir/photo.png", file_id: "file_1" } });
    await call({ image: { download_url: "https://files.test/", file_id: "file_2" } });
    expect(handled).toEqual([
      { name: "Lamp", image: { name: "photo.png", type: "image/png", text: "bytes" } },
      { name: "Lamp", image: { name: "file_2.png", type: "image/png", text: "bytes" } },
    ]);
  });

  test("an optional field sent as null sends no file", async () => {
    await call({ image: { download_url: "https://files.test/a.png", file_id: "f" }, doc: null });
    expect(handled[0]).not.toHaveProperty("doc");
  });

  test("refuses what the model must correct: no file_id, not https, a fetch that failed", async () => {
    const missing = await call({ image: { download_url: "https://files.test/a.png" } }).catch((e) => e);
    expect(missing).toBeInstanceOf(McpToolError);
    expect(missing.message).toMatch(/a file needs "file_id"/);

    const http = await call({ image: { download_url: "http://files.test/a.png", file_id: "f" } }).catch((e) => e);
    expect(http.message).toMatch(/https download_url/);

    answer = () => new Response("no", { status: 403 });
    const denied = await call({ image: { download_url: "https://files.test/a.png", file_id: "f" } }).catch((e) => e);
    expect(denied.message).toMatch(/files.test answered 403/);
    expect(handled).toEqual([]);
  });

  test("gemi's own file object is accepted too, by url and by data (#1543)", async () => {
    const call = (args: Record<string, unknown>) =>
      remote("openai", async (caller) =>
        new McpRegistry(new Mcp(), resolve(ApiRouteDispatcher), { files: { fetchUrls: true } }).execute(
          caller,
          "update-item",
          { itemId: "i1", name: "Lamp", ...args },
        ),
      );
    await call({ image: { name: "chair.png", mimeType: "image/png", url: "https://shop.test/chair.png" } });
    await call({
      image: { download_url: "https://files.test/a.png", file_id: "f" },
      doc: { name: "a.txt", mimeType: "text/plain", data: btoa("inline") },
    });
    expect(fetched.map(({ url }) => url)).toEqual(["https://shop.test/chair.png", "https://files.test/a.png"]);
    expect(handled).toEqual([
      { name: "Lamp", image: { name: "chair.png", type: "image/png", text: "bytes" } },
      {
        name: "Lamp",
        image: { name: "a.png", type: "image/png", text: "bytes" },
        doc: { name: "a.txt", type: expect.stringMatching(/^text\/plain/), text: "inline" },
      },
    ]);
  });

  test("a value that fits neither is refused, naming the field", async () => {
    for (const image of [{}, "https://shop.test/chair.png", { url: "https://shop.test/chair.png" }, { mimeType: 1, url: 2, name: "a" }]) {
      const error = await call({ image }).catch((e) => e);
      expect(error).toBeInstanceOf(McpToolError);
      expect(error.message).toMatch(/image/);
    }
    expect(fetched).toEqual([]);
    expect(handled).toEqual([]);
  });

  test("another client sending OpenAI's object to gemi's schema is refused", async () => {
    const error = await call({ image: { download_url: "https://files.test/a.png", file_id: "f" } }, "other").catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(McpToolError);
    expect(fetched).toEqual([]);
  });
});
