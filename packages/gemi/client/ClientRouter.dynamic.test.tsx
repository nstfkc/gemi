import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, useEffect, useRef, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";

import { App } from "../app/App";
import { AuthManager } from "../auth/AuthManager";
import { UserProvider } from "../auth/UserProvider";
import { ApiRouter } from "../http/ApiRouter";
import type { HttpRequest } from "../http/HttpRequest";
import { ViewRouter, type RouteBuilder, type ViewRoutes } from "../http/ViewRouter";
import { Kernel } from "../kernel";
import { Query } from "../facades/Prefetch";
import { ServiceProvider } from "../support/ServiceProvider";
import { ClientRouter } from "./ClientRouter";
import { __resetChunkLoadRecovery } from "./chunkLoadRecovery";
import { createRoot } from "./createRoot";
import { Link } from "./Link";
import { ServerDataContext } from "./ServerDataProvider";
import { useInvalidate } from "./useInvalidate";
import { useLocation } from "./useLocation";
import { useNavigate } from "./useNavigate";
import { useQuery } from "./useQuery";

/**
 * Pages of a `this.dynamic(loadConfig)` in the browser: the document the real
 * `App.fetch` renders is hydrated, every request its router makes goes back to
 * `App.fetch`, and the site is published over in between.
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

const view = (name: string) =>
  function View(props: { says?: string; children?: ReactNode }) {
    useEffect(() => {
      mounted.push(name);
    }, []);
    return (
      <div data-view={name} data-says={props.says ?? ""}>
        {name === "Outer" && <Nav />}
        {props.children}
      </div>
    );
  };
const names = ["Outer", "SignIn", "Header", "Sidebar", "Tabs", "Page", "Record", "Counts", "404"];
const viewImportMap: any = Object.fromEntries(names.map((name) => [name, view(name)]));

/** The layout of the docs' "Refresh a layout's data on navigation". */
viewImportMap.Counts = function Counts(props: { children?: ReactNode }) {
  const { data } = useQuery("/counts" as never) as { data?: { unread: number } };
  const { pathname } = useLocation();
  const invalidate = useInvalidate();
  const last = useRef(pathname);
  useEffect(() => {
    if (last.current === pathname) return;
    last.current = pathname;
    invalidate("/counts" as never);
  }, [pathname, invalidate]);
  useEffect(() => {
    mounted.push("Counts");
  }, []);
  return (
    <div data-view="Counts" data-says={String(data?.unread)}>
      {props.children}
    </div>
  );
};
let unread = 0;

let links: string[] = [];
function Shallow() {
  const { push } = useNavigate();
  return (
    <button id="shallow" onClick={() => void push("/news" as never, { shallow: true } as never)} />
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

const on = (name: string) => (req: HttpRequest<any, any>) => {
  ran.push(name);
  return { says: `${name} ${JSON.stringify(req.params)}` };
};

/** The site at each of its publications. */
const versions: ((r: RouteBuilder) => ViewRoutes)[] = [
  (r) => ({
    "/": r.layout("Header", on("Header"), {
      "/": r.view("Page", on("home")),
      "/about": r.view("Page", on("about")),
      "/clients/:id": r.layout("Tabs", on("Tabs"), {
        "/": r.view("Record", on("client")),
        "/invoices": r.view("Record", on("invoices")),
      }),
    }),
    "/app": r.layout("Sidebar", on("Sidebar"), { "/": r.view("Page", on("app")) }),
    "/old": r.redirect(() => ({ destination: "/clients/9" }) as any),
    "/plain": r.view("Page").static(),
  }),
  // `/about` moves to another layout and view, `/clients` is gone, `/news` is new.
  (r) => ({
    "/": r.layout("Header", on("Header 2"), { "/": r.view("Page", on("home 2")), "/news": r.view("Page", on("news 2")) }),
    "/about": r.layout("Sidebar", on("Sidebar 2"), { "/": r.view("Record", on("about 2")) }),
  }),
  // Layouts whose data changes with the pages in them.
  (r) => ({
    "/": r
      .layout("Header", () => ({ says: String(unread) }), {
        "/": r.view("Page", on("home")),
        "/read": r.view("Page", on("read")),
      })
      .alwaysRun(),
    "/inbox": r.layout("Counts", () => Query.prefetch("/counts" as never) as never, {
      "/": r.view("Page", on("inbox")),
      "/read": r.view("Page", on("inbox read")),
    }),
  }),
];
let published = 0;

class RootRouter extends ViewRouter {
  routes = {
    "/": this.layout("Outer", on("Outer"), {
      "/sign-in": this.view("SignIn", on("SignIn")),
      "(site)/": this.dynamic(
        (_req, r) => {
          const version = published;
          return { version: `v${version}`, routes: () => versions[version](r) };
        },
        { views: ["Header", "Sidebar", "Tabs", "Page", "Record", "Counts"] },
      ),
    }),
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
  routes = { "/counts": this.get(() => ({ unread })) } as any;
}
const app = new App({
  kernel: class extends Kernel {
    protected providers = [AuthProvider];
    config = {
      route: {
        api: { rootRouter: Api },
        view: { root: createRoot(RootLayout as any), rootRouter: RootRouter },
      },
    } as any;
  },
});
app.setClientBuild({
  chunks: Object.fromEntries(names.map((name) => [name, `/assets/${name}.js`])),
  css: { Sidebar: ["sidebar.css"] },
  preload: {},
});

interface Asked {
  path: string;
  headers: Headers;
}
let requests: Asked[] = [];
/** What a request waits for before the server sees it. */
let gate: (path: string) => Promise<unknown> | void = () => {};
/** What its answer waits for on the way back. */
let slowAnswer: (path: string) => Promise<unknown> | void = () => {};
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
    const answer = await server.fetch(new Request(url, { ...init, headers }));
    await slowAnswer(url.pathname);
    return answer;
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
  slowAnswer = () => {};
  cookie = "";
  published = 0;
  fullLoads = 0;
});
afterEach(() => {
  act(() => root?.unmount());
  box?.remove();
  expect(recovered).toEqual([]);
});

describe("inside one version", () => {
  test("nested layouts stay mounted, and their handlers are skipped", async () => {
    await open("/", ["/about", "/clients/7", "/clients/7/invoices", "/app"]);
    expect(shown()).toBe("Outer > Header > Page");
    await click("/about");
    expect(says("Page")).toBe("about {}");
    expect(ran).toEqual(["about"]);
    await click("/clients/7");
    mounted = [];
    ran = [];
    await click("/clients/7/invoices");
    expect(shown()).toBe("Outer > Header > Tabs > Record");
    expect(says("Record")).toBe('invoices {"id":"7"}');
    expect(ran).toEqual(["invoices"]);
    expect(mounted).not.toContain("Tabs");
    await click("/app");
    expect(shown()).toBe("Outer > Sidebar > Page");
    expect(document.getElementById("sidebar.css")).not.toBeNull();
    expect(mounted).not.toContain("Outer");
    expect(fullLoads).toBe(0);
  });

  test("a page it has starts its chunks before the answer", async () => {
    await open("/", ["/clients/7"]);
    gate = () => new Promise(() => {});
    await click("/clients/7");
    expect(imported).toEqual(expect.arrayContaining(["Tabs", "Record"]));
  });

  test("in from the app's own page, and out again: what is around the mount stays", async () => {
    await open("/sign-in", ["/clients/7", "/sign-in"]);
    await early();
    expect(asked(/__gemi__/)).toHaveLength(1);
    await click("/clients/7");
    expect(shown()).toBe("Outer > Header > Tabs > Record");
    await click("/sign-in");
    expect(shown()).toBe("Outer > SignIn");
    await click("/clients/7");
    expect(shown()).toBe("Outer > Header > Tabs > Record");
    expect(mounted).not.toContain("Outer");
    expect(ran).not.toContain("Outer");
  });

  test("redirects, static pages and paths it has not", async () => {
    await open("/", ["/old", "/plain", "/nothing"]);
    await click("/old");
    await wait(40);
    expect(page.location.pathname).toBe("/clients/9");
    expect(shown()).toBe("Outer > Header > Tabs > Record");
    await click("/plain");
    expect(fullLoads).toBe(1);
    await click("/nothing");
    expect(shown()).toBe("404");
  });
});

describe("a layout whose data changes with the pages in it", () => {
  beforeEach(() => {
    published = 2;
    unread = 3;
  });

  test("alwaysRun() brings it new data and keeps it mounted", async () => {
    await open("/", ["/read"]);
    expect(says("Header")).toBe("3");
    unread = 2;
    await click("/read");
    expect(says("Page")).toBe("read {}");
    expect(says("Header")).toBe("2");
    expect(mounted).not.toContain("Header");
  });

  test("a query of its own is read again, without its handler", async () => {
    await open("/inbox", ["/inbox/read"]);
    expect(says("Counts")).toBe("3");
    expect(asked(/counts/)).toEqual([]);
    unread = 2;
    await click("/inbox/read", 120);
    expect(says("Page")).toBe("inbox read {}");
    expect(says("Counts")).toBe("2");
    expect(asked(/counts/)).toHaveLength(1);
    expect(mounted).not.toContain("Counts");
  });
});

describe("a publish while the page is open", () => {
  test("the next click has the new site's layouts and data, without a reload", async () => {
    await open("/", ["/about", "/"]);
    published = 1;
    await click("/about");
    expect(shown()).toBe("Outer > Sidebar > Record");
    expect(says("Record")).toBe("about 2 {}");
    expect(ran).toEqual(["Sidebar 2", "about 2"]);
    await click("/");
    expect(says("Header")).toBe("Header 2 {}");
    expect(fullLoads).toBe(0);
  });

  test("the same layout is not kept across it: its props are the old site's", async () => {
    await open("/about", ["/"]);
    published = 1;
    await click("/");
    expect(says("Header")).toBe("Header 2 {}");
    expect(mounted).not.toContain("Outer");
  });

  test("the routes it took away are forgotten, the ones it brought known", async () => {
    await open("/", ["/clients/7", "/", "/news"]);
    published = 1;
    await click("/");
    await click("/news");
    expect(says("Page")).toBe("news 2 {}");
    imported = [];
    await click("/clients/7");
    expect(imported).toEqual([]);
    expect(shown()).toBe("404");
  });

  test("a rollback is a publish: the old routes come back whole", async () => {
    await open("/", ["/about", "/clients/7", "/news"]);
    published = 1;
    await click("/about");
    published = 0;
    await click("/about");
    await click("/clients/7");
    expect(shown()).toBe("Outer > Header > Tabs > Record");
    await click("/about");
    expect(shown()).toBe("Outer > Header > Page");
    await click("/news");
    expect(shown()).toBe("404");
  });

  test("links asked about after it wait for the click", async () => {
    await open("/sign-in", ["/about", "/clients/7"]);
    await click("/clients/7");
    published = 1;
    links = ["/about", "/news"];
    await click("/about");
    expect(shown()).toBe("Outer > Sidebar > Record");
    await early();
    await click("/news");
    expect(says("Page")).toBe("news 2 {}");
  });

  test("a page fetched on hover before it still shows, and the next is the new site's", async () => {
    await open("/", ["/about", "/"]);
    const link = [...box.querySelectorAll("a")].find((a) => a.textContent === "/about")!;
    await act(async () => {
      link.dispatchEvent(new page.MouseEvent("mouseover", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    published = 1;
    await click("/about");
    expect(says("Page")).toBe("about {}");
    await click("/");
    expect(says("Header")).toBe("Header 2 {}");
    expect(says("Page")).toBe("home 2 {}");
  });

  test("back and forward over it", async () => {
    await open("/", ["/about", "/clients/7"]);
    await click("/clients/7");
    published = 1;
    await click("/about");
    const step = async (by: number) => {
      await act(async () => {
        page.history.go(by);
        await new Promise((resolve) => setTimeout(resolve, 80));
      });
      return shown();
    };
    expect(await step(-1)).toBe("404");
    expect(await step(-1)).toBe("Outer > Header > Page");
    expect(says("Page")).toBe("home 2 {}");
    expect(await step(2)).toBe("Outer > Sidebar > Record");
  });

  test("a shallow navigation to a page only the new site has is fetched", async () => {
    await open("/", []);
    published = 1;
    await click("#shallow");
    expect(says("Page")).toBe("news 2 {}");
  });

  test("routes learned from links on the app's own page are not kept across it", async () => {
    await open("/sign-in", ["/about", "/clients/7", "/news"]);
    await early();
    published = 1;
    await click("/about");
    expect(shown()).toBe("Outer > Sidebar > Record");
    await click("/news");
    expect(says("Page")).toBe("news 2 {}");
    imported = [];
    await click("/clients/7");
    expect(imported).toEqual([]);
    expect(shown()).toBe("404");
  });

  test("nor is what was asked before it and answered after", async () => {
    await open("/sign-in", ["/about", "/clients/7"]);
    let arrive = () => {};
    slowAnswer = (path) =>
      path.startsWith("/__gemi__/") ? new Promise<void>((resolve) => (arrive = resolve)) : undefined;
    await early();
    published = 1;
    await click("/about");
    arrive();
    await wait(20);
    imported = [];
    await click("/clients/7");
    expect(imported).toEqual([]);
    expect(shown()).toBe("404");
  });
});
