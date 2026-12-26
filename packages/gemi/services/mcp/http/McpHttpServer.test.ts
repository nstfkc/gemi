import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

process.env.SECRET ??= "mcp-http-test-secret";

import { AgentTool } from "../../../ai/Agent";
import { s } from "../../../ai/Schema";
import { App } from "../../../app/App";
import { createRoot } from "../../../client/createRoot";
import { ApiRouter, type CreateRPC } from "../../../http/ApiRouter";
import { AuthenticationMiddleware } from "../../../http/AuthenticationMiddlware";
import { InsufficientPermissionsError } from "../../../http/errors";
import { HttpRequest } from "../../../http/HttpRequest";
import { McpRouter } from "../../../http/McpRouter";
import { ViewRouter } from "../../../http/ViewRouter";
import { Kernel } from "../../../kernel";
import { MemoryNonceStore } from "../../../ai/store/Nonces";
import { ToolError, ToolRefusal } from "../../../ai/redact";
import { McpToolError } from "../McpRegistry";
import { McpApiKeyResolver } from "./callers";
import type { McpCallEvent, McpListEvent, McpRemoteHttpConfig } from "./McpHttpServer";
import { sign } from "./signedState";

/**
 * The MCP endpoint end to end, through `App.fetch`: a client with an API key
 * talks Streamable HTTP to `/mcp`, in both protocol eras, and its tool calls
 * reach the app's routes as the key's user.
 */

const ALICE = { id: 1, name: "alice", orgId: "org_alice" };
const BOB = { id: 2, name: "bob", orgId: "org_bob" };

const KEYS: Record<string, { user: any; id: string; scopes: string[] }> = {
  "tk_mcp_alice": { user: ALICE, id: "key_a", scopes: ["site:read", "site:write"] },
  "tk_mcp_reader": { user: BOB, id: "key_b", scopes: ["site:read"] },
  "tk_mcp_drawer": { user: ALICE, id: "key_d", scopes: ["site:draw"] },
  "tk_mcp_looker": { user: ALICE, id: "key_l", scopes: ["site:look"] },
  "tk_mcp_admin": { user: ALICE, id: "key_admin", scopes: ["admin", "site:write"] },
  "tk_mcp_filer": { user: ALICE, id: "key_f", scopes: ["site:files"] },
};

const handled: { route: string; user: number | null; detail?: unknown }[] = [];
const userOf = (req: HttpRequest<any, any>) => req.ctx().user?.id ?? null;
let slow: (req: HttpRequest<any, any>) => Promise<unknown> = async () => ({});

class Api extends ApiRouter {
  routes = {
    "/me": this.get(async () => {
      const req = new HttpRequest<any, any>();
      handled.push({ route: "me", user: userOf(req) });
      return {
        id: userOf(req),
        grant: req.mcpGrant(),
        authorization: req.rawRequest.headers.get("authorization"),
      };
    }).middleware(["auth"]),
    "/:orgId/pages": this.get(async (_: HttpRequest<{}, { orgId: string }>) => {
      const req = new HttpRequest<{}, { orgId: string }>();
      handled.push({ route: "pages", user: userOf(req), detail: req.params });
      return [{ path: "/about", orgId: req.params.orgId, html: "<main/>" }];
    }).middleware(["auth"]),
    "/pages/:id": this.delete(async () => {
      const req = new HttpRequest<any, any>();
      handled.push({ route: "delete-page", user: userOf(req), detail: req.params });
      return { deleted: req.params.id };
    }).middleware(["auth"]),
    "/slow": this.post(async () => slow(new HttpRequest<any, any>())).middleware(["auth"]),
    "/refuse": this.post(async () => {
      throw new McpToolError("never");
    }),
    "/hello": this.get(async () => ({ hello: "from the app" })),
    "/logo": this.post(async (_: HttpRequest<{ logo: File }, {}>) => ({ ok: true })).middleware(["auth"]),
    "/admin": this.get(async () => {
      throw new InsufficientPermissionsError();
    }).middleware(["auth"]),
    "/boom": this.get(async () => {
      throw new Error("kaput");
    }).middleware(["auth"]),
  };
}

/** A native tool (#759): yields progress, and answers as the caller. */
const build = AgentTool.create({
  name: "build",
  description: "Build a page",
  inputSchema: s.object({ title: s.string() }),
  outputSchema: s.object({ built: s.string(), by: s.number() }),
  async *execute(input, ctx) {
    yield "Drafting";
    yield { progress: 2, total: 2, message: "Done" };
    return { built: input.title, by: (ctx.context as any).userId };
  },
});

/** The workspace `list-pages` acts for: its plain binder (#1486). */
const ownOrg = (req: HttpRequest<any, any>): string => req.ctx().user.orgId;
let tenantOf: (req: HttpRequest<any, any>) => string = ownOrg;

/** Asks unless `allow` says otherwise (#944). */
let allow = true;
const drawn: number[] = [];
const draw = AgentTool.create({
  name: "draw",
  description: "Draw pictures",
  inputSchema: s.object({ count: s.number() }),
  requiresApproval: (_input, ctx) => (ctx.context as any).userId !== ALICE.id || allow,
  async execute(input) {
    drawn.push(input.count);
    return `drew ${input.count}`;
  },
});

/** A PNG's first bytes: enough to tell base64 of the blob from anything else. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const look = AgentTool.create({
  name: "look",
  description: "Screenshots the page",
  inputSchema: s.object({ say: s.boolean() }),
  async execute(input, ctx) {
    await Promise.all([
      ctx.attachments.put(new Blob([PNG], { type: "image/png" }), { showModel: true }),
      ctx.attachments.put(new Blob([PNG]), { showModel: true, mimeType: "image/webp" }),
    ]);
    return input.say ? "Two screenshots of /about." : undefined;
  },
});

class Mcp extends McpRouter<CreateRPC<Api>> {
  scopes = {
    "site:draw": { description: "Draw", names: ["draw"] },
    "site:look": { description: "Look", names: ["look"] },
    "site:read": { description: "Read your site", tags: ["read"] },
    "site:write": { description: "Edit your site", tags: ["write"] },
    admin: { description: "Admin", tags: ["admin"] },
    "site:files": { description: "Files", names: ["set-logo"] },
  };
  routes = {
    whoami: this.fromApiRoute("GET", "/me", { description: "Who the user is", tags: ["read"] }),
    "list-pages": this.fromApiRoute("GET", "/:orgId/pages", {
      description: "List the pages",
      title: "List pages",
      params: { orgId: (req) => tenantOf(req) },
      result: (pages) => ({ pages: pages.map(({ path }) => ({ path })) }),
      output: s.object({ pages: s.array(s.object({ path: s.string() })) }),
      tags: ["read"],
    }),
    "delete-page": this.fromApiRoute("DELETE", "/pages/:id", {
      description: "Delete a page",
      params: { id: "input" },
      requiresApproval: true,
      tags: ["write"],
      _meta: { "openai/toolInvocation/invoking": "Deleting the page", nested: { kept: [1, 2] } },
    }),
    slow: this.fromApiRoute("POST", "/slow", { description: "Takes a while", tags: ["write"] }),
    admin: this.fromApiRoute("GET", "/admin", { description: "Admins only", tags: ["admin"] }),
    boom: this.fromApiRoute("GET", "/boom", { description: "Fails", tags: ["admin"] }),
    build: this.fromTool(build, {
      tags: ["write"],
      _meta: { ui: { resourceUri: "ui://site/build.html" } },
      remote: { context: ({ caller }) => ({ userId: caller.req.ctx().user.id }) as any },
    }),
    "build-locally": this.fromTool(build, { tags: ["write"] }),
    draw: this.fromTool(draw, {
      remote: { context: ({ caller }) => ({ userId: caller.req.ctx().user.id }) as any },
    }),
    look: this.fromTool(look, { remote: { context: () => ({}) as any } }),
    // ChatGPT sends the file the user attached as its own object (#1499).
    "set-logo": this.fromApiRoute("POST", "/logo", {
      description: "Set the logo",
      files: { logo: "input" },
      _meta: { "openai/fileParams": ["logo"] },
    }),
  };
}

const resolver = new McpApiKeyResolver({
  prefix: "tk_mcp_",
  verify: async (key) => KEYS[key] ?? null,
});

function kernelWith(remote: Record<string, unknown> | undefined) {
  return class extends Kernel {
    config = {
      middleware: { aliases: { auth: AuthenticationMiddleware } },
      route: {
        api: { rootRouter: Api },
        view: {
          root: createRoot(() => createElement("div")),
          rootRouter: class extends ViewRouter {},
        },
        mcp: { router: Mcp, ...(remote ? { remote } : {}) },
      },
    };
  };
}

const memoryNonces = new MemoryNonceStore();
let noncesDown = false;
const nonces = {
  consume: (nonce: string, expiresAt: number) =>
    noncesDown ? Promise.reject(new Error("store down")) : memoryNonces.consume(nonce, expiresAt),
};

/** What `onCall` was told (#audit). */
const audited: McpCallEvent[] = [];
let onCall: (event: McpCallEvent) => void | Promise<void> = (event) => {
  audited.push(event);
};

const REMOTE = {
  enabled: true,
  nonces,
  onCall: (event: McpCallEvent) => onCall(event),
  url: "https://shop.test/mcp",
  resolvers: [resolver],
  allowedOrigins: ["https://inspector.test"],
  server: { name: "shop", version: "1.2.3" },
  approvalTimeoutMs: 2000,
};

const app = new App({ kernel: kernelWith(REMOTE) });

const MODERN = "2026-07-28";

let nextId = 1;

/** A modern request, with the headers the transport requires. */
function modern(
  method: string,
  params: Record<string, unknown> = {},
  options: { key?: string | null; headers?: Record<string, string>; capabilities?: unknown } = {},
) {
  const body = {
    jsonrpc: "2.0",
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientCapabilities": options.capabilities ?? {},
        ...(params._meta as object),
      },
    },
  };
  return post(body, {
    "MCP-Protocol-Version": MODERN,
    "Mcp-Method": method,
    ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
    ...options.headers,
  }, options.key);
}

function post(body: unknown, headers: Record<string, string> = {}, key: string | null = "tk_mcp_alice") {
  return app.fetch(
    new Request("https://shop.test/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

/** The messages of an SSE body. */
async function events(res: Response): Promise<any[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .filter((chunk) => chunk.includes("data: "))
    .map((chunk) => JSON.parse(chunk.slice(chunk.indexOf("data: ") + 6)));
}

beforeEach(() => {
  handled.length = 0;
  drawn.length = 0;
  allow = true;
  tenantOf = ownOrg;
  slow = async () => ({});
  noncesDown = false;
  audited.length = 0;
  onCall = (event) => {
    audited.push(event);
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("mounting", () => {
  test("off by default: no endpoint, the app's routes answer", async () => {
    for (const remote of [undefined, { ...REMOTE, enabled: false }]) {
      const off = new App({ kernel: kernelWith(remote) });
      const res: any = await off.fetch(
        new Request("https://shop.test/mcp", {
          method: "POST",
          body: "{}",
          headers: { "Content-Type": "application/json" },
        }),
      );
      // A view route's render function, not the endpoint's 401.
      expect(res instanceof Response ? res.headers.get("WWW-Authenticate") : null).toBeNull();
    }
  });

  test("the boot refuses an endpoint without a resolver, or with a bad url", async () => {
    const boot = (remote: Record<string, unknown>) => new App({ kernel: kernelWith(remote) }).waitForBoot();
    await expect(boot({ enabled: true, url: "https://shop.test/mcp" })).rejects.toThrow(
      /enabled without a caller resolver/,
    );
    await expect(boot({ ...REMOTE, resolvers: [] })).rejects.toThrow(/enabled without a caller resolver/);
    await expect(boot({ ...REMOTE, url: undefined })).rejects.toThrow(/url is required/);
    await expect(boot({ ...REMOTE, url: "http://shop.test/mcp" })).rejects.toThrow(/must be https/);
    await expect(boot({ ...REMOTE, url: "https://shop.test/" })).rejects.toThrow(/needs a path of its own/);
    await expect(boot({ ...REMOTE, enabled: "yes" })).rejects.toThrow(/enabled must be true or false/);
    await expect(boot({ ...REMOTE, allowedOrigins: ["https://a.test/x"] })).rejects.toThrow(
      /is not an origin/,
    );
    await expect(boot({ ...REMOTE, resolvers: [{ resolve: async () => null }] })).rejects.toThrow(
      /each resolver needs a name/,
    );
  });

  test("the boot refuses an endpoint without SECRET", async () => {
    const secret = process.env.SECRET;
    delete process.env.SECRET;
    try {
      await expect(new App({ kernel: kernelWith(REMOTE) }).waitForBoot()).rejects.toThrow(/SECRET/);
    } finally {
      process.env.SECRET = secret;
    }
  });

  test("http is accepted on localhost", async () => {
    await expect(
      new App({ kernel: kernelWith({ ...REMOTE, url: "http://localhost:5173/mcp" }) }).waitForBoot(),
    ).resolves.toBeUndefined();
  });

  test("another host is not answered by the endpoint (DNS rebinding)", async () => {
    const res = await app.fetch(
      new Request("https://attacker.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tk_mcp_alice" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    // Routed as any request to that host would be: a view, not the endpoint.
    expect(res).not.toBeInstanceOf(Response);
    expect(handled).toEqual([]);
  });

  test("other paths on the host are the app's", async () => {
    const res = await app.fetch(new Request("https://shop.test/api/hello"));
    expect(await res.json()).toEqual({ hello: "from the app" });
  });
});

describe("authentication", () => {
  test("no credential is 401 with a challenge", async () => {
    const res = await modern("tools/list", {}, { key: null });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe('Bearer realm="mcp"');
  });

  test("an unknown key is 401 invalid_token", async () => {
    const res = await modern("tools/list", {}, { key: "tk_mcp_nope" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toMatch(/error="invalid_token"/);
  });

  test("a bearer token without the prefix is nobody's", async () => {
    const res = await modern("tools/list", {}, { key: "some-other-token" });
    expect(res.status).toBe(401);
  });

  test("a token in the query string is not read", async () => {
    const res = await app.fetch(
      new Request("https://shop.test/mcp?access_token=tk_mcp_alice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(401);
  });

  test("a gemi session cookie is not a credential here", async () => {
    const res = await app.fetch(
      new Request("https://shop.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: "access_token=v2.anything" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(401);
  });

  test("the resolver must answer a well-formed key", () => {
    expect(() => new McpApiKeyResolver({ prefix: "x", verify: async () => null })).toThrow(/prefix is required/);
    expect(McpApiKeyResolver.generate("tk_mcp_")).toMatch(/^tk_mcp_[A-Za-z0-9_-]{43}$/);
    expect(McpApiKeyResolver.hash("k")).toHaveLength(64);
  });
});

describe("origin", () => {
  test("a foreign Origin is refused", async () => {
    const res = await modern("tools/list", {}, { headers: { Origin: "https://evil.test" } });
    expect(res.status).toBe(403);
    expect(handled).toEqual([]);
  });

  test("the null origin is refused", async () => {
    const res = await modern("tools/list", {}, { headers: { Origin: "null" } });
    expect(res.status).toBe(403);
  });

  test("an allowed origin gets CORS headers, and a preflight", async () => {
    const res = await modern("tools/list", {}, { headers: { Origin: "https://inspector.test" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://inspector.test");
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();

    const preflight = await app.fetch(
      new Request("https://shop.test/mcp", { method: "OPTIONS", headers: { Origin: "https://inspector.test" } }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toMatch(/Authorization/);
  });

  test("the endpoint's own origin is allowed", async () => {
    const res = await modern("tools/list", {}, { headers: { Origin: "https://shop.test" } });
    expect(res.status).toBe(200);
  });
});

describe("the HTTP surface", () => {
  test("GET and DELETE are 405", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await app.fetch(
        new Request("https://shop.test/mcp", { method, headers: { Authorization: "Bearer tk_mcp_alice" } }),
      );
      expect(res.status).toBe(405);
    }
  });

  test("a body that is not JSON, not JSON-RPC, or a batch", async () => {
    expect((await post("{nope", {})).status).toBe(400);
    expect((await post([{ jsonrpc: "2.0", id: 1, method: "tools/list" }])).status).toBe(400);
    expect((await post({ id: 1, method: "tools/list" })).status).toBe(400);
    const res = await app.fetch(
      new Request("https://shop.test/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer tk_mcp_alice", "Content-Type": "text/plain" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(415);
  });

  test("a body over the limit is 413, before it is parsed", async () => {
    const small = new App({ kernel: kernelWith({ ...REMOTE, maxBodyBytes: 100 }) });
    const res = await small.fetch(
      new Request("https://shop.test/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer tk_mcp_alice", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(200) } }),
      }),
    );
    expect(res.status).toBe(413);
  });

  test("each credential has its own budget at the endpoint", async () => {
    const limited = new App({ kernel: kernelWith({ ...REMOTE, rateLimit: { limit: 2, window: 60 } }) });
    const call = (key: string) =>
      limited.fetch(
        new Request("https://shop.test/mcp", {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: "{}",
        }),
      );
    expect((await call("tk_mcp_alice")).status).toBe(400);
    expect((await call("tk_mcp_alice")).status).toBe(400);
    const third = await call("tk_mcp_alice");
    expect(third.status).toBe(429);
    expect(Number(third.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await call("tk_mcp_reader")).status).toBe(400);
  });
});

describe("a modern client (2026-07-28)", () => {
  test("server/discover", async () => {
    const res = await modern("server/discover");
    const body = await res.json();
    expect(body.result).toMatchObject({
      resultType: "complete",
      supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"],
      capabilities: { tools: {} },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "shop", version: "1.2.3" } },
    });
  });

  test("tools/list answers what the key's scopes reach, with schemas and annotations", async () => {
    const all = (await (await modern("tools/list")).json()).result;
    expect(all).toMatchObject({ resultType: "complete", cacheScope: "private" });
    expect(all.tools.map((tool: any) => tool.name)).toEqual(["whoami", "list-pages", "delete-page", "slow", "build"]);
    const listPages = all.tools.find((tool: any) => tool.name === "list-pages");
    expect(listPages).toMatchObject({
      title: "List pages",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: {} },
      outputSchema: { type: "object" },
    });
    expect(listPages.inputSchema.properties).not.toHaveProperty("orgId");
    // A route or native tool's _meta is listed as written (#1490); without one there is none.
    expect(listPages).not.toHaveProperty("_meta");
    expect(all.tools.find((tool: any) => tool.name === "delete-page")._meta).toEqual({
      "openai/toolInvocation/invoking": "Deleting the page",
      nested: { kept: [1, 2] },
    });
    expect(all.tools.find((tool: any) => tool.name === "build")._meta).toEqual({
      ui: { resourceUri: "ui://site/build.html" },
    });

    const reader = (await (await modern("tools/list", {}, { key: "tk_mcp_reader" })).json()).result;
    expect(reader.tools.map((tool: any) => tool.name)).toEqual(["whoami", "list-pages"]);
  });

  test("tools/call runs as the key's user, with no bearer token passed on", async () => {
    const res = await modern("tools/call", { name: "whoami", arguments: {} });
    const { result } = await res.json();
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toEqual({
      id: ALICE.id,
      grant: { via: "api-key", id: "key_a", scopes: ["site:read", "site:write"] },
      authorization: null,
    });
  });

  test("a binder reads the key's user, and structuredContent follows the output schema", async () => {
    const { result } = await (await modern("tools/call", { name: "list-pages", arguments: {} }, { key: "tk_mcp_reader" })).json();
    expect(result.structuredContent).toEqual({ pages: [{ path: "/about" }] });
    expect(handled).toEqual([{ route: "pages", user: BOB.id, detail: { orgId: BOB.orgId } }]);
  });

  test("a tool error is isError, a tool out of scope is unknown", async () => {
    const invalid = await (await modern("tools/call", { name: "delete-page", arguments: {} }, { capabilities: { elicitation: {} } })).json();
    // Missing "id": refused before the user is asked to approve it.
    expect(invalid.result).toMatchObject({ resultType: "complete", isError: true });
    expect(invalid.result.content[0].text).toMatch(/Invalid arguments for "delete-page"/);

    const hidden = await (await modern("tools/call", { name: "slow", arguments: {} }, { key: "tk_mcp_reader" })).json();
    expect(hidden.error).toMatchObject({ code: -32602, message: "Unknown tool: slow" });
    const missing = await (await modern("tools/call", { name: "nope", arguments: {} })).json();
    expect(missing.error).toMatchObject({ code: -32602, message: "Unknown tool: nope" });
    expect(handled).toEqual([]);
  });

  test("invalid arguments are a tool error the model can read", async () => {
    const { result } = await (await modern("tools/call", { name: "whoami", arguments: { extra: 1 } })).json();
    expect(result).toMatchObject({ isError: false });
    const bad = await (await modern("tools/call", { name: "whoami", arguments: "nope" })).json();
    expect(bad.result).toMatchObject({ isError: true });
    expect(bad.result.content[0].text).toMatch(/Invalid arguments/);
  });

  test("an unknown method is 404 -32601", async () => {
    const res = await modern("resources/list");
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe(-32601);
  });

  test("an unsupported version lists the supported ones", async () => {
    const res = await post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01" } },
      },
      { "MCP-Protocol-Version": "1900-01-01", "Mcp-Method": "tools/list" },
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({
      code: -32022,
      data: { supported: expect.arrayContaining(["2026-07-28"]), requested: "1900-01-01" },
    });
  });

  test("headers that disagree with the body are refused", async () => {
    const cases: Record<string, string>[] = [
      { "MCP-Protocol-Version": "2025-11-25" },
      { "Mcp-Method": "tools/list" },
      { "Mcp-Name": "delete-page" },
    ];
    for (const headers of cases) {
      const res = await modern("tools/call", { name: "whoami", arguments: {} }, { headers });
      expect(res.status, JSON.stringify(headers)).toBe(400);
      expect((await res.json()).error.code).toBe(-32020);
    }
    // A missing Mcp-Name is a mismatch too.
    const res = await post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "whoami", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN } },
      },
      { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call" },
    );
    expect(res.status).toBe(400);
    expect(handled).toEqual([]);
  });

  test("Mcp-Name in the base64 sentinel is decoded before it is compared", async () => {
    const res = await modern(
      "tools/call",
      { name: "whoami", arguments: {} },
      { headers: { "Mcp-Name": `=?base64?${Buffer.from("whoami").toString("base64")}?=` } },
    );
    expect(res.status).toBe(200);
  });

  test("progress reaches the client on the call's stream, in order", async () => {
    slow = async (req) => {
      req.reportProgress({ progress: 1, total: 3, message: "one" });
      req.reportProgress({ progress: 1, total: 3, message: "again" });
      req.reportProgress({ progress: 3, total: 3 });
      return { done: true };
    };
    const res = await modern("tools/call", { name: "slow", arguments: {}, _meta: { progressToken: "p1" } });
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    const messages = await events(res);
    expect(messages.map((m) => m.method ?? "result")).toEqual([
      "notifications/progress",
      "notifications/progress",
      "result",
    ]);
    expect(messages[0].params).toEqual({ progressToken: "p1", progress: 1, total: 3, message: "one" });
    expect(messages[1].params).toEqual({ progressToken: "p1", progress: 3, total: 3 });
    expect(messages[2].result.structuredContent).toBeUndefined();
    expect(JSON.parse(messages[2].result.content[0].text)).toEqual({ done: true });
  });

  test("a native tool's yields are progress notifications, and its answer structured content", async () => {
    const res = await modern("tools/call", {
      name: "build",
      arguments: { title: "Home" },
      _meta: { progressToken: "p2" },
    });
    const messages = await events(res);
    expect(messages.map((m) => m.method ?? "result")).toEqual([
      "notifications/progress",
      "notifications/progress",
      "result",
    ]);
    expect(messages[0].params).toEqual({ progressToken: "p2", progress: 1, message: "Drafting" });
    expect(messages[1].params).toEqual({ progressToken: "p2", progress: 2, total: 2, message: "Done" });
    expect(messages[2].result.structuredContent).toEqual({ built: "Home", by: ALICE.id });
    expect(messages[2].result.isError).toBe(false);
  });

  test("the images a native tool shows the model follow its text as image content (#1293)", async () => {
    const png = Buffer.from(PNG).toString("base64");
    const images = [
      { type: "image", data: png, mimeType: "image/png" },
      { type: "image", data: png, mimeType: "image/webp" },
    ];
    const said = await (
      await modern("tools/call", { name: "look", arguments: { say: true } }, { key: "tk_mcp_looker" })
    ).json();
    expect(said.result.isError).toBe(false);
    expect(said.result.content).toEqual([{ type: "text", text: "Two screenshots of /about." }, ...images]);

    const alone = await (
      await modern("tools/call", { name: "look", arguments: { say: false } }, { key: "tk_mcp_looker" })
    ).json();
    expect(alone.result.content).toEqual(images);
  });

  test("a native tool without remote is not there for a remote client", async () => {
    const { error } = await (
      await modern("tools/call", { name: "build-locally", arguments: { title: "Home" } })
    ).json();
    expect(error.message).toBe("Unknown tool: build-locally");
  });

  test("without a progressToken a report goes nowhere and the call answers JSON", async () => {
    let delivered: boolean | undefined;
    slow = async (req) => {
      delivered = req.reportProgress({ progress: 1 });
      return {};
    };
    const res = await modern("tools/call", { name: "slow", arguments: {} });
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(delivered).toBe(false);
  });

  test("closing the stream aborts the route's signal", async () => {
    let aborted!: Promise<boolean>;
    slow = async (req) => {
      aborted = new Promise((resolve) => req.signal.addEventListener("abort", () => resolve(true)));
      req.reportProgress({ progress: 1 });
      await aborted;
      return {};
    };
    const res = await modern("tools/call", { name: "slow", arguments: {}, _meta: { progressToken: 1 } });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(await aborted).toBe(true);
  });

  describe("approval (requiresApproval → elicitation)", () => {
    const elicitation = { capabilities: { elicitation: { form: {} } } };
    const ask = (args: unknown = { id: "pg_1" }, options = elicitation) =>
      modern("tools/call", { name: "delete-page", arguments: args }, options);
    const answer = (requestState: string, action: string, content?: unknown, args: unknown = { id: "pg_1" }, key = "tk_mcp_alice") =>
      modern(
        "tools/call",
        {
          name: "delete-page",
          arguments: args,
          requestState,
          inputResponses: { gemi_approval: { action, ...(content ? { content } : {}) } },
        },
        { ...elicitation, key },
      );

    test("a client that cannot ask is refused, and nothing runs", async () => {
      const res = await ask({ id: "pg_1" }, { capabilities: {} });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatchObject({ code: -32021 });
      expect(handled).toEqual([]);
    });

    test("asks with a form, and runs once the user approves", async () => {
      const first = (await (await ask()).json()).result;
      expect(first).toMatchObject({
        resultType: "input_required",
        inputRequests: {
          gemi_approval: {
            method: "elicitation/create",
            params: { mode: "form", requestedSchema: { required: ["approve"] } },
          },
        },
      });
      expect(first.inputRequests.gemi_approval.params.message).toMatch(/Delete a page[\s\S]*pg_1/);
      expect(handled).toEqual([]);

      const second = (await (await answer(first.requestState, "accept", { approve: true })).json()).result;
      expect(second).toMatchObject({ resultType: "complete", isError: false });
      expect(handled).toEqual([{ route: "delete-page", user: ALICE.id, detail: { id: "pg_1" } }]);

      // The same approval cannot run the call again.
      const replay = await (await answer(first.requestState, "accept", { approve: true })).json();
      expect(replay.error.message).toMatch(/already been used/);
      expect(handled).toHaveLength(1);
    });

    test("an approval is refused when its single use cannot be recorded", async () => {
      const { requestState } = (await (await ask()).json()).result;
      noncesDown = true;
      const refused = await (await answer(requestState, "accept", { approve: true })).json();
      expect(refused.error).toMatchObject({ code: -32602 });
      expect(handled).toEqual([]);
    });

    test("arguments too long to show are cut, and the prompt says so", async () => {
      const id = `pg_${"x".repeat(3000)}_tail`;
      const { message } = (await (await ask({ id })).json()).result.inputRequests.gemi_approval.params;
      expect(message).toMatch(/more characters not shown\)$/);
      expect(message).not.toMatch(/_tail/);
    });

    test("a decline, a cancel, or an accept without approve does not run it", async () => {
      for (const [action, content] of [["decline"], ["cancel"], ["accept", { approve: false }], ["accept", {}]] as const) {
        const { requestState } = (await (await ask()).json()).result;
        const { result } = await (await answer(requestState, action, content)).json();
        expect(result).toMatchObject({ isError: true });
        expect(result.content[0].text).toMatch(/did not approve/);
      }
      expect(handled).toEqual([]);
    });

    test("an approval is bound to its arguments, its credential and its signature", async () => {
      const { requestState } = (await (await ask()).json()).result;
      const otherArgs = await (await answer(requestState, "accept", { approve: true }, { id: "pg_2" })).json();
      expect(otherArgs.error.message).toMatch(/not valid for this call/);

      const KEYS_WRITE = KEYS;
      KEYS_WRITE["tk_mcp_bob_writer"] = { user: BOB, id: "key_c", scopes: ["site:write"] };
      const otherKey = await (await answer(requestState, "accept", { approve: true }, { id: "pg_1" }, "tk_mcp_bob_writer")).json();
      expect(otherKey.error.message).toMatch(/not valid for this call/);

      const [tag, body, mac] = requestState.split(".");
      const payload = JSON.parse(Buffer.from(body, "base64url").toString());
      const forged = `${tag}.${Buffer.from(JSON.stringify({ ...payload, t: "slow" })).toString("base64url")}.${mac}`;
      const tampered = await (await answer(forged, "accept", { approve: true })).json();
      expect(tampered.error.message).toMatch(/not valid for this call/);

      const expired = sign("gemi.mcp.request-state.v1", "grs1", { ...payload, exp: Date.now() - 1 });
      const late = await (await answer(expired, "accept", { approve: true })).json();
      expect(late.error.message).toMatch(/not valid for this call/);

      // A session id is signed for another purpose and never verifies as state.
      const session = sign("gemi.mcp.session.v1", "grs1", { ...payload });
      const crossed = await (await answer(session, "accept", { approve: true })).json();
      expect(crossed.error.message).toMatch(/not valid for this call/);
      expect(handled).toEqual([]);
    });
  });
});

describe("requiresApproval decided per call (#944)", () => {
  const elicitation = { capabilities: { elicitation: { form: {} } } };
  const call = (extra: Record<string, unknown> = {}) =>
    modern("tools/call", { name: "draw", arguments: { count: 2 }, ...extra }, { ...elicitation, key: "tk_mcp_drawer" });

  test("a call the function lets through runs without an elicitation", async () => {
    allow = false;
    const { result } = await (await call()).json();
    expect(result).toMatchObject({ resultType: "complete", isError: false });
    expect(result.content[0].text).toBe("drew 2");
    expect(drawn).toEqual([2]);
  });

  test("a call the function asks about is elicited, and runs once approved", async () => {
    const first = (await (await call()).json()).result;
    expect(first).toMatchObject({ resultType: "input_required" });
    expect(drawn).toEqual([]);

    const second = (
      await (
        await call({
          requestState: first.requestState,
          inputResponses: { gemi_approval: { action: "accept", content: { approve: true } } },
        })
      ).json()
    ).result;
    expect(second).toMatchObject({ resultType: "complete", isError: false });
    expect(drawn).toEqual([2]);
  });

  test("the user's answer stands even if the function would now let it through", async () => {
    const first = (await (await call()).json()).result;
    allow = false;
    const declined = (
      await (
        await call({
          requestState: first.requestState,
          inputResponses: { gemi_approval: { action: "decline" } },
        })
      ).json()
    ).result;
    expect(declined).toMatchObject({ isError: true });
    expect(declined.content[0].text).toMatch(/did not approve/);
    expect(drawn).toEqual([]);
  });

  test("a legacy client without elicitation can call it when the function lets it through", async () => {
    allow = false;
    const init = await post({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    }, {}, "tk_mcp_drawer");
    const session = init.headers.get("Mcp-Session-Id")!;
    const res = await post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "draw", arguments: { count: 4 } } },
      { "Mcp-Session-Id": session },
      "tk_mcp_drawer",
    );
    const body = await res.json();
    expect(body.result).toMatchObject({ isError: false });
    expect(drawn).toEqual([4]);
  });
});

describe("a legacy client (initialize, Mcp-Session-Id)", () => {
  async function initialize(options: { key?: string; version?: string; capabilities?: unknown } = {}) {
    const res = await post(
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: options.version ?? "2025-06-18",
          capabilities: options.capabilities ?? {},
          clientInfo: { name: "test", version: "0" },
        },
      },
      {},
      options.key ?? "tk_mcp_alice",
    );
    return { res, session: res.headers.get("Mcp-Session-Id")!, body: await res.json() };
  }

  const legacy = (session: string | null, body: unknown, key = "tk_mcp_alice", headers: Record<string, string> = {}) =>
    post(body, { ...(session ? { "Mcp-Session-Id": session } : {}), ...headers }, key);

  test("initialize negotiates a version and opens a session", async () => {
    const { body, session } = await initialize();
    expect(body.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "shop", version: "1.2.3" },
    });
    expect(session).toMatch(/^gms1\./);

    const unknown = await initialize({ version: "2024-01-01" });
    expect(unknown.body.result.protocolVersion).toBe("2025-11-25");
  });

  test("calls in the session; outputSchema only when it is an object", async () => {
    const { session } = await initialize();
    expect((await legacy(session, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list = await (await legacy(session, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json();
    expect(list.result.tools.map((tool: any) => tool.name)).toEqual(["whoami", "list-pages", "delete-page", "slow", "build"]);
    expect(list.result).not.toHaveProperty("resultType");
    expect(list.result.tools.find((t: any) => t.name === "list-pages").annotations).toMatchObject({
      title: "List pages",
    });
    expect(list.result.tools.find((t: any) => t.name === "delete-page")._meta).toEqual({
      "openai/toolInvocation/invoking": "Deleting the page",
      nested: { kept: [1, 2] },
    });
    expect(list.result.tools.find((t: any) => t.name === "list-pages")).not.toHaveProperty("_meta");

    const call = await (
      await legacy(session, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list-pages", arguments: {} } })
    ).json();
    expect(call.result).toMatchObject({ isError: false, structuredContent: { pages: [{ path: "/about" }] } });
    expect(call.result).not.toHaveProperty("resultType");
    expect((await (await legacy(session, { jsonrpc: "2.0", id: 3, method: "ping" })).json()).result).toEqual({});
  });

  test("a request without a session is 400; a forged or foreign one is 404", async () => {
    expect((await legacy(null, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(400);
    expect((await legacy("gms1.bogus.sig", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(404);

    // Session fixation: Alice's session id, presented with the reader's key.
    const { session } = await initialize();
    const res = await legacy(session, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "tk_mcp_reader");
    expect(res.status).toBe(404);
  });

  test("an MCP-Protocol-Version that is not the session's is refused", async () => {
    const { session } = await initialize({ version: "2025-06-18" });
    const res = await legacy(session, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "tk_mcp_alice", {
      "MCP-Protocol-Version": "2025-11-25",
    });
    expect(res.status).toBe(400);
  });

  test("approval: refused without elicitation, asked on the stream with it", async () => {
    const plain = await initialize();
    const refused = await (
      await legacy(plain.session, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delete-page", arguments: { id: "pg_1" } } })
    ).json();
    expect(refused.result).toMatchObject({ isError: true });
    expect(handled).toEqual([]);

    const { session } = await initialize({ version: "2025-11-25", capabilities: { elicitation: {} } });
    const res = await legacy(session, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "delete-page", arguments: { id: "pg_1" } },
    });
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const first = JSON.parse(new TextDecoder().decode((await reader.read()).value).split("data: ")[1]);
    expect(first).toMatchObject({ method: "elicitation/create", params: { mode: "form" } });
    expect(handled).toEqual([]);

    // Another credential's answer is ignored.
    await legacy(session, { jsonrpc: "2.0", id: first.id, result: { action: "accept", content: { approve: true } } }, "tk_mcp_reader");
    // The session's own answer goes through.
    const ack = await legacy(session, { jsonrpc: "2.0", id: first.id, result: { action: "accept", content: { approve: true } } });
    expect(ack.status).toBe(202);

    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    const final = JSON.parse(rest.split("data: ")[1]);
    expect(final).toMatchObject({ id: 2, result: { isError: false } });
    expect(handled).toEqual([{ route: "delete-page", user: ALICE.id, detail: { id: "pg_1" } }]);
  });

  test("approval: a decline does not run it", async () => {
    const { session } = await initialize({ capabilities: { elicitation: {} } });
    const res = await legacy(session, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "delete-page", arguments: { id: "pg_1" } },
    });
    const reader = res.body!.getReader();
    const first = JSON.parse(new TextDecoder().decode((await reader.read()).value).split("data: ")[1]);
    expect(first.params).not.toHaveProperty("mode");
    await legacy(session, { jsonrpc: "2.0", id: first.id, result: { action: "decline" } });
    const rest = new TextDecoder().decode((await reader.read()).value);
    expect(JSON.parse(rest.split("data: ")[1]).result).toMatchObject({ isError: true });
    expect(handled).toEqual([]);
  });

  test("approval: an unanswered prompt times out without running", async () => {
    const { session } = await initialize({ capabilities: { elicitation: {} } });
    const res = await legacy(session, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "delete-page", arguments: { id: "pg_1" } },
    });
    const messages = await events(res);
    expect(messages.at(-1).result).toMatchObject({ isError: true });
    expect(handled).toEqual([]);
  }, 10_000);
});

describe("onCall: an audit hook for every remote tool call", () => {
  const elicitation = { capabilities: { elicitation: { form: {} } } };
  const call = (name: string, args: unknown = {}, options: Parameters<typeof modern>[2] = {}) =>
    modern("tools/call", { name, arguments: args }, options);

  test("a call that ran: who, which credential, what, and how long", async () => {
    const { result } = await (await call("whoami", { a: 1 })).json();
    expect(result.isError).toBe(false);
    expect(audited).toHaveLength(1);
    const [event] = audited;
    expect(event).toMatchObject({
      user: ALICE,
      via: "api-key",
      credentialId: "key_a",
      clientId: null,
      scopes: ["site:read", "site:write"],
      tool: "whoami",
      arguments: { a: 1 },
      outcome: "ok",
      approved: false,
    });
    expect(event).not.toHaveProperty("reason");
    expect(event.durationMs).toBeGreaterThanOrEqual(0);
    expect(event.req).toBeInstanceOf(HttpRequest);
  });

  test("a tool out of the credential's scopes, or not there, is denied", async () => {
    const hidden = await (await call("slow", {}, { key: "tk_mcp_reader" })).json();
    expect(hidden.error).toMatchObject({ code: -32602, message: "Unknown tool: slow" });
    await call("nope");
    expect(audited.map(({ tool, outcome, reason, credentialId }) => ({ tool, outcome, reason, credentialId }))).toEqual([
      { tool: "slow", outcome: "denied", reason: "unknown-tool", credentialId: "key_b" },
      { tool: "nope", outcome: "denied", reason: "unknown-tool", credentialId: "key_a" },
    ]);
  });

  test("invalid arguments and a failing route are errors; a 403 is denied", async () => {
    await call("whoami", "nope");
    await call("delete-page", {}, elicitation);
    const failed = await (await call("boom", {}, { key: "tk_mcp_admin" })).json();
    expect(failed.result).toMatchObject({ isError: true });
    const forbidden = await (await call("admin", {}, { key: "tk_mcp_admin" })).json();
    expect(forbidden.result).toMatchObject({ isError: true });
    expect(audited.map(({ tool, outcome, reason, status }) => ({ tool, outcome, reason, status }))).toEqual([
      { tool: "whoami", outcome: "error", reason: undefined, status: undefined },
      { tool: "delete-page", outcome: "error", reason: undefined, status: undefined },
      { tool: "boom", outcome: "error", reason: undefined, status: 500 },
      { tool: "admin", outcome: "denied", reason: "forbidden", status: 403 },
    ]);
    expect(audited[0].message).toMatch(/Invalid arguments/);
    expect(audited[3].message).toMatch(/refused with 403/);
  });

  test("an approval: the question is not reported, the answer is, once; a replay is denied", async () => {
    const ask = () => call("delete-page", { id: "pg_1" }, elicitation);
    const answer = (requestState: string, action: string, content?: unknown) =>
      modern(
        "tools/call",
        {
          name: "delete-page",
          arguments: { id: "pg_1" },
          requestState,
          inputResponses: { gemi_approval: { action, ...(content ? { content } : {}) } },
        },
        elicitation,
      );

    const first = (await (await ask()).json()).result;
    expect(first.resultType).toBe("input_required");
    expect(audited).toEqual([]);

    await answer(first.requestState, "accept", { approve: true });
    await answer(first.requestState, "accept", { approve: true });
    const declined = (await (await ask()).json()).result;
    await answer(declined.requestState, "decline");
    await answer("grs1.forged.sig", "accept", { approve: true });
    await call("delete-page", { id: "pg_1" }, { capabilities: {} });

    expect(audited.map(({ outcome, reason, approved }) => ({ outcome, reason, approved }))).toEqual([
      { outcome: "ok", reason: undefined, approved: true },
      { outcome: "denied", reason: "approval-replayed", approved: false },
      { outcome: "denied", reason: "approval-declined", approved: false },
      { outcome: "denied", reason: "approval-invalid", approved: false },
      { outcome: "denied", reason: "approval-unavailable", approved: false },
    ]);
    expect(handled).toEqual([{ route: "delete-page", user: ALICE.id, detail: { id: "pg_1" } }]);
  });

  test("a legacy client that cannot approve is denied", async () => {
    const init = await post({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });
    const session = init.headers.get("Mcp-Session-Id")!;
    const res = await post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delete-page", arguments: { id: "pg_1" } } },
      { "Mcp-Session-Id": session },
    );
    expect((await res.json()).result).toMatchObject({ isError: true });
    expect(audited.map(({ outcome, reason }) => ({ outcome, reason }))).toEqual([
      { outcome: "denied", reason: "approval-unavailable" },
    ]);
  });

  describe("a plain binder refusing the call (#1486)", () => {
    const REFUSAL = "This connection can no longer read this workspace. Reconnect it.";
    const text = (result: any) => result.content[0].text;

    test("an McpToolError reaches the model as written, and onCall hears it refused, with its reason", async () => {
      tenantOf = () => {
        throw new McpToolError(REFUSAL, { reason: "not-allowed" });
      };
      const { result } = await (await call("list-pages")).json();

      expect(result.isError).toBe(true);
      expect(text(result)).toBe(REFUSAL);
      expect(handled).toEqual([]);
      expect(console.error).not.toHaveBeenCalled();
      expect(audited).toHaveLength(1);
      expect(audited[0]).toMatchObject({
        tool: "list-pages",
        outcome: "denied",
        reason: "refused",
        refusalReason: "not-allowed",
        message: REFUSAL,
      });
      expect(audited[0]).not.toHaveProperty("error");
      expect(audited[0]).not.toHaveProperty("status");
    });

    test("without a reason, it is refused all the same, and has none", async () => {
      tenantOf = () => {
        throw new McpToolError(REFUSAL);
      };
      const { result } = await (await call("list-pages")).json();

      expect(text(result)).toBe(REFUSAL);
      expect(audited[0]).toMatchObject({ outcome: "denied", reason: "refused", message: REFUSAL });
      expect(audited[0]).not.toHaveProperty("refusalReason");
    });

    test("a ToolRefusal is refused with its code as the reason", async () => {
      tenantOf = () => {
        throw new ToolRefusal("plan_changed", "This workspace's plan no longer includes pages.");
      };
      const { result } = await (await call("list-pages")).json();

      expect(text(result)).toBe("This workspace's plan no longer includes pages.");
      expect(audited[0]).toMatchObject({ outcome: "denied", reason: "refused", refusalReason: "plan_changed" });
    });

    test("any other throw stays a server failure: 500, logged, its words kept from the model", async () => {
      for (const thrown of [new Error("connection refused at db.internal:5432"), new ToolError("internal words")]) {
        audited.length = 0;
        vi.mocked(console.error).mockClear();
        tenantOf = () => {
          throw thrown;
        };
        const { result } = await (await call("list-pages")).json();

        expect(result.isError).toBe(true);
        expect(text(result)).toBe('"list-pages" failed on the server.');
        expect(audited[0]).toMatchObject({
          outcome: "error",
          status: 500,
          message: '"list-pages" failed on the server.',
        });
        expect(audited[0]).not.toHaveProperty("reason");
        expect(audited[0]).not.toHaveProperty("refusalReason");
        expect(console.error).toHaveBeenCalledWith(
          expect.stringContaining('Binding the param "orgId" of "list-pages" failed'),
          thrown,
        );
      }
      expect(handled).toEqual([]);
    });
  });

  test("the hook is awaited before the answer is sent", async () => {
    onCall = async (event) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      audited.push(event);
    };
    await call("whoami");
    expect(audited).toHaveLength(1);
  });

  test("a hook that throws is logged and changes nothing", async () => {
    onCall = () => {
      throw new Error("audit table is gone");
    };
    const { result } = await (await call("whoami")).json();
    expect(result.isError).toBe(false);
    const hidden = await (await call("slow", {}, { key: "tk_mcp_reader" })).json();
    expect(hidden.error).toMatchObject({ message: "Unknown tool: slow" });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("onCall failed"),
      expect.objectContaining({ message: "audit table is gone" }),
    );
  });

  test("the boot refuses an onCall that is not a function", async () => {
    await expect(new App({ kernel: kernelWith({ ...REMOTE, onCall: "log" }) }).waitForBoot()).rejects.toThrow(
      /onCall must be a function/,
    );
  });
});

describe("onList and answerNote (#1528)", () => {
  const NOTE = "Your tool list is out of date.";
  const listed: McpListEvent[] = [];
  let onList: NonNullable<McpRemoteHttpConfig["onList"]>;
  let answerNote: ReturnType<typeof vi.fn<NonNullable<McpRemoteHttpConfig["answerNote"]>>>;
  const hooked = new App({
    kernel: kernelWith({
      ...REMOTE,
      onList: (event: McpListEvent) => onList(event),
      answerNote: (event: McpCallEvent) => answerNote(event),
    }),
  });
  const elicitation = { elicitation: { form: {} } };

  beforeEach(() => {
    listed.length = 0;
    onList = (event) => {
      listed.push(event);
    };
    answerNote = vi.fn(() => NOTE);
  });

  type Sent = { key?: string; capabilities?: unknown; params?: Record<string, unknown> };

  function send(to: App, body: unknown, headers: Record<string, string>, key = "tk_mcp_alice") {
    return to.fetch(
      new Request("https://shop.test/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${key}`,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    ) as Promise<Response>;
  }

  /** One request in the modern era; the id is fixed, so two apps' bodies can be compared. */
  function ask(to: App, method: string, { key, capabilities = {}, params = {} }: Sent = {}) {
    return send(
      to,
      {
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": capabilities,
            "io.modelcontextprotocol/clientInfo": { name: "Inspector", version: "1" },
          },
        },
      },
      {
        "MCP-Protocol-Version": MODERN,
        "Mcp-Method": method,
        ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
      },
      key,
    );
  }

  /** One request in a legacy session of its own. */
  async function askLegacy(to: App, method: string, { key, capabilities = {}, params = {} }: Sent = {}) {
    const init = await send(
      to,
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities,
          clientInfo: { name: "Inspector", version: "1" },
        },
      },
      {},
      key,
    );
    return send(
      to,
      { jsonrpc: "2.0", id: 1, method, params },
      { "Mcp-Session-Id": init.headers.get("Mcp-Session-Id")! },
      key,
    );
  }

  const eras = [
    ["modern", ask],
    ["legacy", askLegacy],
  ] as const;

  describe.each(eras)("%s", (_era, request) => {
    const call = (to: App, name: string, args: unknown = {}, options: Sent = {}) =>
      request(to, "tools/call", { ...options, params: { name, arguments: args } });

    test("onList hears of a list once, with the tools it carries and who asked", async () => {
      const { result } = await (await request(hooked, "tools/list", { key: "tk_mcp_reader" })).json();
      expect(result.tools.length).toBeGreaterThan(0);
      expect(listed).toHaveLength(1);
      const [event] = listed;
      expect(event.tools.map((tool) => tool.name)).toEqual(result.tools.map((tool: any) => tool.name));
      expect(event.tools.map((tool) => tool.name)).not.toContain("delete-page");
      expect(event).toMatchObject({
        user: BOB,
        via: "api-key",
        credentialId: "key_b",
        clientId: null,
        scopes: ["site:read"],
        client: { name: "Inspector", version: "1" },
      });
      expect(event.req).toBeInstanceOf(HttpRequest);
      expect(answerNote).not.toHaveBeenCalled();
      expect(audited).toEqual([]);
    });

    test("onList is awaited, and neither a throw nor what it does to its array changes the list", async () => {
      const plain = await (await request(app, "tools/list")).text();
      let written = false;
      onList = async ({ tools }) => {
        (tools as unknown[]).length = 0;
        await new Promise((resolve) => setTimeout(resolve, 20));
        written = true;
        throw new Error("list table is gone");
      };
      const res = await request(hooked, "tools/list");
      expect(written).toBe(true);
      expect(await res.text()).toBe(plain);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("onList failed"),
        expect.objectContaining({ message: "list table is gone" }),
      );
    });

    test.each([
      ["ok, with structuredContent", "list-pages", {}, {}, { outcome: "ok" }],
      ["invalid arguments", "whoami", "nope", {}, { outcome: "error" }],
      ["a failing route", "boom", {}, { key: "tk_mcp_admin" }, { outcome: "error", status: 500 }],
      ["a refusal", "admin", {}, { key: "tk_mcp_admin" }, { outcome: "denied", reason: "forbidden" }],
    ] as const)("a note is the last content item: %s", async (_case, name, args, options, event) => {
      const without = (await (await call(app, name, args, options)).json()).result;
      audited.length = 0;
      const { result } = await (await call(hooked, name, args, options)).json();
      expect(result).toEqual({ ...without, content: [...without.content, { type: "text", text: NOTE }] });
      expect(answerNote).toHaveBeenCalledTimes(1);
      const [told] = answerNote.mock.calls[0];
      expect(told).toMatchObject({ tool: name, ...event });
      expect(told).not.toHaveProperty("durationMs");
      // `onCall` is told the same, and nothing of the note.
      const { durationMs, req, ...reported } = audited[0];
      const { req: _req, ...asked } = told;
      expect(audited).toHaveLength(1);
      expect(reported).toEqual(asked);
    });

    test.each([
      ["null", () => null],
      ["undefined", () => undefined],
      ["an empty string", () => ""],
    ])("%s leaves the answer byte for byte as it was", async (_case, answer) => {
      const plain = await (await call(app, "list-pages")).text();
      answerNote.mockImplementation(answer);
      expect(await (await call(hooked, "list-pages")).text()).toBe(plain);
      expect(answerNote).toHaveBeenCalledTimes(1);
      expect(console.error).not.toHaveBeenCalled();
    });

    test.each([
      [
        "a throw",
        async () => {
          throw new Error("note table is gone");
        },
      ],
      ["an answer that is no string", () => ({ text: NOTE }) as any],
    ])("%s is logged, the answer is sent without a note, and onCall still hears of it", async (_case, answer) => {
      const plain = await (await call(app, "list-pages")).text();
      audited.length = 0;
      answerNote.mockImplementation(answer);
      expect(await (await call(hooked, "list-pages")).text()).toBe(plain);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('answerNote failed for "list-pages"'),
        expect.any(Error),
      );
      expect(audited).toMatchObject([{ tool: "list-pages", outcome: "ok" }]);
    });

    test("it is not asked for a JSON-RPC error", async () => {
      const { error } = await (await call(hooked, "nope")).json();
      expect(error).toMatchObject({ code: -32602, message: "Unknown tool: nope" });
      expect(answerNote).not.toHaveBeenCalled();
      expect(audited).toMatchObject([{ reason: "unknown-tool" }]);
    });

    test("it runs before onCall", async () => {
      const order: string[] = [];
      answerNote.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("answerNote");
        return NOTE;
      });
      onCall = () => {
        order.push("onCall");
      };
      await call(hooked, "whoami");
      expect(order).toEqual(["answerNote", "onCall"]);
    });
  });

  test("it is not asked while the call waits for its approval, only once it is answered", async () => {
    const params = { name: "delete-page", arguments: { id: "pg_1" } };
    const first = (await (await ask(hooked, "tools/call", { capabilities: elicitation, params })).json()).result;
    expect(first.resultType).toBe("input_required");
    expect(first).not.toHaveProperty("content");
    expect(answerNote).not.toHaveBeenCalled();

    const declined = (
      await (
        await ask(hooked, "tools/call", {
          capabilities: elicitation,
          params: {
            ...params,
            requestState: first.requestState,
            inputResponses: { gemi_approval: { action: "decline" } },
          },
        })
      ).json()
    ).result;
    expect(declined).toMatchObject({ isError: true });
    expect(declined.content.at(-1)).toEqual({ type: "text", text: NOTE });
    expect(answerNote).toHaveBeenCalledTimes(1);
    expect(answerNote.mock.calls[0][0]).toMatchObject({
      outcome: "denied",
      reason: "approval-declined",
      approvalAsked: true,
    });
  });

  test("answerNote works without onCall", async () => {
    const alone = new App({ kernel: kernelWith({ ...REMOTE, onCall: undefined, answerNote: () => NOTE }) });
    const { result } = await (
      await ask(alone, "tools/call", { params: { name: "whoami", arguments: {} } })
    ).json();
    expect(result.content.at(-1)).toEqual({ type: "text", text: NOTE });
  });

  test.each(["onList", "answerNote"])("the boot refuses an %s that is not a function", async (hook) => {
    await expect(new App({ kernel: kernelWith({ ...REMOTE, [hook]: "log" }) }).waitForBoot()).rejects.toThrow(
      new RegExp(`${hook} must be a function`),
    );
  });
});

describe("serverInfo: title, description, websiteUrl and icons (#1500)", () => {
  const BRANDED = {
    name: "shop",
    version: "1.2.3",
    title: "Acme Shop",
    description: "Your shop's orders and pages.",
    websiteUrl: "https://shop.test",
    icons: [{ src: "https://shop.test/icon.png", mimeType: "image/png", sizes: ["96x96"], extra: "dropped" }],
    instructions: "A shop.",
  };
  const branded = new App({ kernel: kernelWith({ ...REMOTE, server: BRANDED as never }) });
  const send = (target: App, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    target
      .fetch(
        new Request("https://shop.test/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: "Bearer tk_mcp_alice",
            ...headers,
          },
          body: JSON.stringify(body),
        }),
      )
      .then((res) => (res as Response).json() as Promise<any>);
  const initialize = (target: App) =>
    send(target, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    });
  const discover = (target: App) =>
    send(
      target,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "server/discover",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } },
      },
      { "MCP-Protocol-Version": MODERN, "Mcp-Method": "server/discover" },
    );
  const SHOWN = {
    name: "shop",
    version: "1.2.3",
    title: "Acme Shop",
    description: "Your shop's orders and pages.",
    websiteUrl: "https://shop.test",
    icons: [{ src: "https://shop.test/icon.png", mimeType: "image/png", sizes: ["96x96"] }],
  };

  test("initialize and server/discover carry them when set, on both eras", async () => {
    const legacy = await initialize(branded);
    expect(legacy.result.serverInfo).toEqual(SHOWN);
    expect(legacy.result.instructions).toBe("A shop.");
    const modern = await discover(branded);
    expect(modern.result._meta["io.modelcontextprotocol/serverInfo"]).toEqual(SHOWN);
    expect(modern.result.instructions).toBe("A shop.");
  });

  test("unset, serverInfo is name and version only, as before", async () => {
    expect((await initialize(app)).result.serverInfo).toEqual({ name: "shop", version: "1.2.3" });
    expect((await discover(app)).result._meta["io.modelcontextprotocol/serverInfo"]).toEqual({
      name: "shop",
      version: "1.2.3",
    });
  });
});

describe("a file named in openai/fileParams (#1499)", () => {
  const send = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    post(body, headers, "tk_mcp_filer").then(async (res) => ({ res, body: (await res.json()) as any }));
  const logoOf = (tools: any[]) => tools.find((tool) => tool.name === "set-logo").inputSchema.properties.logo;
  const legacyList = async (clientName: string, headers: Record<string, string> = {}) => {
    const init = await send(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: clientName, version: "1" } },
      },
      headers,
    );
    const session = init.res.headers.get("Mcp-Session-Id")!;
    return (await send({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "Mcp-Session-Id": session })).body.result.tools;
  };
  const modernList = async (clientInfo: unknown, headers: Record<string, string> = {}) =>
    (
      await send(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": MODERN,
              "io.modelcontextprotocol/clientCapabilities": {},
              ...(clientInfo ? { "io.modelcontextprotocol/clientInfo": clientInfo } : {}),
            },
          },
        },
        { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/list", ...headers },
      )
    ).body.result.tools;
  const OPENAI_FILE = {
    type: "object",
    required: ["download_url", "file_id"],
    properties: {
      download_url: expect.any(Object),
      file_id: expect.any(Object),
      mime_type: expect.any(Object),
      file_name: expect.any(Object),
    },
  };

  test("ChatGPT's client is listed OpenAI's file object, by clientInfo or User-Agent, in both eras", async () => {
    expect(logoOf(await legacyList("openai-mcp"))).toMatchObject(OPENAI_FILE);
    expect(logoOf(await modernList({ name: "openai-mcp", version: "1.0.0" }))).toMatchObject(OPENAI_FILE);
    expect(logoOf(await modernList(undefined, { "User-Agent": "openai-mcp/1.0.0" }))).toMatchObject(OPENAI_FILE);
    expect(Object.keys(logoOf(await modernList({ name: "openai-mcp" })).properties)).toEqual([
      "download_url",
      "file_id",
      "mime_type",
      "file_name",
    ]);
  });

  test("every other client keeps gemi's file object", async () => {
    for (const tools of [await legacyList("claude-ai"), await modernList({ name: "claude-ai" }), await modernList(undefined)]) {
      expect(logoOf(tools)).toMatchObject({ required: ["name", "mimeType"] });
      expect(logoOf(tools).properties).not.toHaveProperty("download_url");
    }
  });

  test("a call reads the object, fetching download_url through safeFetch", async () => {
    const { body } = await send(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "set-logo",
          arguments: { logo: { download_url: "https://127.0.0.1/file", file_id: "file_1" } },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "openai-mcp" },
          },
        },
      },
      { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call", "Mcp-Name": "set-logo" },
    );
    // Read as OpenAI's object, and refused by safeFetch: a private address.
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/could not be fetched from 127.0.0.1/);
  });
});

describe("resources (MCP Apps UI, #1506)", () => {
  const CARD = "ui://shop/card.html";
  const BUILD = "ui://site/build.html";
  let thrown = false;
  const withResources = new App({
    kernel: kernelWith({
      ...REMOTE,
      resources: {
        [CARD]: {
          name: "card",
          title: "Card",
          description: "A product card",
          mimeType: "text/html;profile=mcp-app",
          _meta: { ui: { prefersBorder: true } },
          ttlMs: 3_600_000,
          cacheScope: "public",
          read: "<main>card</main>",
        },
        [BUILD]: {
          name: "build",
          mimeType: "text/html;profile=mcp-app",
          // The grant and the request: a document per organization.
          _meta: (principal: any, req: HttpRequest<any, any>) => ({
            ui: { csp: { connectDomains: [new URL(req.rawRequest.url).origin] } },
            org: principal.user.orgId,
          }),
          read: (principal: any) => {
            if (thrown) throw new Error("kaput");
            return `<main>${principal.user.orgId} via ${principal.via}</main>`;
          },
        },
      },
    }),
  });

  const send = (target: App, body: unknown, headers: Record<string, string>, key: string | null = "tk_mcp_alice") =>
    target.fetch(
      new Request("https://shop.test/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    ) as Promise<Response>;

  const modernTo = (target: App, method: string, params: Record<string, unknown> = {}, key?: string | null) =>
    send(
      target,
      {
        jsonrpc: "2.0",
        id: nextId++,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      {
        "MCP-Protocol-Version": MODERN,
        "Mcp-Method": method,
        ...(typeof params.uri === "string" ? { "Mcp-Name": params.uri } : {}),
      },
      key,
    );

  async function legacySession(target: App, key = "tk_mcp_alice") {
    const res = await send(
      target,
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      },
      {},
      key,
    );
    const body: any = await res.json();
    const session = res.headers.get("Mcp-Session-Id")!;
    const call = async (method: string, params?: Record<string, unknown>) =>
      (await (
        await send(target, { jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) }, {
          "Mcp-Session-Id": session,
        }, key)
      ).json()) as any;
    return { capabilities: body.result.capabilities, call };
  }

  beforeEach(() => {
    thrown = false;
  });

  test("declared, the resources capability is in initialize and server/discover", async () => {
    expect((await legacySession(withResources)).capabilities).toEqual({ tools: { listChanged: false }, resources: {} });
    const discover: any = await (await modernTo(withResources, "server/discover")).json();
    expect(discover.result.capabilities).toEqual({ tools: {}, resources: {} });
  });

  test("not declared, neither the capability nor the methods (as before)", async () => {
    const { capabilities, call } = await legacySession(app);
    expect(capabilities).toEqual({ tools: { listChanged: false } });
    expect((await call("resources/list")).error.code).toBe(-32601);
    expect((await call("resources/read", { uri: CARD })).error.code).toBe(-32601);
    const discover: any = await (await modernTo(app, "server/discover")).json();
    expect(discover.result.capabilities).toEqual({ tools: {} });
    const read = await modernTo(app, "resources/read", { uri: CARD });
    expect(read.status).toBe(404);
    expect(((await read.json()) as any).error.code).toBe(-32601);
  });

  test("a legacy client lists and reads them, _meta and read as functions of the grant", async () => {
    const { call } = await legacySession(withResources);
    const list = await call("resources/list");
    expect(list.result).toEqual({
      resources: [
        {
          uri: CARD,
          name: "card",
          title: "Card",
          description: "A product card",
          mimeType: "text/html;profile=mcp-app",
          _meta: { ui: { prefersBorder: true } },
        },
        {
          uri: BUILD,
          name: "build",
          mimeType: "text/html;profile=mcp-app",
          _meta: { ui: { csp: { connectDomains: ["https://shop.test"] } }, org: "org_alice" },
        },
      ],
    });
    expect((await call("resources/templates/list")).result).toEqual({ resourceTemplates: [] });
    expect((await call("resources/read", { uri: CARD })).result).toEqual({
      contents: [
        { uri: CARD, mimeType: "text/html;profile=mcp-app", text: "<main>card</main>", _meta: { ui: { prefersBorder: true } } },
      ],
    });
    // Bob's grant reads Bob's organization's document.
    const bob = await legacySession(withResources, "tk_mcp_reader");
    expect((await bob.call("resources/read", { uri: BUILD })).result.contents[0]).toMatchObject({
      text: "<main>org_bob via api-key</main>",
      _meta: { org: "org_bob" },
    });
    const missing = await call("resources/read", { uri: "ui://shop/nope.html" });
    expect(missing.error).toEqual({ code: -32002, message: "Resource not found", data: { uri: "ui://shop/nope.html" } });
  });

  test("a modern client gets ttlMs and cacheScope, the resource's own on a read", async () => {
    const list: any = await (await modernTo(withResources, "resources/list")).json();
    expect(list.result).toMatchObject({ resultType: "complete", ttlMs: 60_000, cacheScope: "private" });
    expect(list.result.resources.map((r: any) => r.uri)).toEqual([CARD, BUILD]);
    const templates: any = await (await modernTo(withResources, "resources/templates/list")).json();
    expect(templates.result).toMatchObject({ resourceTemplates: [], ttlMs: 60_000, cacheScope: "private" });

    const card: any = await (await modernTo(withResources, "resources/read", { uri: CARD })).json();
    expect(card.result).toMatchObject({
      resultType: "complete",
      contents: [{ uri: CARD, text: "<main>card</main>" }],
      ttlMs: 3_600_000,
      cacheScope: "public",
    });
    const build: any = await (await modernTo(withResources, "resources/read", { uri: BUILD })).json();
    expect(build.result).toMatchObject({ contents: [{ text: "<main>org_alice via api-key</main>" }], ttlMs: 60_000, cacheScope: "private" });
  });

  test("a modern read needs its Mcp-Name; an unauthenticated read is refused", async () => {
    const mismatched = await send(
      withResources,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: CARD, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN } },
      },
      { "MCP-Protocol-Version": MODERN, "Mcp-Method": "resources/read", "Mcp-Name": BUILD },
    );
    expect(mismatched.status).toBe(400);
    expect(((await mismatched.json()) as any).error.code).toBe(-32020);

    const anonymous = await modernTo(withResources, "resources/read", { uri: CARD }, null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("WWW-Authenticate")).toContain("Bearer");
  });

  test("a read that fails is an internal error, and onCall hears of no read", async () => {
    thrown = true;
    const res = await modernTo(withResources, "resources/read", { uri: BUILD });
    expect(res.status).toBe(500);
    expect(((await res.json()) as any).error).toMatchObject({ code: -32603, message: "Internal error." });
    expect(console.error).toHaveBeenCalledWith(
      `[gemi/mcp] route.mcp.remote: resource "${BUILD}" failed:`,
      expect.any(Error),
    );
    thrown = false;
    await modernTo(withResources, "resources/read", { uri: CARD });
    await modernTo(withResources, "resources/list");
    expect(audited).toEqual([]);
  });

  test("the boot refuses a malformed resource", async () => {
    const boot = (resources: unknown) =>
      new App({ kernel: kernelWith({ ...REMOTE, resources }) }).waitForBoot();
    const ok = { name: "card", mimeType: "text/html", read: "<main/>" };
    await expect(boot([ok])).rejects.toThrow(/must be an object of resources/);
    await expect(boot({ "card.html": ok })).rejects.toThrow(/the key must be a URI/);
    await expect(boot({ [CARD]: { ...ok, read: undefined } })).rejects.toThrow(/needs a read/);
    await expect(boot({ [CARD]: { ...ok, name: "" } })).rejects.toThrow(/needs a name/);
    await expect(boot({ [CARD]: { ...ok, mimeType: undefined } })).rejects.toThrow(/needs a mimeType/);
    await expect(boot({ [CARD]: { ...ok, ttlMs: -1 } })).rejects.toThrow(/ttlMs must be/);
    await expect(boot({ [CARD]: { ...ok, cacheScope: "shared" } })).rejects.toThrow(/cacheScope must be/);
    await expect(boot({ [CARD]: { ...ok, _meta: "x" } })).rejects.toThrow(/_meta must be/);
  });
});
