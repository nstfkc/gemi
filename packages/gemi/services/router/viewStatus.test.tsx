import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { App } from "../../app/App";
import { createRoot } from "../../client/createRoot";
import { Head } from "../../client/Head";
import type { RootLayoutProps } from "../../client/htmlAttributes";
import { isRoutePayloadResponse } from "../../client/helpers/readRoutePayload";
import { ApiRouter } from "../../http/ApiRouter";
import { InsufficientPermissionsError } from "../../http/errors";
import type { HttpRequest } from "../../http/HttpRequest";
import { ViewRouter } from "../../http/ViewRouter";
import { Kernel } from "../../kernel";

/**
 * A view route's loader names its page's status and headers (#1456): the
 * route's own view renders with the loader's data, under that status, on a
 * page load and on a client navigation's `.json` alike.
 */

process.env.SECRET ??= "view-status-test-secret";

const Layout = (props: RootLayoutProps) => (
  <html {...props.htmlAttributes}>
    <Head />
    <body>{props.children}</body>
  </html>
);

const Search = (props: { message: string }) => (
  <p id="search">{props.message}</p>
);
const NotFound = () => <p id="nf">not found</p>;
const Static = () => <p id="static">static</p>;

const views: Record<string, any> = { "404": NotFound, Search, Static };

let thrown: unknown = null;

class RootViewRouter extends ViewRouter {
  routes = {
    "/search": this.view("Search", (req: HttpRequest) => {
      const status = Number(
        new URL(req.rawRequest.url).searchParams.get("status") ?? "0",
      );
      if (status) {
        req.ctx().setStatus(status, {
          "Retry-After": "30",
          "X-Robots-Tag": "noindex",
        });
      }
      return { message: status ? `busy ${status}` : "results" };
    }),
    "/cached": this.view("Search", (req: HttpRequest) => {
      req.ctx().setHeaders("Cache-Control", "public, max-age=5");
      req.ctx().setStatus(503);
      return { message: "down" };
    }),
    "/refused": this.view("Search", (req: HttpRequest) => {
      req.ctx().setStatus(429);
      throw new InsufficientPermissionsError();
    }),
    "/bad": this.view("Search", (req: HttpRequest) => {
      try {
        const header = new URL(req.rawRequest.url).searchParams.get("header");
        if (header) {
          req.ctx().setStatus(429, { [header]: "x" });
        } else {
          req
            .ctx()
            .setStatus(
              Number(new URL(req.rawRequest.url).searchParams.get("status")),
            );
        }
      } catch (err) {
        thrown = err;
      }
      return { message: "ok" };
    }),
    "/static": this.view("Static", (req: HttpRequest) => {
      req.ctx().setStatus(503, { "Retry-After": "60" });
      return {};
    }).static({ cacheControl: "public, max-age=600" }),
  };
}

class AppKernel extends Kernel {
  config = {
    route: {
      api: { rootRouter: class extends ApiRouter {} },
      view: { root: createRoot(Layout), rootRouter: RootViewRouter },
    },
  };
}

const app = new App({ kernel: AppKernel });

function renderParams() {
  return {
    getStyles: vi.fn(async () => []),
    viewImportMap: views,
    viewModules: Object.fromEntries(
      Object.entries(views).map(([k, v]) => [k, { default: v }]),
    ),
    loaders: "{}",
    cssManifest: {},
    ogMap: {},
    clientEntry: {
      module: "/assets/client.js",
      preload: ["/assets/client.js"],
    },
    modulePreloadManifest: {},
  };
}

async function visit(path: string) {
  const answer = await app.fetch(new Request(`http://localhost${path}`));
  return typeof answer === "function"
    ? ((await (answer as any)(renderParams())) as Response)
    : (answer as Response);
}

const envelope = async (res: Response) =>
  JSON.parse((await res.text()).split("\n")[0]);

beforeEach(() => {
  thrown = null;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a loader's status (#1456)", () => {
  test.each([429, 503, 410])(
    "a page load renders the route's view under %i",
    async (status) => {
      const res = await visit(`/search?status=${status}`);
      expect(res.status).toBe(status);
      expect(res.headers.get("Retry-After")).toBe("30");
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Content-Type")).toContain("text/html");
      const body = await res.text();
      expect(body).toContain(`<p id="search">busy ${status}</p>`);
      expect(body).not.toContain('id="nf"');
    },
  );

  test("a client navigation gets the route's payload under the same status", async () => {
    const res = await visit("/search.json?status=429");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    // The client router renders it: the envelope is the route's, not a 404.
    expect(isRoutePayloadResponse(res)).toBe(true);
    const env = await envelope(res);
    expect(env.is404).toBe(false);
    expect(env.data["/search"].Search.message).toBe("busy 429");
  });

  test("a route naming no status answers 200, its caching untouched", async () => {
    const page = await visit("/search");
    expect(page.status).toBe(200);
    expect(page.headers.get("Retry-After")).toBeNull();
    expect(page.headers.get("Cache-Control")).not.toBe("no-store");
    expect(await page.text()).toContain('<p id="search">results</p>');
    expect((await visit("/search.json")).status).toBe(200);
  });

  test("a Cache-Control the loader set is kept", async () => {
    const res = await visit("/cached");
    expect(res.status).toBe(503);
    // Lowered to private for gemi's own cookies, never replaced by no-store.
    expect(res.headers.get("Cache-Control")).toContain("max-age=5");
  });

  test("a refusal still renders the 404 view under its own status", async () => {
    const page = await visit("/refused");
    expect(page.status).toBe(403);
    expect(await page.text()).toContain('id="nf"');
    const json = await visit("/refused.json");
    expect(json.status).toBe(403);
    expect((await envelope(json)).is404).toBe(true);
  });

  test("a static view answers the status and is not cached", async () => {
    const res = await visit("/static");
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.text()).toContain('id="static"');
  });

  test.each([
    ["a redirect", "status=302"],
    ["a status with no body", "status=204"],
    ["a 1xx", "status=101"],
    ["no status", "status=abc"],
    ["Transfer-Encoding", "header=Transfer-Encoding"],
    ["Content-Length", "header=content-length"],
    ["Connection", "header=Connection"],
    ["Set-Cookie", "header=Set-Cookie"],
    ["Location", "header=Location"],
  ])("refuses %s with a TypeError and changes nothing", async (_, query) => {
    const res = await visit(`/bad?${query}`);
    expect(thrown).toBeInstanceOf(TypeError);
    expect(res.status).toBe(200);
  });
});
