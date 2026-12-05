import { describe, expect, test } from "vitest";
// @ts-ignore
import { URLPattern } from "urlpattern-polyfill/urlpattern";

import { compareRouteSpecificity } from "./routeSpecificity";

function sorted(routes: string[]) {
  return [...routes].sort(compareRouteSpecificity);
}

/** The first route, in specificity order, whose pattern matches `pathname`. */
function firstMatch(routes: string[], pathname: string) {
  return sorted(routes).find((route) => new URLPattern({ pathname: route }).test({ pathname }));
}

describe("compareRouteSpecificity", () => {
  test("a deeper specific route beats a wildcard at the same prefix", () => {
    const routes = ["/s/:customStoreSlug/:path*", "/s/:customStoreSlug/order/:orderId"];
    expect(sorted(routes)).toEqual([
      "/s/:customStoreSlug/order/:orderId",
      "/s/:customStoreSlug/:path*",
    ]);
    expect(firstMatch(routes, "/s/acme/order/42")).toBe("/s/:customStoreSlug/order/:orderId");
    expect(firstMatch(routes, "/s/acme/about/team")).toBe("/s/:customStoreSlug/:path*");
  });

  test("a static segment beats a param at the same depth", () => {
    const routes = ["/products/:productId", "/products/new"];
    expect(sorted(routes)).toEqual(["/products/new", "/products/:productId"]);
    expect(firstMatch(routes, "/products/new")).toBe("/products/new");
    expect(firstMatch(routes, "/products/7")).toBe("/products/:productId");
  });

  test("a wildcard at a shallower depth sorts after a deeper specific route", () => {
    const routes = ["/:path*", "/docs/:section/:page", "/a/b/c/d"];
    expect(sorted(routes)).toEqual(["/a/b/c/d", "/docs/:section/:page", "/:path*"]);
    expect(firstMatch(routes, "/docs/guide/intro")).toBe("/docs/:section/:page");
    expect(firstMatch(routes, "/a/b/c/d")).toBe("/a/b/c/d");
    expect(firstMatch(routes, "/elsewhere")).toBe("/:path*");
  });

  test("params beat a wildcard, and a route ending first beats a wildcard that also matches it", () => {
    expect(sorted(["/:path*", "/:a/:b"])).toEqual(["/:a/:b", "/:path*"]);
    expect(sorted(["/docs/:path*", "/docs"])).toEqual(["/docs", "/docs/:path*"]);
    expect(sorted(["/:path+", "/:slug"])).toEqual(["/:slug", "/:path+"]);
    expect(sorted(["/(.*)", "/:slug"])).toEqual(["/:slug", "/(.*)"]);
    expect(firstMatch(["/docs/:path*", "/docs"], "/docs")).toBe("/docs");
  });

  test("a constrained param beats a plain one, and a plain one beats an optional one", () => {
    expect(sorted(["/:tab?", "/:slug", "/:id(\\d+)"])).toEqual(["/:id(\\d+)", "/:slug", "/:tab?"]);
    // A `+` or `*` inside the regex is not a wildcard modifier.
    expect(sorted(["/:slug", "/:code([a-z]+)"])).toEqual(["/:code([a-z]+)", "/:slug"]);
    expect(sorted(["/:rest*", "/:code([a-z]*)"])).toEqual(["/:code([a-z]*)", "/:rest*"]);
  });

  test("routes of the same shape keep their order", () => {
    const routes = ["/b/:x", "/a/:y", "/c/:z", "/", "/:one", "/:two"];
    expect(sorted(routes)).toEqual(["/", "/b/:x", "/a/:y", "/c/:z", "/:one", "/:two"]);
    expect(sorted(["/:two", "/:one"])).toEqual(["/:two", "/:one"]);
  });
});
