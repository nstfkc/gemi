/** @vitest-environment jsdom */
import { afterEach, describe, expect, test, vi } from "vitest";
import { act, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot, type Root } from "react-dom/client";

import { ClientRouter } from "./ClientRouter";
import { Link } from "./Link";
import { ServerDataContext, type ServerDataContextValue } from "./ServerDataProvider";
import { ViewRouter } from "../http/ViewRouter";
import { createComponentTree } from "../services/router/createComponentTree";
import { createRouteManifest } from "../services/router/createRouteManifest";

// Vitest's `import.meta.hot` has `on` but no `off`, so the dev-only reload
// listener throws on unmount. It plays no part in what is tested here.
vi.mock("./HttpReload", () => ({ HttpReload: () => null }));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * #1464: the root layout renders outside the per-view route state, so a `Link`
 * there has no current pathname. 0.260.0 passed that `undefined` to
 * `canonicalPath`, which threw and blanked the page, server and client.
 */

function Home() {
  return <p data-view="Home">home</p>;
}
function NotFound() {
  return <p data-view="404">not found</p>;
}

const viewImportMap = { Home, 404: NotFound } as any;

class AppRouter extends ViewRouter {
  routes = {
    "/": this.view("Home"),
  };
}

const componentTree = [["404", []], ...createComponentTree({ "/": AppRouter })] as any;
const routeManifest = createRouteManifest({ "/": AppRouter });

const value = {
  routeManifest,
  pageData: { "/": { Home: {} } },
  breadcrumbs: {},
  prefetchedData: {},
  router: {
    pathname: "/",
    params: {},
    currentPath: "/",
    is404: false,
    searchParams: "",
    urlLocaleSegment: null,
    domain: null,
  },
  i18n: {
    dictionary: {},
    currentLocale: "en-US",
    supportedLocales: ["en-US"],
    defaultLocale: "en-US",
  },
  componentTree,
  auth: { user: null },
  features: {},
  __csrf: "",
  cssManifest: {},
  modulePreloadManifest: {},
  meta: {},
  appId: "test",
} as unknown as ServerDataContextValue;

function RootLayout(props: { children: ReactNode }) {
  return (
    <>
      <nav>
        <Link href={"/about" as never} data-nav="about">
          About
        </Link>
      </nav>
      {props.children}
    </>
  );
}

function App() {
  return (
    <ServerDataContext.Provider value={value}>
      <ClientRouter viewImportMap={viewImportMap} RootLayout={RootLayout} />
    </ServerDataContext.Provider>
  );
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  window.history.replaceState(null, "", "/");
});

describe("a Link in the root layout (#1464)", () => {
  test("renders on the server and hydrates", async () => {
    window.history.replaceState(null, "", "/");
    container = document.createElement("div");
    document.body.appendChild(container);
    container.innerHTML = renderToString(<App />);

    const link = () => container!.querySelector('[data-nav="about"]');
    expect(link()?.getAttribute("href"), "server").toBe("/about");
    expect(container.querySelector('[data-view="Home"]'), "server view").not.toBeNull();

    const errors: unknown[] = [];
    await act(async () => {
      root = hydrateRoot(container!, <App />, {
        onRecoverableError: (e) => errors.push(e),
        onUncaughtError: (e) => errors.push(e),
      });
    });

    expect(errors).toEqual([]);
    expect(link()?.getAttribute("href"), "client").toBe("/about");
    expect(container.querySelector('[data-view="Home"]'), "client view").not.toBeNull();
  });
});
