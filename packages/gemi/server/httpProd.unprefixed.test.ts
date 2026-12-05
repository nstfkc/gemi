import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createElement } from "react";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { App } from "../app/App";
import { createRoot } from "../client/createRoot";
import { ApiRouter } from "../http/ApiRouter";
import { RequestBreakerError } from "../http/Error";
import type { HttpRequest } from "../http/HttpRequest";
import { McpEndpoint } from "../http/McpEndpoint";
import { Middleware } from "../http/Middleware";
import { ViewRouter } from "../http/ViewRouter";
import { Kernel } from "../kernel";

/**
 * A path an `unprefixedRouter` declares is an api path for the server's
 * last-resort 500 and for a global middleware's break too (#1434): the JSON
 * an `/api` path answers, not the HTML page. Through `httpProd` and a real
 * `Bun.serve`, on the hosts of a domain group.
 */

class Gated extends RequestBreakerError {
  constructor() {
    super("gated");
    this.payload = {
      api: { status: 403, data: { error: "gated" } },
      view: { status: 403, error: { message: "gated" } },
    };
  }
}

/** Breaks on `x-gate: closed`, throws on `x-gate: explode`. */
class Gate extends Middleware {
  run() {
    const gate = this.req.headers.get("x-gate");
    if (gate === "closed") throw new Gated();
    if (gate === "explode") throw new Error("the gate's store is down");
  }
}

class ShopMcp extends McpEndpoint<{ shop: string }> {
  caller = "anonymous" as const;
  context(req: HttpRequest<any, any>) {
    // Reads a switch from the database, which is down.
    if (req.headers.get("x-db") === "down") throw new Error("connection refused");
    return { shop: req.domain?.params.shop ?? "" };
  }
  tools = {};
}

const searchDown = () => {
  throw new Error("the search index is down");
};

/** The shop group's routes outside `/api`. */
class ShopRootApi extends ApiRouter {
  routes = {
    "/mcp": this.mcp(ShopMcp),
    "/search": this.get(searchDown),
  };
}

/** The same routes under `/api`, to compare with. */
class ShopApi extends ApiRouter {
  routes = {
    "/ucp/mcp": this.mcp(ShopMcp),
    "/search": this.get(searchDown),
  };
}

class AppKernel extends Kernel {
  config = {
    middleware: { aliases: { gate: Gate }, global: ["gate"] },
    route: {
      api: { rootRouter: class extends ApiRouter {} },
      view: {
        root: createRoot(() => createElement("div")),
        rootRouter: class extends ViewRouter {},
      },
      domains: {
        root: "localhost",
        groups: [
          {
            subdomain: ":shop",
            exists: async () => true,
            api: { rootRouter: ShopApi, unprefixedRouter: ShopRootApi },
          },
        ],
      },
    },
  };
}

let projectDir: string;
let app: App;
let server: { port: number; stop: (force?: boolean) => unknown };
const savedEnv = { ...process.env };

beforeAll(async () => {
  projectDir = await mkdtemp(join(tmpdir(), "gemi-unprefixed-500-"));
  const dist = join(projectDir, "dist");
  await mkdir(join(dist, "client/.vite"), { recursive: true });
  await mkdir(join(dist, "server/.vite"), { recursive: true });
  await writeFile(join(dist, "client/.vite/manifest.json"), "{}");
  app = new App({ kernel: AppKernel });
  const serverManifest: Record<string, { file: string }> = {};
  for (const [i, view] of ["404", ...app.getFlatComponentTree()].entries()) {
    serverManifest[`app/views/${view}.tsx`] = { file: `view-${i}.js` };
    await writeFile(join(dist, `server/view-${i}.js`), "export default function View() { return null; }\n");
  }
  await writeFile(join(dist, "server/.vite/manifest.json"), JSON.stringify(serverManifest));
  vi.doMock(join(dist, "server/.vite/manifest.json"), () => serverManifest);

  process.env.GEMI_PROJECT_DIR = relative(process.cwd(), projectDir);
  process.env.PORT = "0";
  process.env.SECRET ??= "test-secret";
  delete process.env.GEMI_TRUST_PROXY;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  const { httpProd } = await import("./httpProd");
  server = (await httpProd(app, (req, next) => next(req))) as any;
});

afterAll(async () => {
  server?.stop(true);
  process.env = savedEnv;
  vi.restoreAllMocks();
  await rm(projectDir, { recursive: true, force: true });
});

function send(host: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return fetch(`http://localhost:${server.port}${path}`, {
    method: init.method ?? "GET",
    body: init.body,
    headers: { host: `${host}:${server.port}`, ...init.headers },
  });
}

const mcpPing = (path: string, headers: Record<string, string> = {}) =>
  send("acme.localhost", path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });

async function shape(res: Response) {
  return { status: res.status, type: res.headers.get("content-type"), body: await res.text() };
}

describe("the last-resort 500 on a declared unprefixed path", () => {
  test("a throw in McpEndpoint context(req) on POST /mcp answers the JSON 500 of its /api twin", async () => {
    const twin = await shape(await mcpPing("/api/ucp/mcp", { "x-db": "down" }));
    expect(twin.status).toBe(500);
    expect(twin.type).toContain("application/json");

    const res = await shape(await mcpPing("/mcp", { "x-db": "down" }));
    expect(res).toEqual(twin);
    expect(res.body).not.toContain("connection refused");
  });

  test("a controller throw on GET /search answers the JSON 500 of its /api twin", async () => {
    const twin = await shape(await send("acme.localhost", "/api/search"));
    expect(twin.status).toBe(500);
    expect(twin.type).toContain("application/json");

    const res = await shape(await send("acme.localhost", "/search"));
    expect(res).toEqual(twin);
  });

  test("a global middleware that throws answers JSON there, and HTML on a page", async () => {
    const twin = await shape(await send("acme.localhost", "/api/search", { headers: { "x-gate": "explode" } }));
    const res = await shape(await send("acme.localhost", "/search", { headers: { "x-gate": "explode" } }));
    expect(res.status).toBe(500);
    expect(res).toEqual(twin);

    const page = await send("acme.localhost", "/about", { headers: { "x-gate": "explode" } });
    expect(page.status).toBe(500);
    expect(page.headers.get("content-type")).toContain("text/html");
  });
});

describe("a global middleware's break on a declared unprefixed path", () => {
  test("answers its api payload, as under /api", async () => {
    const twin = await shape(await send("acme.localhost", "/api/search", { headers: { "x-gate": "closed" } }));
    expect(twin.status).toBe(403);
    expect(JSON.parse(twin.body)).toEqual({ error: "gated" });

    for (const [method, path] of [
      ["GET", "/search"],
      ["POST", "/mcp"],
      // Any method: the path is the api's.
      ["DELETE", "/search"],
    ]) {
      const res = await shape(await send("acme.localhost", path, { method, headers: { "x-gate": "closed" } }));
      expect(res, `${method} ${path}`).toEqual(twin);
    }
  });
});

describe("paths no unprefixedRouter declares", () => {
  test("stay pages: a break answers the view payload, not the api's", async () => {
    for (const [host, path] of [
      ["acme.localhost", "/about"],
      ["acme.localhost", "/search/more"],
      // The root group declares no unprefixed routes.
      ["localhost", "/search"],
      ["localhost", "/mcp"],
    ]) {
      const res = await send(host, path, { headers: { "x-gate": "closed" } });
      expect(res.status, `${host}${path}`).toBe(403);
      expect(res.headers.get("content-type") ?? "", `${host}${path}`).not.toContain("application/json");
    }
  });

  test("and the root group's last-resort 500 is the HTML page", async () => {
    const res = await send("localhost", "/search", { headers: { "x-gate": "explode" } });
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("text/html");
  });
});
