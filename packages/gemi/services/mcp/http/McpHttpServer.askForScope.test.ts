import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

process.env.SECRET ??= "mcp-http-scope-test-secret";

import { AgentTool } from "../../../ai/Agent";
import { s } from "../../../ai/Schema";
import { App } from "../../../app/App";
import { createRoot } from "../../../client/createRoot";
import { ApiRouter, type CreateRPC } from "../../../http/ApiRouter";
import { AuthenticationMiddleware } from "../../../http/AuthenticationMiddlware";
import { HttpRequest } from "../../../http/HttpRequest";
import { McpRouter } from "../../../http/McpRouter";
import { ViewRouter } from "../../../http/ViewRouter";
import { Kernel } from "../../../kernel";
import { McpToolError } from "../McpRegistry";
import { McpApiKeyResolver, type McpCallerResolver } from "./callers";
import type { McpCallEvent } from "./McpHttpServer";

/**
 * `askForScope` (#1540) through `App.fetch`: a tool the grant has no scope for
 * is listed and asks the client for the scope, in the form each client reads,
 * and never runs without it.
 */

const ALICE = { id: 1, name: "alice" } as any;
const handled: string[] = [];
const events: McpCallEvent[] = [];

class Api extends ApiRouter {
  routes = {
    "/me": this.get(async () => ({ id: 1 })).middleware(["auth"]),
    "/videos": this.post(async (_: HttpRequest<{ size?: string }, {}>) => {
      handled.push("video");
      return { ok: true };
    }).middleware(["auth"]),
  };
}

// What `large` and `plain` do before they refuse for a scope of the app's own.
let before: (ctx: { emit: (value: number) => void }) => Promise<void> = async () => {};
let wanted = "large";

const sized = (name: string) =>
  AgentTool.create({
    name,
    description: name,
    inputSchema: s.object({}),
    async *execute() {
      const ticks: number[] = [];
      await before({ emit: (value) => ticks.push(value) });
      for (const tick of ticks) yield tick;
      if (ticks.length > 0) await new Promise((resolve) => setTimeout(resolve, 10));
      throw new McpToolError("Large files need another permission.", { scope: wanted, reason: "size" });
    },
  });

const remote = { context: () => ({}) as any, progress: (tick: any) => ({ progress: tick }) };

class Mcp extends McpRouter<CreateRPC<Api>> {
  scopes = {
    read: { description: "Read your shop", tags: ["read"] },
    write: { description: "Change your shop", tags: ["write"] },
    admin: { description: "Run your shop", tags: ["write", "hidden"] },
    large: { description: "Use large files", names: ["secret"] },
  };
  routes = {
    whoami: this.fromApiRoute("GET", "/me", { description: "Who", tags: ["read"] }),
    make_video: this.fromApiRoute("POST", "/videos", {
      description: "Makes a video",
      tags: ["write"],
      requiresApproval: true,
      askForScope: true,
      _meta: { mine: 1 },
    }),
    secret: this.fromApiRoute("POST", "/videos", { description: "Secret", tags: ["hidden"] }),
    unreachable: this.fromApiRoute("POST", "/videos", { description: "No scope", askForScope: true }),
    large: this.fromTool(sized("large"), { tags: ["read"], askForScope: true, remote }),
    plain: this.fromTool(sized("plain"), { tags: ["read"], remote }),
  };
}

const PRINCIPALS: Record<string, string[]> = { reader: ["read", "retired"], writer: ["read", "write"] };
const oauth: McpCallerResolver = {
  name: "oauth",
  async resolve(req) {
    const token = req.headers.get("authorization")?.replace("Bearer ", "") ?? "";
    const scopes = PRINCIPALS[token];
    if (!scopes) return null;
    return { kind: "caller", principal: { user: ALICE, via: "oauth", id: token, scopes, clientId: "c1" } } as any;
  },
  challenge: (_context, options) => `Bearer resource_metadata="https://shop.test/meta", scope="${(options?.scope ?? ["all"]).join(" ")}"`,
};
const keys = new McpApiKeyResolver({
  prefix: "tk_mcp_",
  verify: async () => ({ user: ALICE, id: "key_a", scopes: ["read"] }),
});

class TestKernel extends Kernel {
  config = {
    middleware: { aliases: { auth: AuthenticationMiddleware } },
    route: {
      api: { rootRouter: Api },
      view: { root: createRoot(() => createElement("div")), rootRouter: class extends ViewRouter {} },
      mcp: {
        router: Mcp,
        remote: {
          enabled: true,
          url: "https://shop.test/mcp",
          resolvers: [keys, oauth],
          onCall: (event: McpCallEvent) => {
            events.push(event);
          },
        },
      },
    },
  };
}
const app = new App({ kernel: TestKernel });

let nextId = 1;
function post(token: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return app.fetch(
    new Request("https://shop.test/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, ...body }),
    }),
  );
}

function modern(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  { client = "claude-ai", progress = false } = {},
) {
  return post(
    token,
    {
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
          "io.modelcontextprotocol/clientInfo": { name: client, version: "1" },
          ...(progress ? { progressToken: "p" } : {}),
        },
      },
    },
    {
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
    },
  );
}

const callOf = (token: string, name: string, options?: Parameters<typeof modern>[3]) =>
  modern(token, "tools/call", { name, arguments: {} }, options);
const listOf = async (token: string) => ((await (await modern(token, "tools/list")).json()) as any).result.tools as any[];
const messages = async (res: Response) =>
  (await res.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));

const WRITE =
  'Bearer resource_metadata="https://shop.test/meta", scope="read write", error="insufficient_scope", error_description="This tool needs the scope write"';
const LARGE = WRITE.replace('"read write"', '"read large"').replace("scope write", "scope large");

beforeEach(() => {
  handled.length = 0;
  events.length = 0;
  before = async () => {};
  wanted = "large";
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("tools/list", () => {
  test("shows a tool that asks for its scope, with its scopes, in its declared place", async () => {
    const tools = await listOf("reader");
    expect(tools.map(({ name }) => name)).toEqual(["whoami", "make_video", "large", "plain"]);
    const schemes = [
      { type: "oauth2", scopes: ["write"] },
      { type: "oauth2", scopes: ["admin"] },
    ];
    expect(tools[1]).toMatchObject({ securitySchemes: schemes, _meta: { mine: 1, securitySchemes: schemes } });
    expect("securitySchemes" in tools[0] || "_meta" in tools[0]).toBe(false);
  });

  test("is the same list once the grant has the scope", async () => {
    expect(await listOf("writer")).toEqual(await listOf("reader"));
  });

  test("an API key, which cannot be asked again, is shown none of it", async () => {
    const tools = await listOf("tk_mcp_a");
    expect(tools.map(({ name }) => name)).toEqual(["whoami", "large", "plain"]);
    expect(JSON.stringify(tools)).not.toContain("securitySchemes");
  });
});

describe("a call the grant has no scope for", () => {
  test("is answered 403 with the challenge, before the user is asked anything", async () => {
    const res = await callOf("reader", "make_video");
    expect(res.status).toBe(403);
    // `retired` is no scope of the router any more, so it is not asked for.
    expect(res.headers.get("WWW-Authenticate")).toBe(WRITE);
    const body = (await res.json()) as any;
    expect(body.id).toBe(nextId - 1);
    expect(body.error.message).toContain("Change your shop");
    expect(handled).toEqual([]);
    expect(events).toMatchObject([{ outcome: "denied", reason: "insufficient-scope", tool: "make_video" }]);
  });

  test("is an error result with the challenge for ChatGPT", async () => {
    for (const progress of [false, true]) {
      const res = await callOf("reader", "make_video", { client: "openai-mcp", progress });
      expect(res.status).toBe(200);
      const { result } = progress ? (await messages(res))[0] : ((await res.json()) as any);
      expect(result).toMatchObject({ isError: true, resultType: "complete", _meta: { "mcp/www_authenticate": [WRITE] } });
    }
    expect(handled).toEqual([]);
  });

  test("is answered 403 to a legacy client and on a call that asked for a stream", async () => {
    const opened = await post("reader", {
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: { elicitation: {} }, clientInfo: { name: "x", version: "1" } },
    });
    const session = { "Mcp-Session-Id": opened.headers.get("Mcp-Session-Id")! };
    const legacy = await post("reader", { method: "tools/call", params: { name: "make_video", arguments: {} } }, session);
    const streamed = await callOf("reader", "make_video", { progress: true });
    for (const res of [legacy, streamed]) {
      expect(res.status).toBe(403);
      expect(res.headers.get("WWW-Authenticate")).toBe(WRITE);
    }
  });

  test("asks for the user's approval as before once the grant has it", async () => {
    const { result } = (await (await callOf("writer", "make_video")).json()) as any;
    expect(result.resultType).toBe("input_required");
  });

  test("is an unknown tool for an API key, without askForScope, and where no scope reaches it", async () => {
    for (const [token, name] of [
      ["tk_mcp_a", "make_video"],
      ["reader", "secret"],
      ["reader", "unreachable"],
    ]) {
      const res = await callOf(token, name);
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).error.message).toBe(`Unknown tool: ${name}`);
    }
    expect(events.every(({ reason }) => reason === "unknown-tool")).toBe(true);
  });
});

describe("an McpToolError with a scope", () => {
  test("asks for it, in each client's form", async () => {
    const res = await callOf("reader", "large");
    expect(res.status).toBe(403);
    expect(res.headers.get("WWW-Authenticate")).toBe(LARGE);
    expect(events).toMatchObject([{ reason: "insufficient-scope", refusalReason: "size" }]);
    const { result } = (await (await callOf("reader", "large", { client: "openai-mcp" })).json()) as any;
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: "Large files need another permission." }],
      _meta: { "mcp/www_authenticate": [LARGE] },
    });
  });

  test("is an ordinary refusal without askForScope, for an API key and for a scope that would not help", async () => {
    const calls: [string, string, string][] = [
      ["reader", "plain", "large"],
      ["tk_mcp_a", "large", "large"],
      ["reader", "large", "read"],
      ["reader", "large", "no-such-scope"],
    ];
    for (const [token, name, scope] of calls) {
      wanted = scope;
      const res = await callOf(token, name);
      expect(res.status).toBe(200);
      const { result } = (await res.json()) as any;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("www_authenticate");
    }
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"no-such-scope"'));
  });

  test("is the result form once the stream has begun, by progress or by time", async () => {
    before = async ({ emit }) => emit(1);
    const progressed = await callOf("reader", "large", { progress: true });
    before = () => new Promise((resolve) => setTimeout(resolve, 1200));
    const slow = await callOf("reader", "large", { progress: true });
    for (const res of [progressed, slow]) {
      expect(res.status).toBe(200);
      expect((await messages(res)).at(-1).result._meta["mcp/www_authenticate"]).toEqual([LARGE]);
    }
  });
});
