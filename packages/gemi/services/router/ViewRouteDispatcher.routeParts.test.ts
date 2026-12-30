import { beforeEach, describe, expect, test } from "vitest";
import { App } from "../../app/App";
import { AuthManager } from "../../auth/AuthManager";
import { UserProvider } from "../../auth/UserProvider";
import { createRoot } from "../../client/createRoot";
import { ApiRouter } from "../../http/ApiRouter";
import { InsufficientPermissionsError } from "../../http/errors";
import { HttpRequest } from "../../http/HttpRequest";
import { Redirect } from "../../facades/Redirect";
import { ViewRouter } from "../../http/ViewRouter";
import { Kernel } from "../../kernel";
import { ServiceProvider } from "../../support/ServiceProvider";

/**
 * What a page and a navigation are sent of the route table: one part per
 * router, over the real `App.fetch`.
 */
process.env.SECRET ??= "route-parts-test-secret";

let ran: string[] = [];
const on = (name: string) => () => {
  ran.push(name);
  return { says: name };
};

class AdminRouter extends ViewRouter {
  middlewares = [
    (req = new HttpRequest()) => {
      ran.push(`guard ${new URL(req.rawRequest.url).pathname}`);
      if (req.headers.get("x-admin") !== "yes") throw new InsufficientPermissionsError();
    },
  ] as any;
  routes = { "/": this.view("Admin", on("Admin")), "/users": this.view("Users", on("Users")) };
}
class LimitedRouter extends ViewRouter {
  middlewares = ["rate-limit:1,60"] as any;
  routes = { "/": this.view("Limited", on("Limited")), "/more": this.view("LimitedMore") };
}
class ShopRouter extends ViewRouter {
  routes = {
    "/basket": this.view("Basket", on("Basket")),
    "/basket/:id": this.view("Item", on("Item")),
    "/basket/refunds": this.view("Refunds", on("Refunds")).middleware([
      (req = new HttpRequest()) => {
        ran.push(`own guard ${new URL(req.rawRequest.url).pathname}`);
        if (req.headers.get("x-admin") !== "yes") throw new InsufficientPermissionsError();
      },
    ] as any),
    "/basket/cached": this.view("Cached").middleware(["cache:private", "rate-limit:1,60"]),
    "/basket/beta": this.view("Beta").feature("no-such-feature" as never),
  };
}
class RootRouter extends ViewRouter {
  routes = {
    "/": this.view("Home", on("Home")),
    "/:slug": this.view("Article", on("Article")),
    "/about": this.view("About", on("About")).static(),
    "/report.pdf": this.file(() => {
      ran.push("FILE");
      return new Response("%PDF");
    }),
    "/old": this.redirect(() => Redirect.to("/basket" as never)),
    "(shop)/": ShopRouter,
    "/limited": LimitedRouter,
    "/admin": AdminRouter,
  } as any;
}
class NoUsers extends UserProvider {
  async findSession() {
    return null;
  }
}
class AuthProvider extends ServiceProvider {
  register() {
    this.app.singleton(AuthManager, () => new AuthManager({}, new NoUsers()));
  }
}
class Api extends ApiRouter {
  routes = {};
}
const kernel = (view: object = {}) =>
  class extends Kernel {
    protected providers = [AuthProvider];
    config = {
      route: {
        api: { rootRouter: Api },
        view: { root: createRoot((p: any) => p.children), rootRouter: RootRouter, ...view },
      },
    } as any;
  };

const app = new App({ kernel: kernel() });
const views = ["404", "Home", "Article", "About", "Basket", "Item", "Admin", "Users", "Limited", "LimitedMore", "Refunds", "Cached", "Beta"];
app.setClientBuild({
  chunks: Object.fromEntries(views.map((name) => [name, `/assets/${name}.js`])),
  css: { Basket: ["/assets/basket.css"] },
  preload: Object.fromEntries(views.map((name) => [name, [`/assets/${name}.js`]])),
});

async function page(path: string) {
  const render: any = await app.fetch(new Request(`http://gemi.dev${path}`));
  const res: Response = await render({
    getStyles: async () => [],
    viewImportMap: Object.fromEntries(views.map((name) => [name, () => null])),
    bootstrapModules: [],
    ogMap: {},
  });
  const html = await res.text();
  const script = /window\.__GEMI_DATA__\s*=[\s\S]*?(?=<\/script>)/.exec(html)![0];
  const data = new Function(`const window={};${script};return window.__GEMI_DATA__`)();
  return { html, data, status: res.status };
}
const ask = async (path: string, headers: Record<string, string> = { "x-gemi-parts": "" }) => {
  const res = (await app.fetch(new Request(`http://gemi.dev${path}`, { headers }))) as Response;
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text.split("\n")[0]);
  } catch {}
  return { res, body };
};
const early = (paths: string[], headers: Record<string, string> = {}) =>
  ask(`/__gemi__/routes.json?${paths.map((p) => `for=${encodeURIComponent(p)}`).join("&")}`, headers);

beforeEach(() => {
  ran = [];
});

describe("a page", () => {
  test("carries its own router's routes and build, and names no guarded page", async () => {
    const { html, data } = await page("/");
    expect(Object.keys(data.routeManifest).sort()).toEqual([
      "/", "/:slug", "/about", "/limited", "/old",
    ]);
    expect(html).not.toContain("/admin");
    expect(data.staticRoutes).toEqual(["/about"]);
    expect(html).toContain("/assets/Home.js");
    expect(html).not.toContain("Users");
    expect(html).not.toContain("Basket");
    expect(data.router.views).toEqual(["Home"]);
  });

  test("a 404 has the root router's", async () => {
    const { data, status } = await page("/no/such/page");
    expect(status).toBe(404);
    expect(data.part).toBe((await page("/")).data.part);
  });

  test("a refused page is not told what it was refused", async () => {
    const { html, status } = await page("/admin/users");
    expect(status).toBe(403);
    expect(html).not.toContain("Users");
  });
});

describe("a navigation", () => {
  test("is told its route, and gets the part it lacks", async () => {
    const { body, res } = await ask("/basket/7.json");
    expect(body.route).toEqual({ routePath: "/basket/:id", views: ["Item"], params: { id: "7" } });
    expect(Object.keys(body.part.routeManifest)).toContain("/basket");
    expect(body.part.chunks.Item).toBe("/assets/Item.js");
    expect(res.headers.get("vary")).toContain("x-gemi-parts");

    const again = await ask("/basket.json", { "x-gemi-parts": `x,${body.part.id}` });
    expect(again.body.route.routePath).toBe("/basket");
    expect(again.body.part).toBeUndefined();
  });

  test("a client that sends no header (a tab of an older build) is answered as before", async () => {
    const { body } = await ask("/basket/7.json", {});
    expect(body).not.toHaveProperty("route");
    expect(body).not.toHaveProperty("part");
    expect(JSON.stringify(body.data)).toContain('"says":"Item"');
    expect((await ask("/about.json", {})).res.status).toBe(404);
    expect(ran).toEqual(["Item"]);
  });

  test("a file or a static page is to be loaded, and runs nothing", async () => {
    for (const path of ["/report.pdf.json", "/about.json"]) {
      const { body, res } = await ask(path);
      expect(res.status).toBe(200);
      expect(body).toEqual({ document: true });
    }
    expect(ran).toEqual([]);
  });

  test("a refused or missing page names no route", async () => {
    for (const path of ["/admin/users.json", "/no/such/page.json"]) {
      const { body } = await ask(path);
      expect(body.is404).toBe(true);
      expect(body).not.toHaveProperty("route");
      expect(body).not.toHaveProperty("part");
    }
  });

  test("a redirect is still a redirect", async () => {
    const withParts = await ask("/old.json");
    expect(withParts.body).toEqual((await ask("/old.json", {})).body);
    expect(JSON.stringify(withParts.body)).toContain('"/basket"');
  });
});

describe("a route with a guard of its own", () => {
  test("is in no page beside it, and cached or limited ones are", async () => {
    const { html, data } = await page("/basket");
    expect(Object.keys(data.routeManifest)).toContain("/basket/cached");
    expect(html).not.toMatch(/refunds|beta/i);
    const { body } = await ask("/basket/7.json");
    expect(JSON.stringify(body)).not.toMatch(/refunds|beta/i);
  });

  test("a link to it is answered to whom it lets in", async () => {
    const refused = await early(["/basket/refunds", "/basket/beta", "/basket"]);
    expect(Object.keys(refused.body.routes)).toEqual(["/basket"]);
    expect(JSON.stringify(refused.body)).not.toMatch(/refunds|beta/i);
    expect(ran).toEqual(["own guard /basket/refunds"]);

    const { body } = await early(["/basket/refunds"], { "x-admin": "yes" });
    expect(body.routes).toEqual({ "/basket/refunds": "/basket/refunds" });
    expect(body.parts[0].chunks.Refunds).toBe("/assets/Refunds.js");
  });

  test("a navigation brings it with its page, or is refused without a word", async () => {
    const { body } = await ask("/basket/refunds.json", { "x-gemi-parts": "", "x-admin": "yes" });
    expect(body.route.routePath).toBe("/basket/refunds");
    expect(body.part.routeManifest).toHaveProperty(["/basket/refunds"]);
    const refused = await ask("/basket/refunds.json");
    expect(refused.body).not.toHaveProperty("route");
    expect(refused.body).not.toHaveProperty("part");
  });
});

describe("asked early", () => {
  test("answers each link's route, each part once, and runs no page", async () => {
    const { body, res } = await early(["/basket", "/basket/7?tab=a", "/hello", "/report.pdf", "/no/such/page"]);
    expect(body.routes).toEqual({
      "/basket": "/basket",
      "/basket/7?tab=a": "/basket/:id",
      "/hello": "/:slug",
    });
    expect(body.parts).toHaveLength(2);
    expect(ran).toEqual([]);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  test("a guard decides once per part, on the page's own address, and a refusal is silent", async () => {
    const refused = await early(["/admin/users", "/admin/users?x=1", "/basket"]);
    expect(Object.keys(refused.body.routes)).toEqual(["/basket"]);
    expect(JSON.stringify(refused.body)).not.toContain("Users");
    expect(ran).toEqual(["guard /admin/users"]);

    const { body } = await early(["/admin/users"], { "x-admin": "yes" });
    expect(body.routes).toEqual({ "/admin/users": "/admin/users" });
    expect(body.parts[0].routeManifest).toHaveProperty(["/admin/users"]);
  });

  test("costs nothing of a page's rate limit", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await early(["/limited/more"])).body.routes).toEqual({ "/limited/more": "/limited/more" });
    }
    expect((await ask("/limited.json")).res.status).toBe(200);
  });

  test("known parts are not sent again", async () => {
    const id = (await page("/")).data.part;
    const { body } = await early(["/hello"], { "x-gemi-parts": id });
    expect(body).toEqual({ parts: [], routes: { "/hello": "/:slug" } });
  });

  test("another site, a malformed path and a flood of them are let go", async () => {
    const { body } = await early(["//evil.test/basket", "http://evil.test/basket", "basket", "/%E0%A4%A", ""]);
    expect(body.parts.length).toBeLessThanOrEqual(1);
    expect(body.routes).not.toHaveProperty(["//evil.test/basket"]);
    const many = await early(Array.from({ length: 80 }, (_, i) => `/basket/${i}`));
    expect(Object.keys(many.body.routes)).toHaveLength(50);
  });
});
