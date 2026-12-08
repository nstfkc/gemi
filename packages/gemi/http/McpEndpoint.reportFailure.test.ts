import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

process.env.SECRET ??= "mcp-endpoint-report-failure-test-secret";

import { App } from "../app/App";
import { createRoot } from "../client/createRoot";
import { Kernel } from "../kernel";
import { ApiRouter } from "./ApiRouter";
import type { HttpRequest } from "./HttpRequest";
import { McpEndpoint, McpEndpointError } from "./McpEndpoint";
import { ViewRouter } from "./ViewRouter";

/**
 * An unexpected error inside an `McpEndpoint` reaches the api router's
 * `onRequestFail` (#1428), as a controller's does, while the client gets the
 * same answer as before: an `isError` result for a tool's `run`, a 500
 * `Internal error.` for anything else thrown while the message is dispatched.
 */

const failed: { group: string; path: string; error: unknown }[] = [];

const failInto = (group: string) => (req: HttpRequest, error: unknown) => {
  failed.push({ group, path: new URL(req.rawRequest.url).pathname, error });
};

class ShopMcp extends McpEndpoint<{ shop: string }> {
  caller = "anonymous" as const;

  context(req: HttpRequest<any, any>) {
    if (req.domain?.params.shop === "broken") throw new Error("context failed");
    return { shop: req.domain?.params.shop ?? "" };
  }

  tools = {
    crash: this.tool({
      description: "Fails.",
      inputSchema: { type: "object" },
      run: () => {
        throw new Error("database password is hunter2");
      },
    }),
    picky: this.tool({
      description: "Its offer fails.",
      inputSchema: { type: "object" },
      offered: () => {
        throw new Error("offered failed");
      },
      run: () => ({ ran: true }),
    }),
    conflict: this.tool({
      description: "Answers a JSON-RPC error of its own.",
      inputSchema: { type: "object" },
      run: () => {
        throw new McpEndpointError(-32000, "Conflict", { status: 409 });
      },
    }),
    fine: this.tool({
      description: "Works.",
      inputSchema: { type: "object" },
      run: () => ({ ok: true }),
    }),
  };
}

class ShopApi extends ApiRouter {
  routes = {
    "/mcp": this.mcp(ShopMcp),
  };
}

let failHookThrows = false;

class TestKernel extends Kernel {
  config = {
    route: {
      api: { rootRouter: class extends ApiRouter {}, onRequestFail: failInto("root") },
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
                if (failHookThrows) throw new Error("the reporter is down");
                failInto("shop")(req, error);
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

async function rpc(host: string, method: string, params?: Record<string, unknown>) {
  const response = (await app.fetch(
    new Request(`https://${host}/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) }),
    }),
  )) as Response;
  return { status: response.status, body: (await response.json()) as any };
}

const call = (name: string, host = "acme.shop.test") => rpc(host, "tools/call", { name, arguments: {} });

beforeEach(() => {
  failed.length = 0;
  failHookThrows = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("an unexpected error in an McpEndpoint", () => {
  test("from a tool's run reaches the group api's onRequestFail, with the request", async () => {
    const { status, body } = await call("crash");

    // The answer is unchanged.
    expect(status).toBe(200);
    expect(body.result).toEqual({ content: [{ type: "text", text: '"crash" failed on the server.' }], isError: true });
    expect(JSON.stringify(body)).not.toContain("hunter2");

    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ group: "shop", path: "/api/mcp" });
    expect((failed[0].error as Error).message).toBe("database password is hunter2");
  });

  test("from anywhere else in the dispatch (a tool's offered) reaches it too", async () => {
    const { status, body } = await call("picky");

    expect(status).toBe(500);
    expect(body.error).toEqual({ code: -32603, message: "Internal error." });

    expect(failed.map(({ group, error }) => [group, (error as Error).message])).toEqual([
      ["shop", "offered failed"],
    ]);
  });

  test("is still logged", async () => {
    await call("crash");
    expect(console.error).toHaveBeenCalled();
  });

  test("answers the same when onRequestFail itself throws", async () => {
    failHookThrows = true;
    const { status, body } = await call("crash");
    expect(status).toBe(200);
    expect(body.result.isError).toBe(true);
  });
});

describe("what is not reported", () => {
  test("an McpEndpointError is the tool's answer, not a failure", async () => {
    const { status } = await call("conflict");
    expect(status).toBe(409);
    expect(failed).toEqual([]);
  });

  test("an unknown tool or method is the client's mistake", async () => {
    expect((await call("nope")).body.error.code).toBe(-32602);
    expect((await rpc("acme.shop.test", "resources/list")).body.error.code).toBe(-32601);
    expect(failed).toEqual([]);
  });

  test("a tool that works", async () => {
    expect((await call("fine")).body.result.structuredContent).toEqual({ ok: true });
    expect(failed).toEqual([]);
  });
});

describe("a throw in context(req)", () => {
  test("is unchanged: it leaves the route like a controller's, reported once", async () => {
    await expect(
      app.fetch(
        new Request("https://broken.shop.test/api/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
      ),
    ).rejects.toThrow("context failed");
    expect(failed.map(({ group, error }) => [group, (error as Error).message])).toEqual([
      ["shop", "context failed"],
    ]);
  });
});
