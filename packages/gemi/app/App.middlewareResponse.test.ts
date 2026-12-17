import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

import { App } from "./App";
import { createRoot } from "../client/createRoot";
import { ApiRouter } from "../http/ApiRouter";
import { RespondWith } from "../http/Error";
import { NotFoundError } from "../http/errors";
import { Middleware, type MiddlewareResult } from "../http/Middleware";
import { ViewRouter } from "../http/ViewRouter";
import { Kernel } from "../kernel";

process.env.SECRET ??= "test-secret";

/**
 * A middleware that returns a `Response` answers the request with it as is,
 * whatever its status (#1481): a 404 page of its own is not replaced by the
 * app's `404` view, and the route and the rest of the chain do not run.
 */

const ran: string[] = [];
const handled: string[] = [];

const PAGE = "<!doctype html><title>No preview</title><p>This preview has expired.</p>";

/** The preview middleware #1481 was filed for. */
class Preview extends Middleware {
  run(): MiddlewareResult {
    ran.push("preview");
    const mode = this.req.headers.get("x-preview");
    this.req.ctx().setHeaders("X-From-Context", "preview");
    if (mode === "missing") {
      return new Response(PAGE, {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8", "X-Robots-Tag": "noindex" },
      });
    }
    if (mode === "moved") {
      return Response.redirect("http://gemi.dev/elsewhere", 301);
    }
    if (mode === "teapot") {
      return new Response("short and stout", { status: 418 });
    }
    if (mode === "thrown") {
      throw new RespondWith(new Response("thrown", { status: 410 }));
    }
    if (mode === "refuse") {
      throw new NotFoundError();
    }
    return { preview: false };
  }
}

class After extends Middleware {
  run() {
    ran.push("after");
  }
}

class Cors extends Middleware {
  static override runsOnRefusal = true;
  run() {
    ran.push("cors");
    this.req.ctx().setHeaders("Access-Control-Allow-Origin", "*");
  }
}

class RootApiRouter extends ApiRouter {
  routes = {
    "/doc": this.get(() => {
      handled.push("/api/doc");
      return { ok: true };
    }).middleware(["preview", "after", "cors"]),
  };
}

class RootViewRouter extends ViewRouter {
  middlewares = ["preview", "after", "cors"];
  routes = {
    "/doc": this.view("Doc", () => {
      handled.push("/doc");
      return {};
    }),
  };
}

const route = {
  api: { rootRouter: RootApiRouter },
  view: {
    root: createRoot(() => createElement("div")),
    rootRouter: RootViewRouter,
  },
};

function appWith(global: string[] = []) {
  class TestKernel extends Kernel {
    config = {
      middleware: {
        aliases: { preview: Preview, after: After, cors: Cors },
        global,
      },
      route,
    };
  }
  return new App({ kernel: TestKernel });
}

const app = appWith();

function get(path: string, preview?: string, target = app) {
  return target.fetch(
    new Request(`http://gemi.dev${path}`, preview ? { headers: { "x-preview": preview } } : {}),
  );
}

beforeEach(() => {
  ran.length = 0;
  handled.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a middleware that returns a Response, on a view route", () => {
  test("a 404 answers with the middleware's own page, not the app's 404 view", async () => {
    const res = (await get("/doc", "missing")) as Response;

    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(PAGE);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(handled).toEqual([]);
  });

  test("the rest of the chain is skipped, except runsOnRefusal middleware", async () => {
    const res = (await get("/doc", "missing")) as Response;

    expect(ran).toEqual(["preview", "cors"]);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("X-From-Context")).toBe("preview");
  });

  test("a redirect goes out as is", async () => {
    const res = (await get("/doc", "moved")) as Response;

    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe("http://gemi.dev/elsewhere");
    expect(handled).toEqual([]);
  });

  test("any other status goes out as is", async () => {
    const res = (await get("/doc", "teapot")) as Response;

    expect(res.status).toBe(418);
    expect(await res.text()).toBe("short and stout");
  });

  test("a thrown RespondWith does the same", async () => {
    const res = (await get("/doc", "thrown")) as Response;

    expect(res.status).toBe(410);
    expect(await res.text()).toBe("thrown");
  });

  test("a .json navigation is told to load the page in full", async () => {
    const res = (await get("/doc.json?x=1", "missing")) as Response;

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: {},
      directive: { kind: "Redirect", path: "http://gemi.dev/doc?x=1" },
    });
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(handled).toEqual([]);
  });
});

describe("a middleware that returns a Response, on an api route", () => {
  test("a 404 goes out as is", async () => {
    const res = (await get("/api/doc", "missing")) as Response;

    expect(res.status).toBe(404);
    expect(await res.text()).toBe(PAGE);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(ran).toEqual(["preview", "cors"]);
    expect(handled).toEqual([]);
  });

  test("a redirect goes out as is", async () => {
    const res = (await get("/api/doc", "moved")) as Response;

    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe("http://gemi.dev/elsewhere");
  });
});

describe("a global middleware that returns a Response", () => {
  const globalApp = appWith(["preview"]);

  test("answers a page with it", async () => {
    const res = (await get("/doc", "missing", globalApp)) as Response;

    expect(res.status).toBe(404);
    expect(await res.text()).toBe(PAGE);
    expect(handled).toEqual([]);
  });

  test("answers an api request with it", async () => {
    const res = (await get("/api/doc", "teapot", globalApp)) as Response;

    expect(res.status).toBe(418);
    expect(handled).toEqual([]);
  });
});

describe("the existing paths are unchanged", () => {
  test("a middleware that returns an object lets the request through", async () => {
    const res = (await get("/api/doc")) as Response;

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(ran).toEqual(["preview", "after", "cors"]);
    expect(handled).toEqual(["/api/doc"]);
  });

  test("a view route goes on to render", async () => {
    const render = await get("/doc");

    expect(typeof render).toBe("function");
    expect(handled).toEqual(["/doc"]);
  });

  test("a thrown 404 breaker on a view route still becomes the app's 404 view", async () => {
    const render = await get("/doc", "refuse");

    // The document renderer, not a bare Response with the breaker's message.
    expect(typeof render).toBe("function");
    expect(handled).toEqual([]);
  });

  test("a thrown breaker on an api route still answers its JSON payload", async () => {
    const res = (await get("/api/doc", "refuse")) as Response;

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { kind: "not_found", message: "Not found", status: 404 },
    });
    expect(ran).toEqual(["preview", "cors"]);
  });
});
