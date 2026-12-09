import { createElement } from "react";
import { describe, expect, test } from "vitest";

import { createRoot } from "../client/createRoot";
import { Redirect } from "../facades/Redirect";
import { ApiRouter } from "../http/ApiRouter";
import { ViewRouter } from "../http/ViewRouter";
import { Kernel } from "../kernel";
import { App } from "./App";

/**
 * `permanent: true` on a redirect route answered 307, because the route
 * defaulted `status` to 307 before the facade could pick a permanent one
 * (#1440). A permanent redirect answers 308, which keeps the method like 307
 * does, and an explicit `status` still wins.
 */

class RootViewRouter extends ViewRouter {
  routes = {
    "/temporary": this.redirect(() => ({ destination: "/" })),
    "/moved": this.redirect(() => ({ destination: "/about", permanent: true })),
    "/moved-301": this.redirect(() => ({ destination: "/about", permanent: true, status: 301 })),
    "/found": this.redirect(() => ({ destination: "/about", status: 302 })),
    "/thrown": this.view("Home", () => {
      Redirect.to("/about" as never, { permanent: true } as never);
      return {};
    }),
  };
}

class AppKernel extends Kernel {
  config = {
    route: {
      api: { rootRouter: class extends ApiRouter {} },
      view: {
        root: createRoot(() => createElement("div")),
        rootRouter: RootViewRouter,
      },
    },
  };
}

const app = new App({ kernel: AppKernel });

async function get(path: string) {
  const res = await app.fetch(new Request(`http://gemi.dev${path}`));
  return { status: res.status, location: res.headers.get("location") };
}

describe("redirect status (#1440)", () => {
  test("a redirect route is temporary by default", async () => {
    expect(await get("/temporary")).toEqual({ status: 307, location: "/" });
  });

  test("permanent: true answers 308", async () => {
    expect(await get("/moved")).toEqual({ status: 308, location: "/about" });
  });

  test("an explicit status wins over permanent", async () => {
    expect(await get("/moved-301")).toEqual({ status: 301, location: "/about" });
    expect(await get("/found")).toEqual({ status: 302, location: "/about" });
  });

  test("Redirect.to from a view handler honours permanent", async () => {
    expect(await get("/thrown")).toEqual({ status: 308, location: "/about" });
  });
});
