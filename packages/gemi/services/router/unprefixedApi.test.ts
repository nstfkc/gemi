import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

process.env.SECRET ??= "unprefixed-api-test-secret";

import { App } from "../../app/App";
import { createRoot } from "../../client/createRoot";
import { ApiRouter } from "../../http/ApiRouter";
import { HttpRequest } from "../../http/HttpRequest";
import { McpEndpoint } from "../../http/McpEndpoint";
import { Middleware } from "../../http/Middleware";
import { clientIp, RateLimitMiddleware } from "../../http/RateLimitMiddleware";
import { ViewRouter } from "../../http/ViewRouter";
import { Kernel } from "../../kernel";
import { ApiRouteDispatcher } from "./ApiRouteDispatcher";

/**
 * `api.unprefixedRouter` (#1426): a host group's method-scoped routes at their
 * own path, outside `/api`. The case it is for: a zone apex answering
 * `POST /mcp` and `GET /search` at the root, with `GET /mcp` a 405 and the
 * same per-method middleware an api route has, beside its own views.
 */

const ran: string[] = [];
const failed: string[] = [];

class Trace extends Middleware {
  run(label: string) {
    ran.push(label);
    return {};
  }
}

// Keyed by address and route, as an app keys its own `rate-limit-ip`.
const ipLimit = RateLimitMiddleware.configure({
  key: (req: HttpRequest<any, any>) => `${clientIp(req)}:${req.routePath ?? "*"}`,
});

class ZoneMcp extends McpEndpoint<{ zone: string }> {
  caller = "anonymous" as const;
  context() {
    return { zone: "home" };
  }
  tools = {
    search: this.tool({
      description: "Searches.",
      inputSchema: { type: "object" },
      rateLimit: "GET /search",
      run: (_args, { req }) => ({ routePath: req.routePath }),
    }),
  };
}

class ZoneApi extends ApiRouter {
  routes = {
    "/who": this.get(() => ({ api: "prefixed" })),
    "/mcp": this.mcp(ZoneMcp),
    "/orders": this.post(() => ({ created: true })),
  };
}

class ZoneRootApi extends ApiRouter {
  routes = {
    "/mcp": this.mcp(ZoneMcp).middleware(["trace:mcp"]),
    "/search": this.get((req = new HttpRequest()) => ({
      results: [],
      q: req.search.get("q"),
      routePath: req.routePath,
      group: req.domain?.group,
    })).middleware(["trace:search", "rate-limit-ip:2"]),
    "/boom": this.post(() => {
      throw new Error("the search index is down");
    }),
  };
}

class ZoneViews extends ViewRouter {
  routes = {
    "/": this.view("ZoneHome", () => ({ ZoneHome: {} })),
    "/about": this.view("ZoneAbout", () => ({ ZoneAbout: {} })),
  };
}

class RootApi extends ApiRouter {
  routes = {
    "/who": this.get(() => ({ api: "root" })),
    "/orders": this.post(() => ({ created: true })),
  };
}

class RootUnprefixedApi extends ApiRouter {
  routes = {
    "/healthz": this.get(() => ({ ok: true })),
  };
}

class TenantApi extends ApiRouter {
  routes = {
    "/who": this.get(() => ({ api: "tenant" })),
  };
}

class AppKernel extends Kernel {
  config = {
    middleware: { aliases: { trace: Trace, "rate-limit-ip": ipLimit } },
    route: {
      api: { rootRouter: RootApi, unprefixedRouter: RootUnprefixedApi },
      view: {
        root: createRoot(() => createElement("div")),
        rootRouter: class extends ViewRouter {},
      },
      domains: {
        root: "gemi.dev",
        groups: [
          { subdomain: "tenant", api: { rootRouter: TenantApi } },
          { subdomain: "shared" },
          {
            name: "zone-home",
            api: {
              rootRouter: ZoneApi,
              unprefixedRouter: ZoneRootApi,
              onRequestFail: (_req: HttpRequest, error: Error) => {
                failed.push(error.message);
              },
            },
            view: { rootRouter: ZoneViews },
          },
        ],
        custom: {
          group: "tenant",
          resolve: (host: string) => (host === "zone.test" ? { group: "zone-home", params: {} } : null),
        },
      },
    },
  };
}

const app = new App({ kernel: AppKernel });

const fetchApp = (url: string, init?: RequestInit) => app.fetch(new Request(url, init)) as Promise<Response>;

const rpc = (body: unknown) =>
  fetchApp("https://zone.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  ran.length = 0;
  failed.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a group's unprefixedRouter", () => {
  test("answers POST /mcp at the root, through the route's middleware", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: {} } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.structuredContent).toEqual({ routePath: "/mcp" });
    expect(ran).toEqual(["mcp"]);
  });

  test("answers GET /mcp with 405", async () => {
    const res = await fetchApp("https://zone.test/mcp");
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });

  test.each(["PUT", "PATCH"])("answers %s /mcp with 405, Allow: POST (#1453)", async (method) => {
    const res = await fetchApp("https://zone.test/mcp", { method });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });

  test("answers GET /search at the root, with its query, route path and host group", async () => {
    const res = await fetchApp("https://zone.test/search?q=shoes");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [], q: "shoes", routePath: "/search", group: "zone-home" });
    expect(ran).toEqual(["search"]);
  });

  test("runs the route's per-method middleware, a rate limit included", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await fetchApp("https://zone.test/search", { headers: { "x-forwarded-for": "198.51.100.9" } })).status);
    }
    expect(statuses).toEqual([200, 200, 429]);
  });

  test("answers 405 with Allow for a method its path does not declare", async () => {
    const res = await fetchApp("https://zone.test/search", { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
    expect(ran).toEqual([]);
  });

  test("answers HEAD on a GET route with the GET route's status and headers, and no body", async () => {
    const res = await fetchApp("https://zone.test/search?q=shoes", {
      method: "HEAD",
      headers: { "x-forwarded-for": "198.51.100.11" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(await res.text()).toBe("");
    // GET's middleware ran, as for GET.
    expect(ran).toEqual(["search"]);
  });

  test("answers HEAD on a path with no GET with 405", async () => {
    const res = await fetchApp("https://zone.test/boom", { method: "HEAD" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });

  test("hands a handler's throw to the group api's onRequestFail", async () => {
    await expect(fetchApp("https://zone.test/boom", { method: "POST" })).rejects.toThrow("the search index is down");
    expect(failed).toEqual(["the search index is down"]);
  });

  test("leaves every other path to the group's views", async () => {
    const res = await fetchApp("https://zone.test/about.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/x-ndjson");
  });

  test("leaves the group's /api where it was, and is not served under it", async () => {
    expect(await (await fetchApp("https://zone.test/api/who")).json()).toEqual({ api: "prefixed" });
    expect((await fetchApp("https://zone.test/api/search")).status).toBe(404);
  });

  test("lets a tool spend a root route's rate limit as its twin", async () => {
    const ip = { "x-forwarded-for": "198.51.100.10" };
    for (let i = 0; i < 2; i++) {
      expect((await fetchApp("https://zone.test/search", { headers: ip })).status).toBe(200);
    }
    const res = await fetchApp("https://zone.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...ip },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: {} } }),
    });
    expect(res.status).toBe(429);
  });
});

describe.each([
  ["the root api", "https://gemi.dev"],
  ["a group's api", "https://zone.test"],
])("%s under /api (#1447)", (_name, origin) => {
  test("answers HEAD on a GET route with the GET route's status and headers, and no body", async () => {
    const res = await fetchApp(`${origin}/api/who`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(await res.text()).toBe("");
  });

  test("answers 405 with Allow for a method its path does not declare", async () => {
    const res = await fetchApp(`${origin}/api/who`, { method: "PUT" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
  });

  test("answers HEAD on a POST-only path with 405, Allow: POST", async () => {
    const res = await fetchApp(`${origin}/api/orders`, { method: "HEAD" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });

  test("keeps 404 for a path with no route", async () => {
    expect((await fetchApp(`${origin}/api/does-not-exist`)).status).toBe(404);
    expect((await fetchApp(`${origin}/api/does-not-exist`, { method: "HEAD" })).status).toBe(404);
    expect((await fetchApp(`${origin}/api/does-not-exist`, { method: "PUT" })).status).toBe(404);
  });
});

describe("an McpEndpoint under /api (#1447)", () => {
  test("answers HEAD as it answers GET: 405, Allow: POST", async () => {
    const res = await fetchApp("https://zone.test/api/mcp", { method: "HEAD" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });

  test.each(["PUT", "PATCH"])("answers %s with the 405 GET gets: Allow: POST (#1453)", async (method) => {
    const res = await fetchApp("https://zone.test/api/mcp", { method });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });
});

describe("the root api's unprefixedRouter", () => {
  test("is served on the root and on a group that shares the root api", async () => {
    expect(await (await fetchApp("https://gemi.dev/healthz")).json()).toEqual({ ok: true });
    expect(await (await fetchApp("https://shared.gemi.dev/healthz")).json()).toEqual({ ok: true });
  });

  test("is not inherited by a group with an api of its own", async () => {
    const res = await fetchApp("https://tenant.gemi.dev/healthz.json");
    expect(res.headers.get("Content-Type")).toContain("application/x-ndjson");
    const page = await fetchApp("https://tenant.gemi.dev/healthz");
    expect(page instanceof Response && page.headers.get("Content-Type") === "application/json").toBe(false);
  });
});

describe("paths it cannot serve", () => {
  test.each(["/api/mcp", "/api", "/assets/x.js", "/__gemi__/x"])("%s fails the boot", (path) => {
    class Bad extends ApiRouter {
      routes = { [path]: this.get(() => ({})) };
    }
    expect(() => new ApiRouteDispatcher({ rootRouter: class extends ApiRouter {}, unprefixedRouter: Bad })).toThrow(
      "cannot be served outside /api",
    );
  });
});
