import type { Action, History } from "history";
import { createBrowserHistory } from "./browserHistory";
import { applyDocumentNonce } from "./cspNonce";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from "react";
import { Subject } from "../utils/Subject";
import { urlPattern as createURLPattern } from "./urlPattern";
import { ProgressManager } from "./ProgressManager";
import { HttpReload } from "./HttpReload";
import type { Breadcrumb } from "./useBreadcrumbs";
import type { RouteState } from "./RouteStateContext";
import { I18nContext } from "./I18nContext";
import { PrefetchCache } from "./PrefetchCache";
import { routeDataUrl } from "./helpers/routeDataUrl";
import { splitLocalePrefix } from "../i18n/localePrefix";
import { applyParams } from "../utils/applyParams";
import { decodePathParams } from "../utils/pathParams";
import { compareRouteSpecificity } from "../utils/routeSpecificity";
import { isRoutePayloadResponse, readSettledRoutePayload } from "./helpers/readRoutePayload";
import { loadViewModule } from "./ComponentContext";
import { otherBuild } from "./chunkLoadRecovery";
import { ServerDataContext } from "./ServerDataProvider";
import { currentEntryKey, entryKey, manageScroll, saveScroll } from "./scrollRestoration";

export interface PrefetchTarget {
  /** Concrete pathname, without the locale segment. */
  pathname: string;
  /** Query string including the leading `?`, or empty. */
  search?: string;
  /** `/tr-TR` style prefix, or empty for the default locale. */
  localeSegment?: string;
}

interface ClientRouterContextValue {
  viewEntriesSubject: Subject<string[]>;
  history: History | null;
  updatePageData: (
    pageData: Record<string, unknown>,
    breadcrumbs: Record<string, Breadcrumb>,
  ) => void;
  getPageData: (key: string, pathname: string) => Record<string, unknown>;
  getScrollPosition: (path: string) => number;
  getViewPathsFromPathname: (pathname: string) => string[];
  getRoutePathnameFromHref: (href: string) => string | null;
  isNavigatingSubject: Subject<boolean>;
  setNavigationAbortController: (controller: AbortController) => void;
  progressManager: ProgressManager;
  fetchRouteCSS: (routePath: string) => Promise<void>;
  preloadRouteModules: (routePath: string) => void;
  prefetchRoute: (target: PrefetchTarget) => Promise<void>;
  takePrefetched: (url: string) => Promise<unknown> | null;
  clearPrefetchCache: () => void;
  breadcrumbsCache: Map<string, Breadcrumb>;
  routerSubject: Subject<RouteState>;
  urlLocaleSegment: string | null;
}

export const ClientRouterContext = createContext(
  {} as ClientRouterContextValue,
);

interface ClientRouterProviderProps {
  pathname: string;
  routeManifest: Record<string, string[]>;
  cssManifest: Record<string, string[]>;
  modulePreloadManifest: Record<string, string[]>;
  /** The client build's asset base; `/` when the payload carries none. */
  assetBase?: string;
  pageData: Record<string, unknown>;
  currentPath: string;
  urlLocaleSegment: string | null;
  params: Record<string, string>;
  searchParams: string;
  is404: boolean;
  is500: boolean;
  breadcrumbs: Record<string, Breadcrumb>;
}

/** One instance, so effects keyed on the locale list do not re-run each render. */
const NO_LOCALES: string[] = [];

export const ClientRouterProvider = (
  props: PropsWithChildren<ClientRouterProviderProps>,
) => {
  const {
    children,
    pathname,
    currentPath,
    is404,
    is500,
    routeManifest,
    cssManifest,
    modulePreloadManifest,
    assetBase = "/",
    pageData,
    params,
    searchParams,
    breadcrumbs,
    urlLocaleSegment,
  } = props;
  const navigationAbortControllerRef = useRef(new AbortController());
  const [isNavigatingSubject] = useState(() => {
    return new Subject<boolean>(false);
  });

  const i18nContext = useContext(I18nContext);
  // `.static()` routes: there is no client router on the other side to render
  // them into, so a navigation there is a full page load.
  const { staticRoutes, i18n, buildId } = useContext(ServerDataContext);
  // Views out of locale routing (`localeRouting: "off"`) have no locale in
  // their URLs: none is read off a path, and links get none prepended.
  const localeRouted = i18n?.localeRouting !== "off";
  const supportedLocales = localeRouted ? (i18nContext.supportedLocales ?? NO_LOCALES) : NO_LOCALES;
  const locale = localeRouted ? i18nContext.locale : null;
  const staticRoutesRef = useRef(new Set<string>(staticRoutes ?? []));

  const [progressManager] = useState(new ProgressManager(isNavigatingSubject));
  const [prefetchCache] = useState(() => new PrefetchCache());
  const pageDataRef = useRef(structuredClone(pageData));
  const scrollHistoryRef = useRef<Map<string, number>>(new Map());
  /** Hrefs already announced; `null` until seeded from the shell's own hints. */
  const preloadedModulesRef = useRef<Set<string> | null>(null);
  const breadcrumbsCache = useRef<Map<string, Breadcrumb>>(
    new Map(Object.entries(breadcrumbs)),
  );

  const initalViewEntries = is404
    ? ["404"]
    : is500
      ? ["500"]
      : (routeManifest[pathname] ?? ["404"]);
  const viewEntriesSubject = useRef(new Subject<string[]>(initalViewEntries));

  const [routerSubject] = useState(() => {
    return new Subject<RouteState>({
      views: initalViewEntries,
      params,
      search: searchParams,
      state: {},
      // The same shapes the history listener below writes on a client
      // navigation (#1134): `pathname` is the URL that was requested, without
      // its locale segment, and `routePath` the matched route's template. The
      // server sends them the other way round (`router.pathname` is the
      // template, `router.currentPath` the URL).
      //
      // A 404 document matched no route, so it has no template, and the `404`
      // view reads the path that was requested (#952). A payload without
      // `currentPath` (a hand-built one) resolves the template instead.
      pathname:
        currentPath || is404
          ? splitLocalePrefix(currentPath || "/", urlLocaleSegment ? [urlLocaleSegment] : [])
              .pathname
          : applyParams(pathname ?? "/", params ?? {}) || "/",
      hash: "",
      action: null as Action | null,
      key: typeof window === "undefined" ? undefined : currentEntryKey(),
      routePath: is404 ? "" : pathname,
      locale,
    });
  });

  const [history] = useState<History | null>(() => {
    let history: History | null = null;

    if (typeof window !== "undefined") {
      history = createBrowserHistory();
    }
    return history;
  });

  const findMatchingRouteFromParams = useMemo(
    () => (pathname: string) => {
      let routePath = pathname.replace("/en-US", "").replace("/tr-TR", "");
      routePath = routePath === "" ? "/" : routePath;
      const candidates: string[] = [];
      for (const route of Object.keys(routeManifest)) {
        const urlPattern = createURLPattern(route);
        if (urlPattern.test({ pathname: routePath })) {
          candidates.push(route);
        }
      }
      return candidates.sort(compareRouteSpecificity)[0];
    },
    [routeManifest],
  );

  const getViewPathsFromPathname = useMemo(
    () => (pathname: string) => {
      const route = findMatchingRouteFromParams(pathname);
      return routeManifest[route] ?? [];
    },
    [findMatchingRouteFromParams, routeManifest],
  );

  const getRoutePathnameFromHref = useMemo(
    () => (href: string) => {
      const route = findMatchingRouteFromParams(href);
      return route;
    },
    [findMatchingRouteFromParams],
  );

  const getParams = useMemo(
    () => (pathname: string) => {
      const route = findMatchingRouteFromParams(pathname);
      const urlPattern = createURLPattern(route);
      // Decoded once after matching, as the server's `matchViewRoute` does, so
      // a refresh and an in-app navigation hand a view the same ID (#1322).
      // A malformed escape gets no params: the server matches no route for
      // it, and the `.json` envelope's `is404` brings up the `404` view.
      return decodePathParams(urlPattern.exec({ pathname })?.pathname.groups ?? {}) ?? {};
    },
    [findMatchingRouteFromParams],
  );

  useEffect(() => manageScroll(), []);

  useEffect(() => {
    // Returned, so a re-run (deps changing, StrictMode) does not leave a
    // second listener announcing every navigation twice.
    return history?.listen(({ location, action }) => {
      saveScroll();
      // A whole leading segment only: `/de-DE-shop` is a route, not `de-DE`.
      const { locale: _locale, pathname: _pathname } = splitLocalePrefix(
        location.pathname,
        supportedLocales,
      );
      const routePath = getRoutePathnameFromHref(_pathname);
      if (routePath && staticRoutesRef.current.has(routePath)) {
        // `replace`, not `assign`: history already holds the entry for this
        // URL, pushed by the navigation that got us here.
        window.location.replace(location.pathname + location.search + location.hash);
        return;
      }
      routerSubject.next({
        views: getViewPathsFromPathname(_pathname),
        params: getParams(_pathname),
        search: location.search,
        state: location.state as Record<string, unknown>,
        pathname: _pathname,
        action,
        routePath,
        hash: location.hash,
        locale: _locale,
        key: entryKey(location),
      });
    });
  }, [
    supportedLocales,
    history,
    routerSubject,
    getParams,
    getRoutePathnameFromHref,
    getViewPathsFromPathname,
  ]);

  const updatePageData = (
    newPageData: Record<string, unknown>,
    breadcrumbs: Record<string, Breadcrumb>,
  ) => {
    const [key, value] = Object.entries(newPageData)[0];
    if (!pageDataRef.current?.[key]) {
      pageDataRef.current[key] = {};
    }
    for (const b in breadcrumbs) {
      breadcrumbsCache.current.set(b, breadcrumbs[b]);
    }

    pageDataRef.current[key] = value;
  };

  const getPageData = (key: string, pathname: string) => {
    return pageDataRef.current[pathname]?.[key];
  };

  const setNavigationAbortController = (controller: AbortController) => {
    navigationAbortControllerRef.current.abort();
    navigationAbortControllerRef.current = controller;
  };

  const fetchRouteCSS = async (routePath: string) => {
    const views = routeManifest[routePath];
    if (!views) {
      return;
    }
    const cssFiles = views
      .flatMap((view) => {
        return cssManifest?.[view];
      })
      .filter(Boolean)
      .filter((file) => !document.getElementById(file));

    if (cssFiles.length === 0) {
      return;
    }

    async function fetchCSS(path: string) {
      const response = await fetch(`${assetBase}${path}`);
      const content = response.text();
      return {
        content,
        id: path,
      };
    }
    const result = await Promise.all(cssFiles?.map((file) => fetchCSS(file)));
    for (const { content, id } of result) {
      const style = document.createElement("style");
      style.id = id;
      applyDocumentNonce(style);
      style.textContent = await content;
      document.head.appendChild(style);
    }
  };

  /**
   * Announces every chunk a navigation to `routePath` will import.
   *
   * `loadViewModule` starts each view's own chunk, but a chunk's static
   * imports are discoverable only once it has arrived and parsed — so a
   * `layout -> view -> components` route still costs a round trip per level on
   * every navigation, holding the transition open for exactly the interval the
   * shell's head hints remove from the first load (#352). These are the same
   * per-view lists the shell renders, shipped in the document payload.
   *
   * `modulepreload` rather than `import()`: it fills the HTTP cache without
   * evaluating anything, so warming a link that is never clicked costs a
   * download and no side effects.
   */
  const preloadRouteModules = (routePath: string) => {
    if (typeof document === "undefined") {
      return;
    }
    if (!preloadedModulesRef.current) {
      // Seeded from the document because the shell already announced the
      // landing route's chunks — re-announcing them would append dead
      // <link> elements on every navigation back to it.
      preloadedModulesRef.current = new Set(
        Array.from(
          document.querySelectorAll('link[rel="modulepreload"]'),
          (link) => link.getAttribute("href") ?? "",
        ),
      );
    }
    const preloaded = preloadedModulesRef.current;

    for (const view of routeManifest[routePath] ?? []) {
      for (const href of modulePreloadManifest?.[view] ?? []) {
        if (preloaded.has(href)) {
          continue;
        }
        preloaded.add(href);
        const link = document.createElement("link");
        link.rel = "modulepreload";
        link.href = href;
        applyDocumentNonce(link);
        document.head.appendChild(link);
      }
    }
  };

  /**
   * Warms everything a navigation to `target` would need: the route's page
   * data, its stylesheets and its component chunks.
   *
   * The payload is requested *without* the partial-render header, because the
   * route on screen when the link is prefetched is not necessarily the one it
   * will be clicked from — a partial response computed against the wrong base
   * has nothing sound to merge onto. A full payload is always safe to commit.
   *
   * It carries `Purpose: prefetch` so applications can tell speculative traffic
   * from a real visit — a route's handlers run either way, and a `viewport`
   * page multiplies that by the number of links on it.
   */
  const prefetchRoute = async (target: PrefetchTarget) => {
    if (typeof window === "undefined") {
      return;
    }
    const { pathname, search = "", localeSegment = "" } = target;
    const routePath = getRoutePathnameFromHref(pathname);
    if (!routePath || staticRoutesRef.current.has(routePath)) {
      return;
    }

    const url = routeDataUrl({ pathname, search, localeSegment });

    // Alongside the payload rather than joined to it: a stylesheet that 404s
    // must not throw away page data that arrived perfectly well.
    fetchRouteCSS(routePath).catch(() => {});
    preloadRouteModules(routePath);
    // Through `loadViewModule` so each view's `Loading`/`Error`
    // exports are registered by the time the route commits.
    // A failure here is nobody's yet: the navigation that needs the chunk
    // meets it again and recovers then (see `ViewModulePurpose`).
    for (const view of routeManifest[routePath] ?? []) {
      loadViewModule(view, "prefetch").catch(() => {});
    }

    await prefetchCache.prime(url, async () => {
      const response = await fetch(url, {
        headers: { Purpose: "prefetch" },
      });
      // Another build's data is not kept: the navigation fetches it again and
      // meets the mismatch there (#1056).
      if (!isRoutePayloadResponse(response) || otherBuild(response, buildId)) {
        return null;
      }
      // A page that answered "too many requests" or "unavailable" (#1456)
      // is a moment's answer: the navigation asks again rather than show a
      // copy warmed earlier.
      if (response.status === 429 || response.status >= 500) {
        return null;
      }
      // The settled aggregate: every streamed query result merged back into
      // the envelope's `prefetchedData` — a warmed payload is stored whole,
      // exactly as the blocking response used to arrive (#290).
      return await readSettledRoutePayload(response);
    });
  };

  return (
    <ClientRouterContext.Provider
      value={{
        isNavigatingSubject,
        prefetchRoute,
        takePrefetched: (url: string) => prefetchCache.take(url),
        clearPrefetchCache: () => prefetchCache.clear(),
        getViewPathsFromPathname,
        history,
        getScrollPosition: (path: string) => {
          return scrollHistoryRef.current.get(path) || 0;
        },
        viewEntriesSubject: viewEntriesSubject.current,
        updatePageData,
        getPageData,
        getRoutePathnameFromHref,
        setNavigationAbortController,
        progressManager,
        fetchRouteCSS,
        preloadRouteModules,
        breadcrumbsCache: breadcrumbsCache.current,
        routerSubject,
        urlLocaleSegment,
      }}
    >
      {children}
      {/* @ts-ignore */}
      {import.meta.hot && <HttpReload />}
    </ClientRouterContext.Provider>
  );
};
