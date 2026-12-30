import { beforeEach, describe, expect, test } from "vitest";
import { App } from "../../app/App";
import { AuthManager } from "../../auth/AuthManager";
import { UserProvider } from "../../auth/UserProvider";
import { createRoot } from "../../client/createRoot";
import { ApiRouter } from "../../http/ApiRouter";
import { InsufficientPermissionsError } from "../../http/errors";
import { HttpRequest } from "../../http/HttpRequest";
import { ViewRouter, type LoadConfig, type RouteBuilder, type ViewRoutes } from "../../http/ViewRouter";
import { Kernel } from "../../kernel";
import { ServiceProvider } from "../../support/ServiceProvider";
import { collectRouteTable } from "../../stats/routeTable";

/** `this.dynamic(loadConfig, { views })`: routes that are data, over the real `App.fetch`. */
process.env.SECRET ??= "dynamic-routes-test-secret";

let ran: string[] = [];
let declared: string[] = [];
let chosen: string[] = [];
let failures: unknown[] = [];
const on = (name: string) => (req: HttpRequest<any, any>) => {
  ran.push(name);
  return { says: name, params: { ...req.params } };
};
const guard = (name: string) => (req = new HttpRequest()) => {
  ran.push(name);
  if (req.headers.get("x-refused") === name) throw new InsufficientPermissionsError();
};

type Sites = Record<string, { version: number; routes: (r: RouteBuilder) => ViewRoutes }>;
let sites: Sites = {};
const VIEWS = ["Header", "Sidebar", "Tabs", "Page", "Record", "Plain"];
const loadSite: LoadConfig = async (req, r) => {
  const host = new URL(req.rawRequest.url).host;
  chosen.push(`${host} ${req.routePath}`);
  const site = sites[host];
  if (!site) return null;
  return {
    version: `${host}:${site.version}`,
    routes: () => {
      declared.push(`${host}:${site.version}`);
      return site.routes(r);
    },
  };
};

class Members extends ViewRouter {
  middlewares = [guard("members")] as any;
  routes = { "/": this.view("Plain", on("members")), "/list": this.view("Page", on("list")) };
}
const bakery = (r: RouteBuilder): ViewRoutes => ({
  "/": r.layout("Header", on("Header"), {
    "/": r.view("Page", on("home")),
    "/about": r.view("Page", on("about")),
    "/clients/:id": r.layout("Tabs", on("Tabs"), {
      "/": r.view("Record", on("client")),
      "/invoices": r.view("Record", on("invoices")),
    }),
    "/news": r.view("Page", on("site news")),
  }),
  "/app": r.layout("Sidebar", on("Sidebar"), { "/": r.view("Page", on("app")) }),
  "/old": r.redirect(() => ({ destination: "/about" }) as any),
  "/feed.json": r.file(() => Response.json({ feed: true })),
  "/plain": r.view("Plain", on("plain")).static({ cacheControl: "public, max-age=60" }),
  "/team": r.view("Plain", on("team")).middleware([guard("team")] as any),
  "/members": Members,
});

class RootRouter extends ViewRouter {
  routes: ViewRoutes = {
    "/": this.layout("Outer", on("Outer"), {
      "/sign-in": this.view("SignIn", on("SignIn")),
      "/n/:slug": this.view("Note", on("Note")),
      "(site)/": this.dynamic(loadSite, { views: VIEWS }).middleware([guard("site")] as any),
    }),
    "/news": this.view("News", on("News")),
  };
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
const allViews = [...VIEWS, "404", "Outer", "SignIn", "Note", "News", "Landing"];
const appWith = (rootRouter: new () => ViewRouter, config: object = {}) => {
  const app = new App({
    kernel: class extends Kernel {
      protected providers = [AuthProvider];
      config = {
        ...config,
        route: {
          api: { rootRouter: Api },
          view: {
            root: createRoot((p: any) => p.children),
            rootRouter,
            onRequestFail: (_req: unknown, error: unknown) => void failures.push(error),
          },
        },
      } as any;
    },
  });
  app.setClientBuild({
    chunks: Object.fromEntries(allViews.map((name) => [name, `/assets/${name}.js`])),
    css: {},
    preload: Object.fromEntries(allViews.map((name) => [name, [`/assets/${name}.js`]])),
  });
  return app;
};
const app = appWith(RootRouter);

async function page(path: string, { host = "bakery.test", server = app, headers = {} } = {}) {
  const answer: any = await server.fetch(new Request(`http://${host}${path}`, { headers }));
  const res: Response =
    typeof answer === "function"
      ? await answer({
          getStyles: async () => [],
          viewImportMap: Object.fromEntries(
            allViews.map((name) => [name, (props: any) => props.children ?? name]),
          ),
          modulePreloadManifest: preload,
          bootstrapModules: [],
          ogMap: {},
        })
      : answer;
  const html = await res.text();
  const script = /window\.__GEMI_DATA__\s*=[\s\S]*?(?=<\/script>)/.exec(html)?.[0];
  const data = script
    ? new Function(`const window={};${script};return window.__GEMI_DATA__`)()
    : null;
  return { html, data, status: res.status, res };
}
const preload = Object.fromEntries(allViews.map((name) => [name, [`/assets/${name}.js`]]));

async function go(
  path: string,
  {
    from,
    held,
    parts = "",
    host = "bakery.test",
    server = app,
    headers = {},
  }: {
    from?: string;
    held?: string;
    parts?: string;
    host?: string;
    server?: App;
    headers?: Record<string, string>;
  } = {},
) {
  const res = (await server.fetch(
    new Request(`http://${host}${path}`, {
      headers: {
        "x-gemi-parts": parts,
        ...(from ? { "x-gemi-from": from } : {}),
        ...(held ? { "x-gemi-routes": held } : {}),
        ...headers,
      },
    }),
  )) as Response;
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text.split("\n")[0]);
  } catch {}
  return { res, body };
}

beforeEach(() => {
  sites = {
    "bakery.test": { version: 1, routes: bakery },
    "tiny.test": { version: 1, routes: (r) => ({ "/about": r.view("Plain", on("tiny about")) }) },
  };
  ran = [];
  chosen = [];
  declared = [];
  failures = [];
});

describe("a page of a config", () => {
  test("renders in its layouts, inside the app's, after its middleware", async () => {
    const { data, status } = await page("/clients/7/invoices");
    expect(status).toBe(200);
    expect(data.router.views).toEqual(["Outer", "Header", "Tabs", "Record"]);
    expect(data.router.params).toEqual({ id: "7" });
    expect(data.router.pathname).toBe("/clients/:id/invoices");
    expect(ran).toEqual(["site", "Outer", "Header", "Tabs", "invoices"]);
  });

  test("the mount's own path is its index page", async () => {
    const { data } = await page("/");
    expect(data.router.views).toEqual(["Outer", "Header", "Page"]);
  });

  test("one path is another page on another site, preloads included", async () => {
    const theirs = await page("/about");
    const ours = await page("/about", { host: "tiny.test" });
    expect(theirs.data.router.views).toEqual(["Outer", "Header", "Page"]);
    expect(ours.data.router.views).toEqual(["Outer", "Plain"]);
    expect(theirs.html).toContain('rel="modulepreload" href="/assets/Header.js"');
    expect(ours.html).toContain('rel="modulepreload" href="/assets/Plain.js"');
    expect(ours.html).not.toContain("/assets/Header.js");
    expect(theirs.data.router.version).not.toBe(ours.data.router.version);
  });

  test("redirects, files, static pages, routers and middleware of its own", async () => {
    expect((await page("/old")).res.headers.get("location")).toBe("/about");
    expect(JSON.parse((await page("/feed.json")).html)).toEqual({ feed: true });
    const plain = await page("/plain");
    expect(plain.html).not.toContain("__GEMI_DATA__");
    expect(plain.res.headers.get("cache-control")).toBe("public, max-age=60");
    expect((await page("/members/list")).data.router.views).toEqual(["Outer", "Page"]);
    expect((await page("/members/list", { headers: { "x-refused": "members" } })).status).toBe(403);
    expect((await page("/team", { headers: { "x-refused": "team" } })).status).toBe(403);
    expect((await page("/about", { headers: { "x-refused": "site" } })).status).toBe(403);
  });

  test("a path it has not, and a host with no config, are the app's 404", async () => {
    expect((await page("/nothing")).status).toBe(404);
    const none = await page("/about", { host: "nobody.test" });
    expect(none.status).toBe(404);
    expect(none.data.routeManifest).not.toHaveProperty(["/about"]);
    expect((await page("/nothing/")).res.headers.get("location")).toBe("/nothing");
  });
});

describe("loadConfig", () => {
  test("is asked once per request, and only for a path no other route has", async () => {
    await page("/sign-in");
    await page("/n/hello");
    await page("/news");
    expect(chosen).toEqual([]);
    await page("/about");
    expect(chosen).toHaveLength(1);
  });

  test("the app's own route answers a path both have", async () => {
    expect((await page("/news")).data.router.views).toEqual(["News"]);
    // Also once the config is in the table, and to the browser.
    const { data } = await page("/about");
    expect(data.routeManifest).not.toHaveProperty(["/news"], ["Outer", "Header", "Page"]);
    expect((await go("/news.json")).body.route.views).toEqual(["News"]);
  });

  test("its routes are declared once per version, by requests that come together too", async () => {
    sites["bakery.test"].version = 50;
    await Promise.all([page("/about"), page("/"), go("/app.json")]);
    await page("/about");
    expect(declared).toEqual(["bakery.test:50"]);
    sites["bakery.test"].version = 51;
    await page("/about");
    expect(declared).toEqual(["bakery.test:50", "bakery.test:51"]);
  });

  test("may read what it needs for the routes then, and not before", async () => {
    const server = appWith(
      class extends ViewRouter {
        routes = {
          "/": this.dynamic(
            async (_req, r) => ({
              version: "1",
              routes: async () => {
                await new Promise((resolve) => setTimeout(resolve, 5));
                return { "/later": r.view("Page", on("later")) };
              },
            }),
            { views: ["Page"] },
          ),
        };
      },
    );
    expect((await page("/later", { server })).status).toBe(200);
  });

  test("a mount at a pattern gives it the params, and its routes theirs", async () => {
    const seen: any[] = [];
    const server = appWith(
      class extends ViewRouter {
        routes = {
          "/s/:site": this.dynamic(
            (req, r) => {
              seen.push(req.params);
              return {
                version: (req.params as any).site,
                routes: () => ({
                  "/": r.view("Page", on("index")),
                  "/p/:id": r.view("Record", on("record")),
                }),
              };
            },
            { views: ["Page", "Record"] },
          ),
        };
      },
    );
    const { data } = await page("/s/one/p/2", { server });
    expect(seen).toEqual([{ site: "one" }]);
    expect(data.router.params).toEqual({ site: "one", id: "2" });
    expect(data.router.pathname).toBe("/s/:site/p/:id");
    expect((await page("/s/two", { server })).data.router.views).toEqual(["Page"]);
  });

  test("two mounts: each has its config, and a path one has not is the other's", async () => {
    const mount = (name: string, paths: string[]): LoadConfig => (_req, r) => ({
      version: name,
      routes: () => Object.fromEntries(paths.map((path) => [path, r.view("Page", on(`${name} ${path}`))])),
    });
    const server = appWith(
      class extends ViewRouter {
        routes = {
          "/": this.dynamic(mount("root", ["/", "/shop/help"]), { views: ["Page"] }),
          "/shop": this.dynamic(mount("shop", ["/", "/cart"]), { views: ["Page"] }),
        };
      },
    );
    for (const path of ["/", "/shop", "/shop/cart", "/shop/help"]) await page(path, { server });
    expect(ran).toEqual(["root /", "shop /", "shop /cart", "root /shop/help"]);
    expect((await page("/cart", { server })).status).toBe(404);
  });

  test("its request is not to be used by the routes it declares", async () => {
    let lent: any;
    const server = appWith(
      class extends ViewRouter {
        routes = {
          "/": this.dynamic(
            (req, r) => {
              lent = req;
              expect(req.headers.get("x-any")).toBe("1");
              return {
                version: "1",
                routes: () => ({ "/leak": r.view("Page", () => ({ who: req.headers.get("x-any") })) }),
              };
            },
            { views: ["Page"] },
          ),
        };
      },
    );
    const { status } = await go("/leak.json", { server, headers: { "x-any": "1" } }).then(
      () => ({ status: 0 }),
      (error) => ({ status: String(error) }),
    );
    expect(String(status || failures[0])).toContain("was read after loadConfig returned");
    expect(() => lent.params).toThrow("loadConfig");
  });
});

describe("a config that cannot be served", () => {
  const broken = (config: LoadConfig) =>
    appWith(
      class extends ViewRouter {
        routes = {
          "/own": this.view("News", on("own")),
          "/": this.dynamic(config, { views: ["Page"] }).middleware([guard("site")] as any),
        };
      },
    );
  const fails = async (server: App, path = "/x") => {
    await page(path, { server }).catch(() => {});
    return String(failures.at(-1));
  };

  test("fails its own pages, through onRequestFail, and no other", async () => {
    let down = true;
    const server = broken((_req, r) => {
      if (down) throw new Error("the database is away");
      return { version: "1", routes: () => ({ "/x": r.view("Page", on("x")) }) };
    });
    expect(await fails(server)).toContain("the database is away");
    // After its middleware: a refused visitor is refused.
    expect((await page("/x", { server, headers: { "x-refused": "site" } })).status).toBe(403);
    expect((await page("/own", { server })).status).toBe(200);
    expect((await go("/__gemi__/routes.json?for=/x", { server })).body).toEqual({ parts: [], routes: {} });
    down = false;
    expect((await page("/x", { server })).status).toBe(200);
  });

  test("routes that fail to load are asked for again", async () => {
    let times = 0;
    const server = broken((_req, r) => ({
      version: "1",
      routes: () => {
        if (++times === 1) throw new Error("not yet");
        return { "/x": r.view("Page", on("x")) };
      },
    }));
    expect(await fails(server)).toContain("not yet");
    expect((await page("/x", { server })).status).toBe(200);
  });

  test("says what is wrong with it", async () => {
    const config = (routes: (r: RouteBuilder) => ViewRoutes) =>
      broken((_req, r) => ({ version: "1", routes: () => routes(r) }));
    expect(
      await fails(config((r) => ({ "/x": r.layout("Nope", { "/": r.view("Page") }) }))),
    ).toContain('renders "Nope", not in the `views`');
    expect(
      await fails(config((r) => ({ "/x": r.view("Page").static({ layout: "Doc" }) }))),
    ).toContain('"Doc"');
    expect(await fails(broken(() => ({ version: "", routes: () => ({}) })))).toContain("no version");
    class Nested extends ViewRouter {
      routes = { "/": this.dynamic(() => null, { views: [] }) };
    }
    expect(await fails(config(() => ({ "/x": Nested })))).toContain("of its own");
    expect(await fails(config((r) => ({ "/assets/x": r.view("Page") })))).toContain("/assets");
  });

  test("a mount nothing could reach is refused at boot", () => {
    const mounted = (routes: (r: ViewRouter) => ViewRoutes) => () =>
      appWith(
        class extends ViewRouter {
          routes = routes(this);
        },
      );
    const none = (r: ViewRouter) => r.dynamic(() => null, { views: [] });
    expect(mounted((r) => ({ "/:all*": r.view("Page"), "(site)/": none(r) }))).toThrow("/:all*");
    expect(mounted((r) => ({ "(a)/": none(r), "(b)/": none(r) }))).toThrow("another this.dynamic");
    expect(mounted((r) => ({ "/a": none(r), "/b": none(r), "/c/:x*": r.view("Page") }))).not.toThrow();
    expect(() => new ViewRouter().dynamic(() => null, undefined as any)).toThrow("views");
  });
});

describe("a navigation", () => {
  test("keeps the layouts both pages are in", async () => {
    const { data } = await page("/clients/7");
    const held = data.router.version;
    ran = [];
    const { body } = await go("/clients/7/invoices.json", { from: "/clients/7", held });
    expect(body.partial.carriedViews).toEqual(["Outer", "Header", "Tabs"]);
    expect(ran).toEqual(["site", "invoices"]);
    expect(body.route).toEqual({
      routePath: "/clients/:id/invoices",
      views: ["Outer", "Header", "Tabs", "Record"],
      params: { id: "7" },
      version: held,
    });
    expect((await go("/clients/8.json", { from: "/clients/7", held })).body.partial.carriedViews)
      .toEqual(["Outer", "Header"]);
    expect((await go("/app.json", { from: "/about", held })).body.partial.carriedViews)
      .toEqual(["Outer"]);
  });

  test("between the app's pages and a config's: what is around the mount", async () => {
    const held = (await page("/about")).data.router.version;
    expect((await go("/about.json", { from: "/sign-in" })).body.partial.carriedViews).toEqual(["Outer"]);
    expect((await go("/about.json", { from: "/sign-in", held })).body.partial.carriedViews).toEqual(["Outer"]);
    expect((await go("/sign-in.json", { from: "/about", held })).body.partial.carriedViews).toEqual(["Outer"]);
    expect((await go("/news.json", { from: "/about", held })).body.partial).toBeNull();
  });

  test("after a publish: nothing of the old config is kept, and the new routes are sent", async () => {
    const before = await page("/about");
    const held = before.data.router.version;
    sites["bakery.test"] = {
      version: 2,
      routes: (r) => ({
        "/": r.layout("Header", on("new Header"), { "/about": r.view("Record", on("new about")) }),
      }),
    };
    ran = [];
    const { body } = await go("/about.json", { from: "/", held, parts: before.data.part });
    expect(body.partial.carriedViews).toEqual(["Outer"]);
    expect(ran).toEqual(["site", "new Header", "new about"]);
    expect(body.route.version).not.toBe(held);
    expect(body.part.routeManifest["/about"]).toEqual(["Outer", "Header", "Record"]);
    expect(body.part.routeManifest).not.toHaveProperty(["/clients/:id"]);
    // Asked early, it is left for the navigation.
    expect((await go("/__gemi__/routes.json?for=/about", { held })).body).toEqual({ parts: [], routes: {} });
  });

  test("a republish of the same routes still sends the part, which the browser forgot", async () => {
    const { data } = await page("/about");
    sites["bakery.test"].version = 3;
    const { body } = await go("/about.json", { from: "/", held: data.router.version, parts: data.part });
    expect(body.part.id).toBe(data.part);
    expect((await go("/about.json", { held: body.route.version, parts: data.part })).body.part).toBeUndefined();
  });

  test("a static page and a file are loaded as documents; a missing page is the 404", async () => {
    expect((await go("/plain.json")).body).toEqual({ document: true });
    expect((await go("/feed.json.json")).body).toEqual({ document: true });
    expect((await go("/nothing.json")).body.is404).toBe(true);
    expect((await go("/about.json", { host: "nobody.test" })).body.is404).toBe(true);
  });

  test("a redirect is followed as one", async () => {
    expect(JSON.stringify((await go("/old.json")).body)).toContain('"/about"');
  });
});

describe("what a browser is told", () => {
  test("a config's page: its own routes, and the app's around it", async () => {
    const { data } = await page("/about");
    expect(Object.keys(data.routeManifest).sort()).toEqual(
      expect.arrayContaining(["/", "/about", "/clients/:id"]),
    );
    // Nested layouts are routers of their own.
    expect(data.routeManifest).not.toHaveProperty(["/clients/:id/invoices"]);
    expect(data.routeManifest).toHaveProperty(["/members"]);
    expect(JSON.stringify(data)).not.toContain("/members/list");
    expect(JSON.stringify(data)).not.toContain("DYNAMIC");
    expect(JSON.stringify(data)).not.toContain("_path");
    expect(JSON.stringify(data)).not.toContain("bakery.test:1");
  });

  test("a page of the app's own names nothing of a config, and guesses nothing", async () => {
    const { data } = await page("/sign-in");
    expect(data.routeManifest).not.toHaveProperty(["/about"]);
    expect(data.router).not.toHaveProperty("version");
    expect(JSON.stringify(data)).not.toContain("DYNAMIC");
  });

  test("a config's route the app's own answers first is a guess", async () => {
    const server = appWith(
      class extends ViewRouter {
        routes = {
          "/:slug": this.view("Note", on("Note")),
          "(site)/": this.dynamic(
            (_req, r) => ({
              version: "1",
              routes: () => ({
                "/about": r.view("Page", on("never")),
                "/a/b": r.view("Page", on("deep")),
              }),
            }),
            { views: ["Page"] },
          ),
        };
      },
    );
    const { data } = await page("/a/b", { server });
    expect(data.looseRoutes).toEqual(["/about"]);
    expect((await page("/about", { server })).data.router.views).toEqual(["Note"]);
  });

  test("asked early: the config is chosen once for all the links", async () => {
    const paths = ["/about", "/clients/1", "/clients/2/invoices", "/sign-in", "/plain", "/nothing"];
    const { body } = await go(`/__gemi__/routes.json?${paths.map((p) => `for=${p}`).join("&")}`);
    expect(body.routes).toEqual({
      "/about": "/about",
      "/clients/1": "/clients/:id",
      "/clients/2/invoices": "/clients/:id/invoices",
      "/sign-in": "/sign-in",
      "/plain": "/plain",
    });
    expect(chosen).toHaveLength(1);
    // Middleware of the mount only, and once per part.
    expect(ran.every((name) => name === "site")).toBe(true);
    const refused = await go("/__gemi__/routes.json?for=/about", { headers: { "x-refused": "site" } });
    expect(refused.body).toEqual({ parts: [], routes: {} });
    expect(body.version).toBe((await page("/about")).data.router.version);
  });
});

describe("the rest of gemi", () => {
  test("loads the views a mount names, and lists no page for it", () => {
    expect(app.getFlatComponentTree()).toEqual(expect.arrayContaining(VIEWS));
    expect(app.getFlatComponentTree()).not.toContain("DYNAMIC");
    const paths = collectRouteTable((app as any).kernel).map(({ path }) => path);
    expect(paths).toContain("/sign-in");
    expect(paths.some((path) => path.includes("_path"))).toBe(false);
  });

  test("locales: with and without the prefix", async () => {
    const server = appWith(RootRouter, {
      translation: { defaultLocale: "en-US", supportedLocales: ["en-US", "de-DE"], dictionaries: {} },
    });
    const german = await page("/de-DE/clients/7", { server });
    expect(german.data.router.views).toEqual(["Outer", "Header", "Tabs", "Record"]);
    expect(german.data.i18n.currentLocale).toBe("de-DE");
    expect(chosen).toHaveLength(1);
    const { body } = await go("/de-DE/about.json", {
      server,
      from: "/de-DE",
      held: german.data.router.version,
    });
    expect(body.partial.carriedViews).toEqual(["Outer", "Header"]);
    expect((await page("/en/about", { server })).res.headers.get("location")).toBe("/en-US/about");
    expect((await page("/de-DE", { server })).status).toBe(200);
  });

  test("old versions are let go", async () => {
    for (let version = 100; version < 310; version++) {
      sites["bakery.test"].version = version;
      await go("/about.json");
    }
    const count = declared.length;
    await go("/about.json");
    expect(declared).toHaveLength(count);
    sites["bakery.test"].version = 100;
    await go("/about.json");
    expect(declared).toHaveLength(count + 1);
  });
});
