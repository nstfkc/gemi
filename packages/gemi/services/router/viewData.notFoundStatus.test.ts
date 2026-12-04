import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

import { App } from "../../app/App";
import { createRoot } from "../../client/createRoot";
import { ApiRouter } from "../../http/ApiRouter";
import { ViewRouter } from "../../http/ViewRouter";
import { Kernel } from "../../kernel";

/**
 * A `.json` view-data request carries the status its page load would (#1427).
 *
 * `GET /does-not-exist` answers 404, and `GET /does-not-exist.json` answered
 * 200 with the not-found view's data. Anything that probes a `.json` path (an
 * agent looking for `/.well-known/<x>.json`) read the 200 as "there is
 * something here". The envelope still says `is404`, and the client router
 * reads an NDJSON body whatever its status.
 */

process.env.SECRET ??= "view-data-not-found-status-test-secret";

class RootViews extends ViewRouter {
  routes = {
    "/": this.view("Home", () => ({ Home: {} })),
  };
}

class ShopViews extends ViewRouter {
  routes = {
    "/": this.view("ShopHome", () => ({ ShopHome: {} })),
  };
}

class AppKernel extends Kernel {
  config = {
    route: {
      api: { rootRouter: class extends ApiRouter {} },
      view: {
        root: createRoot(() => createElement("div")),
        rootRouter: RootViews,
      },
      domains: {
        root: "gemi.dev",
        groups: [{ subdomain: "shop", view: { rootRouter: ShopViews } }],
      },
    },
  };
}

const app = new App({ kernel: AppKernel });

const get = (url: string) => app.fetch(new Request(url)) as Promise<Response>;

const envelope = async (res: Response) => JSON.parse((await res.text()).split("\n")[0]);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each([
  ["the root routers", "http://gemi.dev"],
  ["a route.domains group", "http://shop.gemi.dev"],
])("an unrouted .json view-data request on %s", (_, origin) => {
  test("answers 404, as the page load does", async () => {
    const res = await get(`${origin}/does-not-exist.json`);
    expect(res.status).toBe(404);
  });

  test("still sends the not-found envelope for the client router", async () => {
    const res = await get(`${origin}/does-not-exist.json`);
    expect(res.headers.get("Content-Type")).toContain("application/x-ndjson");
    expect((await envelope(res)).is404).toBe(true);
  });

  test("leaves a routed .json request at 200", async () => {
    const res = await get(`${origin}/.json`);
    expect(res.status).toBe(200);
    expect((await envelope(res)).is404).toBe(false);
  });
});
