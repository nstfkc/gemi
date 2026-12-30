import { describe, expect, test } from "vitest";
import { ViewRouter } from "../../http/ViewRouter";
import type { ViewRoutes } from "../../http/ViewRouter";
import { createFlatViewRoutes } from "./createFlatViewRoutes";
import { createRouteManifest } from "./createRouteManifest";
import { patternsOverlap, RouteParts, type ClientBuild } from "./routeParts";

const guard = () => ({});

class DeepRouter extends ViewRouter {
  routes = { "/": this.view("DeepIndex"), "/more": this.view("DeepMore") };
}

class AdminRouter extends ViewRouter {
  middlewares = [guard, "auth"] as any;
  routes = {
    "/": this.layout("AdminLayout", {
      "/": this.view("AdminHome"),
      "/users": this.view("Users"),
    }),
    "/deep": DeepRouter,
  };
}

class ShopRouter extends ViewRouter {
  routes = {
    "/basket": this.view("Basket").middleware("leaf"),
    "/basket/:id": this.layout("Tabs", {
      "/": this.view("Overview"),
      "/history": this.view("History"),
    }),
  };
}

class RootRouter extends ViewRouter {
  routes = {
    "/": this.view("Home"),
    "/about": this.view("About").static(),
    "/:slug": this.view("Article"),
    "/robots.txt": this.file(() => new Response("")),
    "/old": this.redirect("/about" as never),
    "(shop)/": ShopRouter,
    "/admin": AdminRouter,
  } as any;
}

const table: ViewRoutes = { "/": RootRouter };
const parts = new RouteParts(table, createRouteManifest(table), ["/about"]);
const build: ClientBuild = {
  chunks: { 404: "/404.js", Home: "/Home.js", Users: "/Users.js", Basket: "/Basket.js" },
  css: { Users: ["users.css"], Home: ["home.css"] },
  preload: { Users: ["/Users.js", "/grid.js"], Home: ["/Home.js"] },
};
const routesOf = (path: string | null) => Object.keys(parts.part(path, build).routeManifest).sort();

describe("which routes a page gets", () => {
  test("its router's, and the index of each router directly inside", () => {
    expect(routesOf("/")).toEqual(["/", "/:slug", "/about", "/admin", "/old"]);
  });

  test("a grouped router is its own, with the routers around it", () => {
    expect(routesOf("/basket")).toEqual([
      "/", "/:slug", "/about", "/admin", "/basket", "/basket/:id", "/old",
    ]);
  });

  test("a layout's children are a router", () => {
    expect(routesOf("/basket/:id")).toContain("/basket/:id/history");
    expect(routesOf("/basket")).not.toContain("/basket/:id/history");
  });

  test("a guarded router's pages reach only the pages inside it", () => {
    expect(routesOf("/admin/users")).toEqual([
      "/", "/:slug", "/about", "/admin", "/admin/deep", "/admin/users", "/old",
    ]);
    for (const path of ["/", "/basket", "/basket/:id/history", null]) {
      expect(routesOf(path)).not.toContain("/admin/users");
      expect(routesOf(path)).not.toContain("/admin/deep");
    }
  });

  test("a page no route matched gets the root router's", () => {
    expect(parts.part(null, build)).toEqual(parts.part("/", build));
  });

  test("every route is in its own page's part, with the views the server renders", () => {
    const flat = createFlatViewRoutes(table);
    for (const [path, route] of Object.entries(flat)) {
      const { routeManifest } = parts.part(path, build);
      if (route.segments.at(-1)!.viewPath === "FILE") expect(routeManifest).not.toHaveProperty([path]);
      else expect(routeManifest[path]).toEqual(route.segments.map((segment) => segment.viewPath));
    }
  });

  test("siblings share one part and its id; other routers have another", () => {
    expect(parts.part("/about", build)).toBe(parts.part("/", build));
    expect(parts.part("/basket", build).id).not.toBe(parts.part("/", build).id);
  });
});

describe("what comes with the routes", () => {
  test("only the build of the part's own views, and the 404's", () => {
    const home = parts.part("/", build);
    expect(home.chunks).toEqual({ 404: "/404.js", Home: "/Home.js" });
    expect(home.cssManifest).toEqual({ Home: ["home.css"] });
    expect(home.modulePreloadManifest).toEqual({ Home: ["/Home.js"] });
    expect(parts.part("/admin/users", build).modulePreloadManifest.Users).toEqual(["/Users.js", "/grid.js"]);
  });

  test("the id changes with what is in it", () => {
    const next = { ...build, chunks: { ...build.chunks, Home: "/Home-2.js" } };
    expect(parts.part("/", next).id).not.toBe(parts.part("/", build).id);
    // `Users` is in neither: the same part, whatever happened to it.
    const other = { ...build, chunks: { ...build.chunks, Users: "/Users-2.js" } };
    expect(parts.part("/", other).id).toBe(parts.part("/", build).id);
  });

  test("static routes of the part", () => {
    expect(parts.part("/", build).staticRoutes).toEqual(["/about"]);
  });

  test("a pattern a more specific route outside could answer is loose", () => {
    // `/basket` and `/robots.txt` are not in the home page's part.
    expect(parts.part("/", build).looseRoutes).toEqual(["/:slug"]);
    // `/robots.txt` still is not in the shop's.
    expect(parts.part("/basket", build).looseRoutes).toEqual(["/:slug"]);
  });
});

test("the gate is what stands around a route, not the route's own", () => {
  expect(parts.gate("/admin/users").middleware).toEqual([guard, "auth"]);
  expect(parts.gate("/admin/deep/more").middleware).toEqual([guard, "auth"]);
  expect(parts.gate("/basket").middleware).toEqual([]);
});

test("patternsOverlap", () => {
  expect(patternsOverlap("/pricing", "/:slug")).toBe(true);
  expect(patternsOverlap("/a/:id", "/:x/b")).toBe(true);
  expect(patternsOverlap("/a/b", "/:slug")).toBe(false);
  expect(patternsOverlap("/a/b", "/c/:id")).toBe(false);
  expect(patternsOverlap("/a/b/c", "/a/:rest*")).toBe(true);
  expect(patternsOverlap("/a", "/a/:tab?")).toBe(true);
  expect(patternsOverlap("/x/a", "/a/:rest*")).toBe(false);
  expect(patternsOverlap("/file-1", "/file-:id")).toBe(true);
  expect(patternsOverlap("/", "/:path*")).toBe(true);
  expect(patternsOverlap("/", "/:slug")).toBe(false);
});
