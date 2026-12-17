import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

process.env.SECRET ??= "mcp-endpoint-resources-test-secret";

import { App } from "../app/App";
import { createRoot } from "../client/createRoot";
import { Kernel } from "../kernel";
import { ApiRouter } from "./ApiRouter";
import type { HttpRequest } from "./HttpRequest";
import { McpEndpoint, McpEndpointError } from "./McpEndpoint";
import { ViewRouter } from "./ViewRouter";

/**
 * A tool's `_meta` and an `McpEndpoint`'s static resources (#1432): what an
 * MCP Apps UI needs. The tool points at a `ui://` resource in its `_meta`, and
 * the host reads the HTML with `resources/read`.
 */

type Shop = { slug: string; cards: boolean };

const SHOPS: Record<string, Shop> = {
  acme: { slug: "acme", cards: true },
  bare: { slug: "bare", cards: false },
  // Offered the HostMcp resources whose _meta fails.
  faulty: { slug: "faulty", cards: true },
};

const faultyOnly = (shop: Shop) => shop.slug === "faulty";

const failed: { path: string; error: unknown }[] = [];
const reads: { uri: string; shop: string; host: string }[] = [];

const UI_META = {
  ui: { csp: { resourceDomains: ["https://cdn.acme.test"] }, prefersBorder: true },
};

class ShopMcp extends McpEndpoint<Shop> {
  caller = "anonymous" as const;

  context(req: HttpRequest<any, any>) {
    return SHOPS[req.domain?.params.shop ?? ""] ?? null;
  }

  tools = {
    search: this.tool({
      description: "Searches the catalog.",
      inputSchema: { type: "object" },
      _meta: { ui: { resourceUri: "ui://shop/product-card.html" }, "openai/outputTemplate": "ui://shop/product-card.html" },
      run: () => ({ products: [] }),
    }),
    plain: this.tool({
      description: "No meta.",
      inputSchema: { type: "object" },
      run: () => "ok",
    }),
  };

  resources = {
    "ui://shop/product-card.html": {
      name: "product-card",
      title: "Product card",
      description: "A product with its photos.",
      mimeType: "text/html;profile=mcp-app",
      _meta: UI_META,
      ttlMs: 3_600_000,
      cacheScope: "public" as const,
      offered: (shop: Shop) => shop.cards,
      read: (shop: Shop, req: HttpRequest<any, any>) => {
        reads.push({ uri: "ui://shop/product-card.html", shop: shop.slug, host: new URL(req.rawRequest.url).host });
        return `<!doctype html><title>${shop.slug}</title>`;
      },
    },
    "text://shop/about": {
      name: "about",
      mimeType: "text/plain",
      read: async (shop: Shop) => `About ${shop.slug}`,
    },
    "text://shop/broken": {
      name: "broken",
      mimeType: "text/plain",
      read: () => {
        throw new Error("database password is hunter2");
      },
    },
    "text://shop/gone": {
      name: "gone",
      mimeType: "text/plain",
      read: () => {
        throw new McpEndpointError(-32002, "Resource not found", { data: { uri: "text://shop/gone" } });
      },
    },
  };
}

const metaCalls: { uri: string; shop: string; host: string }[] = [];

/** `_meta` as a function of the context and the request (#1455). */
class HostMcp extends McpEndpoint<Shop> {
  caller = "anonymous" as const;

  context(req: HttpRequest<any, any>) {
    return SHOPS[req.domain?.params.shop ?? ""] ?? null;
  }

  tools = {};

  resources = {
    "ui://shop/card.html": {
      name: "card",
      mimeType: "text/html;profile=mcp-app",
      _meta: async (shop: Shop, req: HttpRequest<any, any>) => {
        const host = new URL(req.rawRequest.url).host;
        metaCalls.push({ uri: "ui://shop/card.html", shop: shop.slug, host });
        return { ui: { domain: `${shop.slug}.sandbox.test`, csp: { resourceDomains: [`https://${host}`] } } };
      },
      offered: (shop: Shop) => shop.cards,
      read: (shop: Shop) => `<!doctype html><title>${shop.slug}</title>`,
    },
    "text://shop/none": {
      name: "none",
      mimeType: "text/plain",
      _meta: () => undefined,
      read: () => "none",
    },
    "text://shop/meta-broken": {
      name: "meta-broken",
      mimeType: "text/plain",
      offered: faultyOnly,
      _meta: (): Record<string, unknown> => {
        throw new Error("database password is hunter2");
      },
      read: () => "never seen",
    },
    "text://shop/meta-refused": {
      name: "meta-refused",
      mimeType: "text/plain",
      offered: faultyOnly,
      _meta: (): Record<string, unknown> => {
        throw new McpEndpointError(-32002, "Resource not found", { data: { uri: "text://shop/meta-refused" } });
      },
      read: () => "never seen",
    },
    "text://shop/meta-string": {
      name: "meta-string",
      mimeType: "text/plain",
      offered: faultyOnly,
      _meta: () => "nope" as never,
      read: () => "never seen",
    },
  };
}

class NoResources extends McpEndpoint {
  caller = "anonymous" as const;
  tools = {};
}

class ShopApi extends ApiRouter {
  routes = {
    "/mcp": this.mcp(ShopMcp),
    "/bare-mcp": this.mcp(NoResources),
    "/host-mcp": this.mcp(HostMcp),
  };
}

class TestKernel extends Kernel {
  config = {
    route: {
      api: { rootRouter: class extends ApiRouter {} },
      view: {
        root: createRoot(() => createElement("div")),
        rootRouter: class extends ViewRouter {},
      },
      domains: {
        root: "shop.test",
        groups: [
          {
            subdomain: ":shop",
            exists: async () => true,
            api: {
              rootRouter: ShopApi,
              onRequestFail: (req: HttpRequest, error: unknown) => {
                failed.push({ path: new URL(req.rawRequest.url).pathname, error });
              },
            },
          },
        ],
      },
    },
  };
}

const app = new App({ kernel: TestKernel as never });

let nextId = 1;

async function rpc(host: string, method: string, params?: Record<string, unknown>, path = "/api/mcp") {
  const response = (await app.fetch(
    new Request(`https://${host}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) }),
    }),
  )) as Response;
  return { status: response.status, body: (await response.json()) as any };
}

const read = (uri: unknown, host = "acme.shop.test") => rpc(host, "resources/read", { uri });

beforeEach(() => {
  failed.length = 0;
  reads.length = 0;
  metaCalls.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a tool's _meta", () => {
  test("is listed as written in tools/list", async () => {
    const { body } = await rpc("acme.shop.test", "tools/list");
    const [search, plain] = body.result.tools;
    expect(search._meta).toEqual({
      ui: { resourceUri: "ui://shop/product-card.html" },
      "openai/outputTemplate": "ui://shop/product-card.html",
    });
    expect(plain).not.toHaveProperty("_meta");
  });
});

describe("capabilities", () => {
  test("initialize declares resources when the endpoint has some", async () => {
    const { body } = await rpc("acme.shop.test", "initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    expect(body.result.capabilities).toEqual({ tools: { listChanged: false }, resources: {} });
  });

  test("and not when it has none", async () => {
    const { body } = await rpc(
      "acme.shop.test",
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {} },
      "/api/bare-mcp",
    );
    expect(body.result.capabilities).toEqual({ tools: { listChanged: false } });
    // Nor does it answer the resource methods.
    expect((await rpc("acme.shop.test", "resources/list", undefined, "/api/bare-mcp")).body.error.code).toBe(-32601);
  });
});

describe("resources/list", () => {
  test("lists the resources the host is offered, _meta included", async () => {
    const { status, body } = await rpc("acme.shop.test", "resources/list");
    expect(status).toBe(200);
    expect(body.result.resources).toEqual([
      {
        uri: "ui://shop/product-card.html",
        name: "product-card",
        title: "Product card",
        description: "A product with its photos.",
        mimeType: "text/html;profile=mcp-app",
        _meta: UI_META,
      },
      { uri: "text://shop/about", name: "about", mimeType: "text/plain" },
      { uri: "text://shop/broken", name: "broken", mimeType: "text/plain" },
      { uri: "text://shop/gone", name: "gone", mimeType: "text/plain" },
    ]);
    // Reading is not listing.
    expect(reads).toEqual([]);
  });

  test("leaves out a resource whose offered says no", async () => {
    const { body } = await rpc("bare.shop.test", "resources/list");
    expect(body.result.resources.map((r: any) => r.uri)).toEqual([
      "text://shop/about",
      "text://shop/broken",
      "text://shop/gone",
    ]);
  });
});

describe("resources/read", () => {
  test("answers a ui:// resource's HTML, with its MIME type and _meta", async () => {
    const { status, body } = await read("ui://shop/product-card.html");
    expect(status).toBe(200);
    expect(body.result).toEqual({
      contents: [
        {
          uri: "ui://shop/product-card.html",
          mimeType: "text/html;profile=mcp-app",
          text: "<!doctype html><title>acme</title>",
          _meta: UI_META,
        },
      ],
    });
    // `read` is handed the context and the request.
    expect(reads).toEqual([{ uri: "ui://shop/product-card.html", shop: "acme", host: "acme.shop.test" }]);
  });

  test("awaits an async read, and leaves _meta out when there is none", async () => {
    const { body } = await read("text://shop/about");
    expect(body.result.contents).toEqual([{ uri: "text://shop/about", mimeType: "text/plain", text: "About acme" }]);
  });

  test("an unknown URI answers -32002", async () => {
    for (const uri of ["ui://shop/nope.html", "toString", "__proto__", 42, undefined]) {
      const { status, body } = await read(uri);
      expect(status).toBe(200);
      expect(body.error.code).toBe(-32002);
      expect(body.error.message).toBe("Resource not found");
    }
    expect(failed).toEqual([]);
  });

  test("a resource not offered is answered as unknown, and never read", async () => {
    const { body } = await read("ui://shop/product-card.html", "bare.shop.test");
    expect(body.error).toEqual({
      code: -32002,
      message: "Resource not found",
      data: { uri: "ui://shop/product-card.html" },
    });
    expect(reads).toEqual([]);
  });

  test("a throw in read is reported to onRequestFail and answered as an internal error", async () => {
    const { status, body } = await read("text://shop/broken");
    expect(status).toBe(500);
    expect(body.error).toEqual({ code: -32603, message: "Internal error." });
    expect(JSON.stringify(body)).not.toContain("hunter2");
    expect(failed).toHaveLength(1);
    expect(failed[0].path).toBe("/api/mcp");
    expect((failed[0].error as Error).message).toBe("database password is hunter2");
    expect(console.error).toHaveBeenCalled();
  });

  test("an McpEndpointError from read is its answer, not a failure", async () => {
    const { body } = await read("text://shop/gone");
    expect(body.error).toEqual({ code: -32002, message: "Resource not found", data: { uri: "text://shop/gone" } });
    expect(failed).toEqual([]);
  });

  test("a modern request gets a complete result", async () => {
    const response = (await app.fetch(
      new Request("https://acme.shop.test/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "resources/read",
          "mcp-name": "text://shop/about",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: { uri: "text://shop/about", _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
        }),
      }),
    )) as Response;
    const body = (await response.json()) as any;
    expect(body.result.resultType).toBe("complete");
    expect(body.result.contents[0].text).toBe("About acme");
    // ReadResourceResult requires ttlMs and cacheScope (#1498): the defaults
    // for a resource that says neither.
    expect(body.result.ttlMs).toBe(60_000);
    expect(body.result.cacheScope).toBe("private");
    for (const key of ["cacheScope", "contents", "resultType", "ttlMs"]) expect(body.result).toHaveProperty(key);
  });

  test("a modern request carries the resource's own ttlMs and cacheScope, a legacy one neither", async () => {
    const modern = (await (
      (await app.fetch(
        new Request("https://acme.shop.test/api/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": "resources/read",
            "mcp-name": "ui://shop/product-card.html",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/read",
            params: {
              uri: "ui://shop/product-card.html",
              _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
            },
          }),
        }),
      )) as Response
    ).json()) as any;
    expect(modern.result).toMatchObject({ resultType: "complete", ttlMs: 3_600_000, cacheScope: "public" });

    const legacy = await read("ui://shop/product-card.html");
    expect(legacy.body.result).not.toHaveProperty("ttlMs");
    expect(legacy.body.result).not.toHaveProperty("cacheScope");
    // Nor does the listing carry them, in either era.
    const listed = await rpc("acme.shop.test", "resources/list");
    expect(listed.body.result.resources[0]).not.toHaveProperty("ttlMs");
  });
});

describe("resources/templates/list", () => {
  test("answers an empty list when the endpoint has resources", async () => {
    const { status, body } = await rpc("acme.shop.test", "resources/templates/list");
    expect(status).toBe(200);
    expect(body.result).toEqual({ resourceTemplates: [] });
  });

  test("and Method not found when it has none", async () => {
    const { body } = await rpc("acme.shop.test", "resources/templates/list", undefined, "/api/bare-mcp");
    expect(body.error.code).toBe(-32601);
  });

  test("a modern request gets a complete result", async () => {
    const response = (await app.fetch(
      new Request("https://acme.shop.test/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "resources/templates/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/templates/list",
          params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
        }),
      }),
    )) as Response;
    const body = (await response.json()) as any;
    expect(body.result.resultType).toBe("complete");
    expect(body.result.resourceTemplates).toEqual([]);
  });
});

describe("_meta as a function of the request", () => {
  const hostRpc = (host: string, method: string, params?: Record<string, unknown>) =>
    rpc(host, method, params, "/api/host-mcp");
  const cardMeta = (slug: string, host: string) => ({
    ui: { domain: `${slug}.sandbox.test`, csp: { resourceDomains: [`https://${host}`] } },
  });

  test("resources/list answers each host its own _meta", async () => {
    const { body } = await hostRpc("acme.shop.test", "resources/list", undefined);
    const card = body.result.resources.find((r: any) => r.uri === "ui://shop/card.html");
    expect(card._meta).toEqual(cardMeta("acme", "acme.shop.test"));
    // undefined leaves _meta out.
    const none = body.result.resources.find((r: any) => r.uri === "text://shop/none");
    expect(none).not.toHaveProperty("_meta");
  });

  test("resources/read answers the request's _meta on the content item, evaluated once", async () => {
    const { status, body } = await hostRpc("acme.shop.test", "resources/read", { uri: "ui://shop/card.html" });
    expect(status).toBe(200);
    expect(body.result.contents).toEqual([
      {
        uri: "ui://shop/card.html",
        mimeType: "text/html;profile=mcp-app",
        text: "<!doctype html><title>acme</title>",
        _meta: cardMeta("acme", "acme.shop.test"),
      },
    ]);
    expect(metaCalls).toEqual([{ uri: "ui://shop/card.html", shop: "acme", host: "acme.shop.test" }]);
  });

  test("a resource not offered never runs its _meta", async () => {
    const list = await hostRpc("bare.shop.test", "resources/list", undefined);
    expect(list.body.result.resources.map((r: any) => r.uri)).not.toContain("ui://shop/card.html");
    const read = await hostRpc("bare.shop.test", "resources/read", { uri: "ui://shop/card.html" });
    expect(read.body.error.code).toBe(-32002);
    expect(metaCalls).toEqual([]);
  });

  test("a throw in _meta is reported and answered as an internal error", async () => {
    const { status, body } = await hostRpc("faulty.shop.test", "resources/read", { uri: "text://shop/meta-broken" });
    expect(status).toBe(500);
    expect(body.error).toEqual({ code: -32603, message: "Internal error." });
    expect(JSON.stringify(body)).not.toContain("hunter2");
    expect(failed).toHaveLength(1);
    expect((failed[0].error as Error).message).toBe("database password is hunter2");

    // The list needs every offered resource's _meta, so it fails the same way.
    const list = await hostRpc("faulty.shop.test", "resources/list", undefined);
    expect(list.status).toBe(500);
    expect(failed).toHaveLength(2);
  });

  test("an McpEndpointError from _meta is its answer, not a failure", async () => {
    const { body } = await hostRpc("faulty.shop.test", "resources/read", { uri: "text://shop/meta-refused" });
    expect(body.error).toEqual({
      code: -32002,
      message: "Resource not found",
      data: { uri: "text://shop/meta-refused" },
    });
    expect(failed).toEqual([]);
  });

  test("a _meta that answers no object is an internal error", async () => {
    const { status } = await hostRpc("faulty.shop.test", "resources/read", { uri: "text://shop/meta-string" });
    expect(status).toBe(500);
    expect((failed[0].error as Error).message).toMatch(/must answer an object or undefined, and answered string/);
  });
});

describe("mounting", () => {
  test("refuses a resource without a read, a name or a MIME type", () => {
    const mount = (resources: unknown) => {
      class Bad extends McpEndpoint {
        caller = "anonymous" as const;
        tools = {};
        resources = resources as never;
      }
      return () => new (class extends ApiRouter {})().mcp(Bad);
    };
    expect(mount({ "ui://a": { name: "a", mimeType: "text/html" } })).toThrow(/resource "ui:\/\/a"/);
    expect(mount({ "ui://a": { mimeType: "text/html", read: () => "" } })).toThrow(/name/);
    expect(mount({ "ui://a": { name: "a", read: () => "" } })).toThrow(/mimeType/);
    expect(mount({ "ui://a": { name: "a", mimeType: "text/html", read: () => "", offered: true } })).toThrow(
      /offered must be a function/,
    );
    expect(mount({ "not a uri": { name: "a", mimeType: "text/html", read: () => "" } })).toThrow(/URI/);
    expect(mount([])).toThrow(/resources must be an object/);
    expect(mount({ "ui://a": { name: "a", mimeType: "text/html", read: () => "", _meta: "ui" } })).toThrow(
      /_meta must be an object or a function/,
    );
    expect(mount({ "ui://a": { name: "a", mimeType: "text/html", read: () => "", _meta: () => ({}) } })).not.toThrow();
    expect(mount({ "ui://a": { name: "a", mimeType: "text/html", read: () => "", ttlMs: -1 } })).toThrow(/ttlMs/);
    expect(mount({ "ui://a": { name: "a", mimeType: "text/html", read: () => "", ttlMs: 1.5 } })).toThrow(/ttlMs/);
    expect(mount({ "ui://a": { name: "a", mimeType: "text/html", read: () => "", cacheScope: "shared" } })).toThrow(
      /cacheScope/,
    );
    expect(
      mount({ "ui://a": { name: "a", mimeType: "text/html", read: () => "", ttlMs: 0, cacheScope: "public" } }),
    ).not.toThrow();
  });
});
