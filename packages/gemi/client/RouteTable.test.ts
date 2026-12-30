import "urlpattern-polyfill";
import { describe, expect, test } from "vitest";
import { RouteTable } from "./RouteTable";

const home = {
  id: "home",
  routeManifest: { "/": ["Home"], "/prices": ["Prices"], "/:slug": ["Article"] },
  looseRoutes: ["/:slug"],
};
const shop = {
  id: "shop",
  routeManifest: { "/": ["Home"], "/:slug": ["Article"], "/basket": ["Shell", "Basket"] },
  cssManifest: { Shell: ["shell.css"], Basket: ["basket.css"] },
  modulePreloadManifest: { Shell: ["/shell.js"], Basket: ["/basket.js", "/lib.js"] },
};

describe("RouteTable", () => {
  test("a listed route is certain, a loose one a guess, the rest unknown", () => {
    const table = new RouteTable(home);
    expect(table.match("/prices")).toMatchObject({ routePath: "/prices", certain: true });
    expect(table.match("/basket")).toMatchObject({
      routePath: "/:slug",
      params: { slug: "basket" },
      certain: false,
    });
    expect(table.match("/a/b")).toBeNull();
    expect(table.match("")).toMatchObject({ routePath: "/" });
  });

  test("a part that has every rival of a loose route vouches for it", () => {
    const table = new RouteTable(home);
    table.learn(shop);
    expect(table.match("/basket")).toMatchObject({ routePath: "/basket", certain: true });
    expect(table.match("/hello")).toMatchObject({ routePath: "/:slug", certain: true });
    expect(table.known).toBe("home,shop");
    expect(table.cssOf("/basket")).toEqual(["shell.css", "basket.css"]);
    expect(table.modulesOf("/basket")).toEqual(["/shell.js", "/basket.js", "/lib.js"]);
    expect(table.cssOf("/nowhere")).toEqual([]);
  });

  test("the server's answer settles a guess, for that path only", () => {
    const table = new RouteTable(home);
    table.confirm("/hello", "/:slug");
    expect(table.match("/hello")).toMatchObject({ params: { slug: "hello" }, certain: true });
    expect(table.match("/basket")?.certain).toBe(false);
    // A route it does not have is not an answer it can keep.
    table.confirm("/basket", "/basket");
    expect(table.match("/basket")?.routePath).toBe("/:slug");
  });

  test("params are decoded once, and a malformed escape has none", () => {
    const table = new RouteTable(home);
    expect(table.match("/a%2Fb")?.params).toEqual({ slug: "a/b" });
    expect(table.match("/%E0%A4%A")?.params).toEqual({});
  });
});
