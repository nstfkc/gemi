import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, useEffect, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";

import { App } from "../app/App";
import { AuthManager } from "../auth/AuthManager";
import { UserProvider } from "../auth/UserProvider";
import { ApiRouter } from "../http/ApiRouter";
import { InsufficientPermissionsError } from "../http/errors";
import { HttpRequest } from "../http/HttpRequest";
import { ViewRouter } from "../http/ViewRouter";
import { Redirect } from "../facades/Redirect";
import { Kernel } from "../kernel";
import { ServiceProvider } from "../support/ServiceProvider";
import { ClientRouter } from "./ClientRouter";
import { __resetChunkLoadRecovery } from "./chunkLoadRecovery";
import { createRoot } from "./createRoot";
import { Link } from "./Link";
import { ServerDataContext } from "./ServerDataProvider";
import { useNavigate } from "./useNavigate";
import { useParams } from "./useParams";

/**
 * A page that has only its own router's routes, against the real server: the
 * document `App.fetch` renders is hydrated, and every request its router makes
 * goes back to `App.fetch`.
 */

vi.mock("./HttpReload", () => ({ HttpReload: () => null }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
process.env.SECRET ??= "client-route-parts-test-secret";

// A DOM of its own, not vitest's environment: the server is in this process too, and
// reads its own `Request`, `Headers` and `URL`.
let fullLoads = 0;
const dom = new JSDOM("<!doctype html><body></body>", {
  url: "http://gemi.dev/",
  pretendToBeVisual: true,
});
const page = dom.window as any;
page.scrollTo = () => {};
for (const name of [
  "document", "history", "location", "HTMLElement", "Element", "Node", "MouseEvent",
  "PopStateEvent", "sessionStorage", "localStorage", "navigator", "HTMLAnchorElement",
  "HTMLIFrameElement",
]) {
  Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
// jsdom loads no documents and its `location` takes no spy.
const location = new Proxy({} as any, {
  get: (_, name) =>
    name === "replace" || name === "reload" ? () => void fullLoads++ : page.location[name],
});
(globalThis as any).window = new Proxy({} as any, {
  get(own, name) {
    if (name === "location") return location;
    const value = name in own ? own[name] : page[name];
    return typeof value === "function" && !value.prototype ? value.bind(page) : value;
  },
});
(globalThis as any).requestAnimationFrame = (run: () => void) => setTimeout(run, 0);
(globalThis as any).cancelAnimationFrame = clearTimeout;

let mounted: string[] = [];
let imported: string[] = [];
let ran: string[] = [];

// The links are in the views: the root layout's know no locale.
const OUTERMOST = new Set(["Site", "Shop", "AdminShell", "404"]);
const view = (name: string) =>
  function View(props: { says?: string; children?: ReactNode }) {
    useEffect(() => {
      mounted.push(name);
    }, []);
    return (
      <div data-view={name} data-says={props.says ?? ""}>
        {OUTERMOST.has(name) && <Nav />}
        {props.children}
      </div>
    );
  };
const Slug = () => <p data-view="Article">{String((useParams() as any).slug)}</p>;
const names = ["Site", "Shop", "AdminShell", "Home", "Prices", "About", "Basket", "Item", "Tabs", "History", "Users", "Admin", "404"];
const viewImportMap: any = { ...Object.fromEntries(names.map((name) => [name, view(name)])), Article: Slug };

let links: string[] = [];
function Shallow() {
  const { push } = useNavigate();
  return (
    <>
      <button id="shallow-slug" onClick={() => void push("/news" as never, { shallow: true } as never)} />
      <button id="shallow-basket" onClick={() => void push("/basket" as never, { shallow: true } as never)} />
      <button id="shallow-search" onClick={() => void push("/?tab=2" as never, { shallow: true } as never)} />
    </>
  );
}
const Nav = () => (
  <>
    {links.map((href) => (
      <Link key={href} href={href as never} prefetch={"intent" as never}>
        {href}
      </Link>
    ))}
    <Shallow />
  </>
);
const RootLayout = (props: { children?: ReactNode }) => <>{props.children}</>;

const on = (name: string) => (req: HttpRequest) => {
  ran.push(name);
  return { says: `${name} ${JSON.stringify(req.params)}` };
};
class ShopRouter extends ViewRouter {
  routes = {
    "/": this.layout("Shop", on("Shop"), {
      "/basket": this.view("Basket", on("Basket")),
      "/basket/:id": this.layout("Tabs", on("Tabs"), {
        "/": this.view("Item", on("Item")),
        "/history": this.view("History", on("History")),
      }),
    }),
  } as any;
}
class AdminRouter extends ViewRouter {
  middlewares = [
    (req = new HttpRequest()) => {
      if (!/admin=yes/.test(req.headers.get("cookie") ?? "")) throw new InsufficientPermissionsError();
    },
  ] as any;
  routes = {
    "/": this.layout("AdminShell", {
      "/": this.view("Admin", on("Admin")),
      "/users": this.view("Users", on("Users")),
    }),
  } as any;
}
class RootRouter extends ViewRouter {
  routes = {
    "/": this.layout("Site", on("Site"), {
      "/": this.view("Home", on("Home")),
      "/prices": this.view("Prices", on("Prices")),
      "/:slug": this.view("Article", on("Article")),
    }),
    "/about": this.view("About", on("About")).static(),
    "/report.pdf": this.file(() => {
      ran.push("FILE");
      return new Response("%PDF");
    }),
    "/old": this.redirect(() => Redirect.to("/basket/9" as never)),
    "(shop)/": ShopRouter,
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
const appWith = (i18n?: object) =>
  new App({
    kernel: class extends Kernel {
      protected providers = [AuthProvider];
      config = {
        ...(i18n ? { translation: i18n } : {}),
        route: {
          api: { rootRouter: Api },
          view: { root: createRoot(RootLayout as any), rootRouter: RootRouter },
        },
      } as any;
    },
  });
const build = (app: App) =>
  app.setClientBuild({
    chunks: Object.fromEntries(Object.keys(viewImportMap).map((name) => [name, `/assets/${name}.js`])),
    css: { Basket: ["basket.css"], Prices: ["prices.css"] },
    preload: {},
  });
const app = appWith();
build(app);
const localeApp = appWith({ defaultLocale: "en-US", supportedLocales: ["en-US", "de-DE"], dictionaries: {} });
build(localeApp);

interface Asked {
  path: string;
  headers: Headers;
}
let requests: Asked[] = [];
/** What a request waits for before the server sees it. */
let gate: (path: string) => Promise<unknown> | void = () => {};
let cookie = "";
let box: HTMLElement;
let root: Root | undefined;
let recovered: string[] = [];

async function open(path: string, pageLinks: string[], server = app) {
  links = pageLinks;
  page.history.replaceState(null, "", path);
  const render: any = await server.fetch(new Request(`http://gemi.dev${path}`, { headers: { cookie } }));
  const html = await (
    await render({ getStyles: async () => [], viewImportMap, bootstrapModules: [], ogMap: {} })
  ).text();
  const script = /window\.__GEMI_DATA__\s*=[\s\S]*?(?=;?window\.loaders)/.exec(html)![0];
  const data = JSON.parse(
    JSON.stringify(new Function(`const window={};${script};return window.__GEMI_DATA__`)()),
  );
  window.loaders = Object.fromEntries(
    [...html.matchAll(/"([^"]+)":\(\)=>import\("([^"]+)"\)/g)].map(([, name, url]) => [
      name,
      () => (window as any).importChunk(url),
    ]),
  );
  (window as any).importChunk = async (url: string) => {
    const name = url.slice("/assets/".length, -".js".length);
    imported.push(name);
    return { default: viewImportMap[name] };
  };

  globalThis.fetch = (async (input: any, init: any) => {
    const url = new URL(String(input), "http://gemi.dev");
    const headers = new Headers(init?.headers);
    headers.set("cookie", cookie);
    requests.push({ path: url.pathname + url.search, headers });
    if (url.pathname.endsWith(".css")) return new Response("p{}");
    await gate(url.pathname);
    return await server.fetch(new Request(url, { ...init, headers }));
  }) as any;

  box = document.createElement("div");
  box.innerHTML = html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/^<!DOCTYPE html>/i, "");
  document.body.append(box);
  ran = [];
  mounted = [];
  await act(async () => {
    root = hydrateRoot(
      box,
      <ServerDataContext.Provider value={data}>
        <ClientRouter viewImportMap={viewImportMap} RootLayout={RootLayout as any} />
      </ServerDataContext.Provider>,
      { onRecoverableError: (error) => recovered.push(String(error)) },
    );
  });
  mounted = [];
  return data;
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
/** Long enough for the links to have been asked about (`whenIdle`'s 200 ms). */
const early = () => wait(260);
async function click(target: string, settle = 40) {
  const element =
    [...box.querySelectorAll("a")].find((link) => link.textContent === target) ??
    box.querySelector(target)!;
  await act(async () => {
    element.dispatchEvent(new page.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await new Promise((resolve) => setTimeout(resolve, settle));
  });
}
const shown = () =>
  [...box.querySelectorAll("[data-view]")].map((element: any) => element.dataset.view).join(" > ");
const says = (name: string) => (box.querySelector(`[data-view="${name}"]`) as HTMLElement)?.dataset.says;
const asked = (match: RegExp) => requests.filter(({ path }) => match.test(path)).map(({ path }) => path);

beforeEach(() => {
  __resetChunkLoadRecovery();
  page.sessionStorage.clear();
  document.head.innerHTML = "";
  requests = [];
  imported = [];
  mounted = [];
  recovered = [];
  gate = () => {};
  cookie = "";
  fullLoads = 0;
});
afterEach(() => {
  act(() => root?.unmount());
  box?.remove();
  expect(recovered).toEqual([]);
});

describe("a click to a route the page has", () => {
  test("starts its chunks before the server answers, and keeps the layout", async () => {
    await open("/", ["/prices"]);
    let answer!: () => void;
    gate = () => new Promise<void>((resolve) => (answer = resolve));
    await click("/prices");
    expect(imported).toContain("Prices");
    expect(shown()).toBe("Site > Home");
    await act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(shown()).toBe("Site > Prices");
    // Twice in `StrictMode`, and never the layout.
    expect(new Set(mounted)).toEqual(new Set(["Prices"]));
    // The layout's handler was skipped, and nothing was asked early.
    expect(ran).toEqual(["Prices"]);
    expect(asked(/__gemi__/)).toEqual([]);
  });
});

describe("a click to another router's page", () => {
  test("before anything was asked early: the server names the route", async () => {
    await open("/", ["/basket/7/history"]);
    await click("/basket/7/history");
    expect(shown()).toBe("Shop > Tabs > History");
    expect(says("History")).toBe('History {"id":"7"}');
    expect(imported).toEqual(expect.arrayContaining(["Shop", "Tabs", "History"]));
    expect(fullLoads).toBe(0);
  });

  test("the wildcard's page is never shown for it", async () => {
    await open("/", ["/basket"]);
    const seen = new Set<string>();
    const observer = new page.MutationObserver(() => seen.add(shown()));
    observer.observe(box, { childList: true, subtree: true });
    await click("/basket");
    observer.disconnect();
    expect(shown()).toBe("Shop > Basket");
    expect([...seen].filter((views) => views.includes("Article"))).toEqual([]);
    // Its stylesheet is on the page by the time it is.
    expect(document.getElementById("basket.css")).not.toBeNull();
  });

  test("asked early: one request, no handler run, and the chunks beside the data", async () => {
    await open("/", ["/basket", "/basket/7", "/basket/7/history", "/prices"]);
    await early();
    // `/prices` is this page's own.
    expect(asked(/__gemi__/)).toEqual([
      "/__gemi__/routes.json?for=%2Fbasket&for=%2Fbasket%2F7&for=%2Fbasket%2F7%2Fhistory",
    ]);
    expect(ran).toEqual([]);
    expect(imported).toEqual([]);

    gate = () => new Promise(() => {});
    await click("/basket/7");
    expect(imported).toEqual(expect.arrayContaining(["Shop", "Item"]));
  });

  test("a part is sent once", async () => {
    await open("/", ["/basket", "/basket/7", "/"]);
    await click("/basket");
    await click("/basket/7");
    await click("/");
    await click("/basket");
    const sent = requests.filter(({ path }) => /^\/basket\.json/.test(path));
    expect(sent[0].headers.get("x-gemi-parts")!.split(",")).toHaveLength(1);
    expect(sent[1].headers.get("x-gemi-parts")!.split(",")).toHaveLength(3);
    expect(shown()).toBe("Shop > Basket");
  });

  test("while the early request is still on its way", async () => {
    await open("/", ["/basket"]);
    let answer!: () => void;
    gate = (path) =>
      path.startsWith("/__gemi__") ? new Promise<void>((resolve) => (answer = resolve)) : undefined;
    await early();
    await click("/basket");
    expect(shown()).toBe("Shop > Basket");
    await act(async () => answer());
    await wait(20);
    expect(shown()).toBe("Shop > Basket");
    await click("/basket");
    expect(shown()).toBe("Shop > Basket");
  });

  test("when the early request fails", async () => {
    await open("/", ["/basket", "/prices"]);
    gate = (path) => {
      if (path.startsWith("/__gemi__")) throw new TypeError("offline");
    };
    await early();
    await click("/basket");
    expect(shown()).toBe("Shop > Basket");
  });
});

describe("a guess", () => {
  test("that was right: the wildcard's page, with its params", async () => {
    await open("/", ["/hello"]);
    await click("/hello");
    expect(shown()).toBe("Site > Article");
    expect(box.querySelector("p")!.textContent).toBe("hello");
  });

  test("is not enough for a shallow navigation to another path", async () => {
    await open("/hello", ["/hello"]);
    // `/basket` and `/news` both look like `/:slug` from here.
    await click("#shallow-basket");
    expect(shown()).toBe("Shop > Basket");
    await click("/hello");
    await click("#shallow-slug");
    expect(shown()).toBe("Site > Article");
    expect(box.querySelector("p")!.textContent).toBe("news");
  });

  test("a shallow navigation on the same path asks nobody", async () => {
    await open("/", []);
    await click("#shallow-search");
    expect(requests).toEqual([]);
    expect(page.location.search).toBe("?tab=2");
    expect(shown()).toBe("Site > Home");
  });
});

describe("what is not a page for the router", () => {
  test("a file, a static page and an api address load in full, and run once at most", async () => {
    await open("/", ["/report.pdf", "/about", "/api/export"]);
    await click("/report.pdf");
    expect(fullLoads).toBe(1);
    expect(ran).toEqual([]);
    await click("/about");
    expect(fullLoads).toBe(2);
    const before = requests.length;
    await click("/api/export");
    expect(fullLoads).toBe(3);
    expect(requests).toHaveLength(before);
    expect(shown()).toBe("Site > Home");
  });

  test("a path that is no route is the 404 view, and the way back works", async () => {
    await open("/", ["/a/b/c", "/prices"]);
    await click("/a/b/c");
    expect(shown()).toBe("404");
    await click("/prices");
    expect(shown()).toBe("Site > Prices");
  });

  test("a guarded page is the 404 view, and tells nothing of the section", async () => {
    await open("/", ["/admin/users"]);
    await early();
    expect(imported).toEqual([]);
    await click("/admin/users");
    expect(shown()).toBe("404");
    expect(imported).not.toContain("Users");
    expect(ran).toEqual([]);
  });

  test("the same page for whom the guard lets in", async () => {
    cookie = "admin=yes";
    await open("/", ["/admin/users"]);
    await early();
    await click("/admin/users");
    expect(shown()).toBe("AdminShell > Users");
  });

  test("a redirect into another router", async () => {
    await open("/", ["/old"]);
    await click("/old");
    await wait(40);
    expect(page.location.pathname).toBe("/basket/9");
    expect(shown()).toBe("Shop > Tabs > Item");
    expect(says("Item")).toBe('Item {"id":"9"}');
  });
});

describe("around it", () => {
  test("back and forward across routers", async () => {
    await open("/", ["/basket", "/basket/7/history"]);
    await click("/basket");
    await click("/basket/7/history");
    const step = async (by: number) => {
      await act(async () => {
        page.history.go(by);
        await new Promise((resolve) => setTimeout(resolve, 80));
      });
      return shown();
    };
    expect(await step(-1)).toBe("Shop > Basket");
    expect(await step(-1)).toBe("Site > Home");
    expect(await step(1)).toBe("Shop > Basket");
    expect(await step(1)).toBe("Shop > Tabs > History");
    expect(await step(-2)).toBe("Site > Home");
  });

  test("a prefetched page of another router commits without a second request", async () => {
    await open("/", ["/basket/7"]);
    const link = box.querySelector("a")!;
    await act(async () => {
      link.dispatchEvent(new page.MouseEvent("mouseover", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(asked(/basket\/7\.json/)).toHaveLength(1);
    expect(imported).toEqual(expect.arrayContaining(["Shop", "Tabs", "Item"]));
    await click("/basket/7");
    expect(shown()).toBe("Shop > Tabs > Item");
    expect(asked(/basket\/7\.json/)).toHaveLength(1);
  });

  test("a page opened deep in one router reaches the others", async () => {
    await open("/basket/7/history", ["/", "/basket", "/hello"]);
    expect(shown()).toBe("Shop > Tabs > History");
    for (const [to, views] of [["/", "Site > Home"], ["/basket", "Shop > Basket"], ["/hello", "Site > Article"]]) {
      await click(to);
      expect(shown()).toBe(views);
    }
  });

  test("a 404 page and a refused page are ways in", async () => {
    await open("/no/such/page", ["/basket"]);
    expect(shown()).toBe("404");
    await click("/basket");
    expect(shown()).toBe("Shop > Basket");
  });

  test("under a locale", async () => {
    await open("/de-DE", ["/basket", "/prices"], localeApp);
    await early();
    expect(asked(/__gemi__/)).toEqual(["/__gemi__/routes.json?for=%2Fbasket"]);
    await click("/basket");
    expect(page.location.pathname).toBe("/de-DE/basket");
    expect(shown()).toBe("Shop > Basket");
    await click("/prices");
    expect(page.location.pathname).toBe("/de-DE/prices");
    expect(shown()).toBe("Site > Prices");
  });

  test("a link that writes its locale itself, and one to another site", async () => {
    await open("/", ["/de-DE/basket", "https://elsewhere.test/basket"], localeApp);
    await early();
    expect(asked(/__gemi__/)).toEqual(["/__gemi__/routes.json?for=%2Fbasket"]);
    await click("/de-DE/basket");
    expect(page.location.pathname).toBe("/de-DE/basket");
    expect(shown()).toBe("Shop > Basket");
  });

  test("the later of two clicks is the page that stays", async () => {
    await open("/", ["/basket", "/prices"]);
    let answer!: () => void;
    gate = (path) =>
      path === "/basket.json" ? new Promise<void>((resolve) => (answer = resolve)) : undefined;
    await click("/basket");
    await click("/prices");
    expect(shown()).toBe("Site > Prices");
    await act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(page.location.pathname).toBe("/prices");
    expect(shown()).toBe("Site > Prices");
  });
});
