// The client router's `URLPattern` on a runtime without one (#1162). The
// browser loads it on demand instead; see `client/urlPattern.ts`.
import "urlpattern-polyfill";
import { HttpRequest } from "../../http";
import { GEMI_REQUEST_BREAKER_ERROR, RespondWith, respondWithResponse } from "../../http/Error";
import { type CarriedContext, ensureSessionId, RequestContext } from "../../http/requestContext";
import type { RouterMiddleware } from "../../http/Router";
import {
  type FlatViewRoutes,
  type ViewRouteExec,
} from "./createFlatViewRoutes";
import {
  viewRouteConfigDefaults,
  type LocaleRouting,
  type ThemeConfig,
  type ViewRouteConfig,
} from "./config";
import { DEFAULT_THEME_COOKIE, isTheme, themeScriptSource, type ThemeData } from "../../client/theme";
import { resolvePartialRender } from "./planPartialRender";
import {
  isViewDataPath,
  isViewOgPath,
  matchViewRoute,
  type ViewRouteMatch,
} from "./matchViewRoute";
import { requestDomain, setRequestDomain } from "../../http/requestDomain";
import { PARTIAL_RENDER_HEADER, type PartialRenderInfo } from "../../utils/partialRender";
import { cloneElement, createElement, Fragment, type ReactElement } from "react";
import { documentChildren } from "../../client/documentTree";

import { createFileResponse, type FileOutput, type ViewRoutes } from "../../http/ViewRouter";
import { ViewRouteTables, type ViewRouteTable } from "./ViewRouteTable";
import { NO_CLIENT_BUILD, type ClientBuild } from "./routeParts";
import {
  MAX_ASKED_PATHS,
  ROUTE_PARTS_HEADER,
  ROUTES_VERSION_HEADER,
  ROUTE_PARTS_PATH,
  type MatchedRoute,
  type RoutePart,
  type RoutePartsAnswer,
} from "../../utils/routePart";
import { createComponentTree } from "./createComponentTree";
import { flattenComponentTree } from "../../client/helpers/flattenComponentTree";
import type { ComponentTree } from "../../client/types";
import { Translator } from "../../i18n/Translator";
import { splitLocalePrefix } from "../../i18n/localePrefix";
import { resolveLocale } from "../../i18n/resolveLocale";
import { preloadDictionaries } from "../../i18n/dictionaryRegistry";
import { createDictionarySink } from "../../i18n/dictionarySink";
import { MiddlewareRegistry } from "../middleware/MiddlewareRegistry";
import { Log } from "../../facades/Log";
import { Lang } from "../../facades/Lang";
import { authViewRequirements, createAuthViewRouter } from "../../auth/routes";
import type { AuthConfig } from "../../auth/config";
import { KernelId } from "../kernel-id/KernelId";
import { FeatureManager } from "../features/FeatureManager";
import { app } from "../../foundation/app";
import { kernelContext } from "../../kernel/context";
import { ServerQueryStore, type StreamSummary } from "./ServerQueryStore";
import { isPolicyDeniedError, isRecordNotFoundError } from "../../orm/errors";
import { QueryError } from "../../client/QueryError";
import { policyDeniedResponse, policyDeniedView } from "./policyDenied";
import { createServerQueryFetcher } from "./serverQueryFetcher";
import { DomainRouter } from "./DomainRouter";
import { htmlSafeJson, injectQueryPayloads, isBotUserAgent } from "./streamQueryInjection";
import { createShellContentObserver, createShellContentReporter } from "./shellContentReport";
import { createRoutePayloadStream } from "./routePayloadStream";
import { loadSharp } from "../../support/sharp";
import type { StaticViewOptions } from "../../http/ViewRouter";
import { StaticRenderContext, createStaticRenderCollector } from "../../client/islands";
import {
  injectIslands,
  spliceIslandSlots,
  type DocumentScript,
  type IslandResolver,
  type StaticNavigationMarker,
} from "./staticDocument";
import { documentScriptSource } from "./documentScript";
import {
  applyStaticCacheControl,
  dropCookiesFromSharedCacheable,
  privateWhenNonced,
  privateWhenSettingCookies,
  staticCookiePolicy,
} from "./staticCache";
import { mergeContextIntoResponse } from "./ApiRouteDispatcher";
import { cspNonceOf, mintedCspNonce } from "../../http/cspNonce";
import { applyStrictCsp } from "./contentSecurityPolicy";

/**
 * `satori`, loaded on the first OG-image request rather than on import, for the
 * same reason `sharp` is (see `support/sharp.ts`): this module is reachable
 * from `gemi/services` through `RouteServiceProvider`, so a static import put
 * satori — and, one hop on, a font parser and an SVG layout engine — in the
 * module graph of every app and test that imported the barrel to reach
 * `CronJob` (#403).
 *
 * Rendering an OG image is a cold path by definition: a crawler asks for it
 * once and a CDN serves it afterwards.
 */
const loadSatori = async () => (await import("satori")).default;

/**
 * React's server renderer, loaded on the first render rather than on import.
 *
 * **Importing `react-dom/server.browser` keeps the process alive forever.** On
 * React 19.2.3 under Bun, that one import — nothing else, no render, no server
 * — is enough that the process never exits: `getActiveResourcesInfo()` comes
 * back empty, there are no timers, no sockets and an empty kqueue, and it hangs
 * anyway. `react-dom/server.node` does not do it. Reduced from #316's third
 * item, which reports the same hang from `await import("gemi/kernel")` and
 * predates the 0.51 line.
 *
 * That import sat at module scope here, and this module is reachable from
 * `gemi/kernel` through `RouteServiceProvider` — so *any* script that touched
 * the kernel inherited the hang and needed an explicit `process.exit()`. A
 * one-off migration, a seeder, a cron entry point, a CI check: all of them
 * loaded the SSR renderer to get a `Kernel` they were going to use for
 * something else entirely.
 *
 * Deferring it costs one already-resolved dynamic import on the first document
 * render and nothing after — `react-dom` is external in the framework build, so
 * this stays a runtime resolve out of the app's own `node_modules` exactly as
 * the static import was. A server renders, so it pays this once at first
 * request; a script that never renders no longer pays it at all, which is the
 * whole point.
 *
 * Wrapped rather than awaited at each call site so the three of them read
 * unchanged.
 *
 * The slot is cleared on failure so a rejection is not what gets memoised. A
 * missing `react-dom` is fatal either way — this is about the diagnostic, not
 * about recovery: caching the rejected promise would make every later render
 * report whatever the loader threw the first time, with no stack from the call
 * that actually failed.
 */
let serverRenderer:
  | Promise<{ renderToReadableStream: (...args: any[]) => Promise<any> }>
  | undefined;

const renderToReadableStream = async (...args: any[]): Promise<any> => {
  // @ts-ignore
  serverRenderer ??= import("react-dom/server.browser").catch((error) => {
    serverRenderer = undefined;
    throw error;
  });
  return (await serverRenderer).renderToReadableStream(...args);
};

/**
 * How long a document response may keep streaming before pending segments are
 * cut over to client rendering. One hung query must not hold the connection
 * open forever; the browser resolves whatever was aborted over `/api`.
 */
const STREAM_DEADLINE_MS = 10_000;

/**
 * `"no-locale"` in a route's (or its router's) middleware list takes it out of
 * locale routing, as `localeRouting: "off"` does a whole view tree. A
 * directive read by the dispatcher, like `"no-stream"`, not real middleware.
 */
const NO_LOCALE_DIRECTIVE = "no-locale";

/**
 * `"no-theme"` in a route's (or its router's) middleware list drops the theme
 * script from its documents, as `theme: false` does a whole view tree. A
 * directive, like `"no-stream"`.
 */
const NO_THEME_DIRECTIVE = "no-theme";

async function getTtfFont(
  family: string,
  weight: number,
  style: "normal" | "italic",
): Promise<ArrayBuffer> {
  const familyParam = `${style === "italic" ? "italic," : ""}wght@${style === "italic" ? "1," : ""}${weight}`;

  // Get css style sheet with user agent Mozilla/5.0 Firefox/1.0 to ensure non-variable TTF is returned
  const cssCall = await fetch(
    `https://fonts.googleapis.com/css2?family=${family}:${familyParam}&display=swap`,
    {
      headers: {
        "User-Agent": "Mozilla/5.0 Firefox/1.0",
      },
    },
  );

  const css = await cssCall.text();
  const ttfUrl = css.match(/url\(([^)]+)\)/)?.[1];

  return await fetch(ttfUrl).then((res) => res.arrayBuffer());
}

/**
 * `/assets` is where the client build output is served from, ahead of the
 * router — a route mounted there could never be reached in production, and in
 * dev it would appear to work. Fail at boot instead of shipping that.
 */
export const RESERVED_ROUTE_PREFIX = "/assets";

/**
 * `/assets` or anything under it. The boot-time route check and the production
 * static handler both ask this, so a route the router accepts is never one the
 * static handler answers from `dist/client` instead.
 */
export function isReservedAssetPath(path: string): boolean {
  return path === RESERVED_ROUTE_PREFIX || path.startsWith(`${RESERVED_ROUTE_PREFIX}/`);
}

export function assertNoReservedRoutePaths(routePaths: string[]) {
  const reserved = routePaths.filter(isReservedAssetPath);

  if (reserved.length > 0) {
    const many = reserved.length > 1;
    throw new Error(
      `View route path${many ? "s" : ""} ${reserved.map((path) => `"${path}"`).join(", ")} ` +
        `use${many ? "" : "s"} the reserved "${RESERVED_ROUTE_PREFIX}" prefix. ` +
        `The client build output is served from there before the router runs, so the route would never match. ` +
        `Mount it somewhere else, or set \`assetRoutes: true\` on these views' config (route.view or a route.domains group's view).`,
    );
  }
}

/** What a page learns of its host group — `useDomain()` reads it. */
function clientDomain(req: HttpRequest) {
  const resolver = app(DomainRouter).resolver!;
  return {
    ...req.domain!,
    root: resolver.root,
    origin: resolver.publicOrigin(req.rawRequest),
  };
}

/** The page a `.json` view navigation's url stands for: without the suffix. */
export function pageUrlOf(url: URL): string {
  const page = new URL(url.href);
  if (page.pathname.endsWith(".json")) page.pathname = page.pathname.slice(0, -".json".length);
  return page.href;
}

/** A request breaker's `payload.view` as the page response it stands for. */
export function viewBreakResponse(view: Record<string, any>) {
  // A `RespondWith`: the middleware's own Response, as is (#1481).
  const own = respondWithResponse(view);
  if (own) return own;
  // `body` is a page of the breaker's own (the same-site bounce); otherwise
  // the error's message, as before.
  const { status = 400, error, body, ...init } = view;
  return new Response(body ?? error?.message, {
    ...init,
    status,
  });
}

/**
 * The same break for a `.json` navigation, from its `payload.api`: the client
 * router reads `data` and `directive` out of the body.
 *
 * Never cacheable unless the breaker says otherwise (#1388). A redirect or a
 * refusal depends on who asks — a signed-out user sent to sign-in, a
 * non-member sent to their own workspace — and a redirect answers with a 200,
 * so a CDN that caches by path served one user's directive to everyone after.
 * The same header the full page load's 307 carries.
 */
export function viewDataBreakResponse(api: Record<string, any>, pageUrl?: string) {
  // A `RespondWith` (#1481) is a page of the middleware's own, not navigation
  // data the client router can render: it is told to load the page in full,
  // which then gets the Response itself. An absolute URL, so the router hands
  // it to `location.replace` rather than looking it up as a route.
  if (api?.response instanceof Response && pageUrl) {
    return viewDataBreakResponse({
      status: 200,
      data: {},
      directive: { kind: "Redirect", path: pageUrl },
    });
  }
  const own_ = respondWithResponse(api);
  if (own_) return own_;
  const { status = 400, data, directive, headers: own } = api;
  const headers = new Headers(own);
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "private, no-cache, no-store, max-age=0, must-revalidate");
  }
  return new Response(JSON.stringify({ data, directive }), {
    headers,
    status,
  });
}

/**
 * What `pathname` could name a route by: as it is (a file at `/data.json`),
 * without the suffix that asks for a page's data or image, and each of those
 * without its locale.
 */
function possibleRoutePaths(pathname: string, supportedLocales: string[]): string[] {
  const paths = [pathname.replace(/\.(json|og)$/, "") || "/", pathname];
  const withoutLocale = paths.map((path) => {
    const [, first, ...rest] = path.split("/");
    return supportedLocales.includes(first) ? `/${rest.join("/")}` : path;
  });
  return [...new Set([...withoutLocale, ...paths])];
}

export class ViewRouteDispatcher {
  static token = "router.view";

  /** The app's own routes. A request's are `tables.resolve(...)`. */
  flatViewRoutes: FlatViewRoutes = {};
  routeManifest: Record<string, string[]> = {};
  private readonly tables: ViewRouteTables;
  /**
   * The client build's files per view, set by the server at boot. `null` for a
   * caller that is not one of the servers; the document then names whatever
   * the caller renders it with.
   */
  clientBuild: ClientBuild | null = null;
  componentTree: ComponentTree = [];
  flatComponentTree: string[] = [];
  /**
   * The views gemi's own `/auth` routes render, by name, with the config that
   * requires each (#1040). The servers check these exist before loading them,
   * so a missing one fails with the file and the setting, not a module error.
   */
  requiredViews: Record<string, string> = {};
  /**
   * Route patterns declared `.static()`. A client-side navigation to one is a
   * full page load: the page has no client router to render it into. The
   * browser gets the ones of the parts it has.
   */
  staticRoutes: string[] = [];
  root: any = null;
  /**
   * The shell-content hint (#294): React defers any boundary over
   * `progressiveChunkSize` on size alone, so a page that reads fine without
   * JS can go blank the day one more section pushes it over the budget — and
   * nothing else notices the transition (#289 was found by hand-measuring).
   * The reporter owns the once-per-route-per-boot dedup so a hot route
   * doesn't spam the dev console.
   */
  private shellReporter = createShellContentReporter();

  /**
   * `modulepreload` elements per view chain, built once instead of per request —
   * everything they derive from (the built chunk graph, the client entry) is
   * fixed at boot, and React elements are immutable, so one set is reusable
   * across every render of it.
   *
   * Keyed on the manifest object rather than a plain field so a process that
   * ever renders against two of them — a test suite, most obviously — can
   * never serve one route's chunks out of the other's cache.
   */
  private preloadCache = new WeakMap<
    object,
    { clientEntry: unknown; byViews: Map<string, any[]> }
  >();

  private readonly hooks: Required<
    Pick<
      ViewRouteConfig,
      "onNotFound" | "onRequestStart" | "onRequestEnd" | "onRequestFail" | "onStreamComplete"
    >
  >;

  /** See `ViewRouteConfig.partialRendering`. */
  readonly partialRendering: boolean;

  /** See `ViewRouteConfig.localeRouting`. */
  readonly localeRouting: LocaleRouting;

  /** See `ViewRouteConfig.detectLocale`. */
  readonly detectLocale: ViewRouteConfig["detectLocale"];

  /** See `ViewRouteConfig.theme`. */
  readonly theme: ThemeConfig | false;

  /** See `ViewRouteConfig.meta`. */
  readonly defaultMeta: ViewRouteConfig["meta"];

  /** See `ViewRouteConfig.notFound`. */
  readonly notFound: ViewRouteConfig["notFound"];

  /** See `ViewRouteConfig.publicFiles`. */
  readonly publicFiles: boolean;

  /** See `ViewRouteConfig.assetRoutes`. */
  readonly assetRoutes: boolean;

  /** See `ViewRouteConfig.assetCors`. */
  readonly assetCors: boolean;

  /** See `ViewRouteConfig.translate`. */
  readonly translate: boolean | undefined;

  /** See `ViewRouteConfig.csp`. */
  readonly csp: ViewRouteConfig["csp"];

  /**
   * `auth` is the app's `auth` config: gemi's `/auth` view routes are mounted
   * for the features it turns on (#1040).
   */
  constructor(config: ViewRouteConfig, auth: AuthConfig = {}) {
    const defaults = viewRouteConfigDefaults();

    this.partialRendering = config.partialRendering ?? defaults.partialRendering;
    this.localeRouting = config.localeRouting ?? defaults.localeRouting;
    this.detectLocale = config.detectLocale;
    // On locale-routed views the URL, cookie and `Accept-Language` decide.
    if (this.detectLocale && this.localeRouting !== "off") {
      throw new Error(
        '`view.detectLocale` needs `view.localeRouting: "off"`: on locale-routed views the URL, the `i18n-locale` cookie and `Accept-Language` decide the locale. A `route.domains` group that inherits it and keeps locale routing can set `detectLocale: undefined`.',
      );
    }
    this.theme = config.theme ?? defaults.theme;
    this.defaultMeta = config.meta;
    this.notFound = config.notFound;
    this.publicFiles = config.publicFiles ?? defaults.publicFiles;
    this.assetRoutes = config.assetRoutes ?? defaults.assetRoutes;
    this.assetCors = config.assetCors ?? defaults.assetCors;

    this.translate = config.translate;
    this.csp = config.csp;

    this.hooks = {
      onNotFound: config.onNotFound ?? defaults.onNotFound,
      onRequestStart: config.onRequestStart ?? defaults.onRequestStart,
      onRequestEnd: config.onRequestEnd ?? defaults.onRequestEnd,
      onRequestFail: config.onRequestFail ?? defaults.onRequestFail,
      onStreamComplete: config.onStreamComplete ?? defaults.onStreamComplete,
    };

    const routes: ViewRoutes = {
      "/": config.rootRouter,
      "/auth": createAuthViewRouter(auth),
    };
    this.requiredViews = Object.fromEntries(
      authViewRequirements(auth).map(({ view, requiredBy }) => [view, requiredBy]),
    );
    // A group that owns `/assets` (#1015) is served there whenever the build
    // has no file, so its routes are reachable.
    this.tables = new ViewRouteTables(
      routes,
      this.assetRoutes ? undefined : assertNoReservedRoutePaths,
    );
    this.flatViewRoutes = this.tables.base.flat;
    this.routeManifest = this.tables.base.manifest;
    this.componentTree = createComponentTree(routes);
    this.flatComponentTree = flattenComponentTree(this.componentTree);
    this.staticRoutes = this.tables.base.staticRoutes;
    for (const view of this.tables.dynamicViews) {
      if (!this.flatComponentTree.includes(view)) this.flatComponentTree.push(view);
    }
    // A static view's own document layout is a view module like any other —
    // the servers load every name in this list up front — but it is in no
    // route's chain, so it would not be here otherwise.
    for (const path of this.staticRoutes) {
      const layout = this.flatViewRoutes[path].static?.layout;
      if (layout && !this.flatComponentTree.includes(layout)) {
        this.flatComponentTree.push(layout);
      }
    }
    // The not-found view and its layout (#828): in no route's chain either,
    // and loaded up front like the rest.
    if (this.notFound) {
      for (const view of [this.notFound.view, this.notFound.static?.layout]) {
        if (view && !this.flatComponentTree.includes(view)) {
          this.flatComponentTree.push(view);
        }
      }
    }
    this.root = config.root;
  }

  /**
   * Whether every flag gating a route is on for this request.
   *
   * All must pass. Gates accumulate down the tree — a router's, then a layout's,
   * then the route's — and the intersection is the only reading that composes:
   * a route inside a gated section cannot be more reachable than the section.
   */
  private async passesFeatureGates(keys: string[]): Promise<boolean> {
    const features = app(FeatureManager);
    for (const key of keys) {
      if (!(await features.enabled(key))) return false;
    }
    return true;
  }

  async onRequestEnd(req: HttpRequest, options: { mintSession?: boolean } = {}) {
    // Idempotent, and normally a no-op by the time it gets here: the request
    // already minted the id up front so that everything which ran in between
    // saw it. Kept as a backstop for any path that reaches the end without
    // having asked. A static view skips it unless it asked (`.static({ session })`).
    if (options.mintSession !== false) {
      ensureSessionId();
    }

    return await this.hooks.onRequestEnd(req);
  }

  /**
   * Fires the provider's `onStreamComplete` from a stream callback — an
   * observability hook must never break the response body it observes, so
   * sync throws and rejections are logged and swallowed.
   *
   * Call sites must invoke this inside the request scope (see
   * `runInRequestScope` in `handleViewRequest`): stream callbacks are driven
   * by the HTTP server after the handler returned, outside the kernel
   * AsyncLocalStorage — where both the user's hook and this very `Log.error`
   * guard would break.
   */
  private completeStream(req: HttpRequest, summary: StreamSummary) {
    const logError = (err: any) => {
      Log.error(err?.message ?? 'Error in "onStreamComplete" event handler', {
        err: JSON.stringify(err),
      });
    };
    try {
      Promise.resolve(this.hooks.onStreamComplete(req, summary)).catch(logError);
    } catch (err) {
      logError(err);
    }
  }

  /** See `preloadCache`. */
  private modulePreloadLinks(args: {
    clientEntry?: { module: string; preload: string[] };
    modulePreloadManifest?: Record<string, string[]>;
    views: string[];
  }) {
    const { clientEntry, modulePreloadManifest, views } = args;
    // By what the route renders: one pattern can be another page in the next
    // site's config (`this.dynamic`).
    const key = views.join("|");

    const build = () => {
      const hrefs = new Set<string>(clientEntry?.preload ?? []);
      for (const view of views) {
        for (const href of modulePreloadManifest?.[view] ?? []) {
          hrefs.add(href);
        }
      }
      return [...hrefs].map((href) =>
        createElement("link", {
          key: `modulepreload:${href}`,
          rel: "modulepreload",
          href,
        }),
      );
    };

    // Dev: no chunk graph to announce, so there is nothing worth caching.
    if (!modulePreloadManifest) {
      return build();
    }

    let cached = this.preloadCache.get(modulePreloadManifest);
    if (!cached || cached.clientEntry !== clientEntry) {
      cached = { clientEntry, byViews: new Map() };
      this.preloadCache.set(modulePreloadManifest, cached);
    }
    let links = cached.byViews.get(key);
    if (!links) {
      links = build();
      cached.byViews.set(key, links);
    }
    return links;
  }

  /**
   * A `.static()` view's document: the same tree a hydrated view renders, but
   * settled before the first byte and sent with no client runtime — no entry
   * module, `modulepreload`s, `__GEMI_DATA__`, theme script, query or
   * dictionary payloads, or React's streaming scripts. Islands that rendered
   * add their loader (`injectIslands`).
   */
  private async renderStatic(args: {
    req: HttpRequest;
    runInRequestScope: <T>(fn: () => T) => T;
    staticView: StaticViewOptions;
    currentViews: string[];
    data: any;
    serverQueries: ServerQueryStore;
    headers: Headers;
    getStyles: (p: string[], options?: { static?: boolean; layout?: string }) => Promise<any[]>;
    viewImportMap: Record<string, any>;
    viewModules?: Record<string, any>;
    resolveIsland?: IslandResolver;
    buildId?: string;
    status: number;
  }) {
    const { req, runInRequestScope, staticView, currentViews, data, serverQueries, headers } =
      args;

    let rootLayout: unknown;
    if (staticView.layout) {
      rootLayout = args.viewImportMap[staticView.layout];
      if (!rootLayout) {
        throw new Error(
          `The static layout "${staticView.layout}" was not found. It is a view path: a file at app/views/${staticView.layout}.tsx whose default export renders the document.`,
        );
      }
    }

    const styles = await args.getStyles(currentViews, { static: true, layout: staticView.layout });

    serverQueries.markRenderStart();
    const dictionarySink = createDictionarySink();
    const deadline = new AbortController();
    const deadlineTimer = setTimeout(() => deadline.abort(), STREAM_DEADLINE_MS);
    const onError = (error: unknown) => {
      if (process.env.NODE_ENV !== "production") {
        console.error(error);
      }
    };
    // Each island is its own React root in the browser, so it is rendered as
    // one here too: the HTML `hydrateRoot` sees is exactly what this produced,
    // `useId` included (hence the prefix), and nothing from the page's context
    // leaks in on the server that the browser would not have.
    //
    // The page's locale and zone are the one exception (#1095): an island
    // gets them, so `useDictionary` resolves in the page's locale, including
    // one middleware or `view.detectLocale` chose, and the browser is handed
    // the same in the document. So are the queries the handler prefetched
    // (#1155): an island reads them, and the ones it read travel with the page.
    const collector = createStaticRenderCollector(
      async (element, identifierPrefix) => {
        const stream = await renderToReadableStream(element, {
          signal: deadline.signal,
          identifierPrefix,
          progressiveChunkSize: Number.MAX_SAFE_INTEGER,
          onError,
        });
        await stream.allReady.catch(() => {});
        return await new Response(stream).text();
      },
      {
        currentLocale: data?.i18n?.currentLocale,
        defaultLocale: data?.i18n?.defaultLocale,
        timeZone: data?.i18n?.timeZone,
        dir: data?.i18n?.dir,
      },
      // An island's `useQuery` reads what the handler prefetched (#1155).
      serverQueries,
    );

    try {
      // `.static({ script })` (#919): picked after the handler, like `version`.
      // Inside the `try`, as `version` is, so one that throws (or names no
      // file) still completes the request (the `finally`) like a failed render.
      let script: DocumentScript | undefined;
      const scriptName =
        typeof staticView.script === "function"
          ? await runInRequestScope(() => (staticView.script as Function)(req))
          : staticView.script;
      if (scriptName) {
        script = { name: scriptName, source: await documentScriptSource(scriptName) };
      }
      // `.static({ navigation })`: what the runtime compares before swapping
      // a fetched page in.
      let navigation: StaticNavigationMarker | undefined;
      if (staticView.navigation) {
        const options = staticView.navigation === true ? {} : staticView.navigation;
        const version = options.version
          ? String(await runInRequestScope(() => options.version!(req)))
          : "";
        // The script is part of the identity: a page is swapped in only when
        // the script it needs is the one already running, so it never runs
        // twice in one document and never goes missing.
        // `version` goes last: it is the only part that may hold a `|`.
        navigation = {
          identity: [staticView.layout ?? "", args.buildId ?? "", script?.name ?? "", version].join(
            "|",
          ),
          prefetch: options.prefetch === "none" ? "none" : "intent",
        };
      }
      const stream = await renderToReadableStream(
        createElement(StaticRenderContext.Provider, {
          value: collector,
          children: createElement(Fragment, {
            children: [
              ...styles,
              createElement(this.root, {
                data,
                viewImportMap: args.viewImportMap,
                viewModules: args.viewModules,
                serverQueries,
                dictionarySink,
                rootLayout,
                key: "root",
              }),
            ],
          }),
        }),
        {
          signal: deadline.signal,
          // With `allReady` awaited below, this keeps every boundary inline
          // rather than split out behind a reveal script (see `settled`).
          progressiveChunkSize: Number.MAX_SAFE_INTEGER,
          onError,
        },
      );
      await stream.allReady.catch(() => {});
      const html = spliceIslandSlots(await new Response(stream).text());

      const inlineScripts: string[] = [];
      const body = injectIslands(
        html,
        collector,
        args.resolveIsland,
        process.env.NODE_ENV !== "production",
        navigation,
        script,
        inlineScripts,
      );
      // One body for every visitor, so its scripts are allowed by hash, not by
      // a nonce a CDN would replay (#1195). A nonce the app asked for itself
      // is allowed too; that response is no longer shared-cacheable.
      applyStrictCsp(headers, this.csp, {
        nonce: mintedCspNonce(req.rawRequest),
        inlineScripts,
      });
      return new Response(body, { status: args.status, headers });
    } finally {
      clearTimeout(deadlineTimer);
      runInRequestScope(() =>
        this.completeStream(req, serverQueries.summarize(deadline.signal.aborted)),
      );
    }
  }

  private async render(props: {
    req: HttpRequest;
    /** The route table the request was matched in. */
    table: ViewRouteTable;
    /**
     * Re-enters the kernel + request AsyncLocalStorage scopes captured while
     * the request was live. Every stream lifecycle callback below runs after
     * the handler returned — driven by the HTTP server, outside both scopes —
     * so user hooks are always invoked through this.
     */
    runInRequestScope: <T>(fn: () => T) => T;
    viewData: any;
    pathname: string;
    currentPathName: string;
    csrfTokenHMAC: Buffer;
    headers: any;
    url: URL;
    i18n: any;
    user: any;
    serverQueries: ServerQueryStore;
    userAgent: string | null;
    noStream: boolean;
    /** The route said `"no-theme"`. */
    noTheme?: boolean;
    params: any;
    breadcrumbs: any;
    urlLocaleSegment?: string;
    meta: any;
    isOgRequest?: boolean;
    appId: string;
    features: Record<string, boolean>;
    /** The matched route's `.static()` options; absent for a hydrated view. */
    staticView?: StaticViewOptions;
    /**
     * The status of a refusal that turned this request into the `404` view
     * (403 or 404). Absent, an unmatched request answers 404.
     */
    refusedStatus?: number;
    /**
     * The status the route's own view answers with, named by its loader with
     * `req.ctx().setStatus` (#1456). Absent: 200.
     */
    status?: number;
    /**
     * The request's CSP nonce (#1195), on every inline script and style of a
     * hydrated document. Absent for a static one.
     */
    cspNonce?: string;
  }) {
    const {
      req,
      table,
      runInRequestScope,
      csrfTokenHMAC,
      currentPathName,
      headers,
      i18n,
      params,
      pathname,
      serverQueries,
      userAgent,
      noStream,
      noTheme,
      url,
      user,
      viewData,
      breadcrumbs,
      urlLocaleSegment,
      meta,
      isOgRequest,
      appId,
      features,
      staticView,
      cspNonce,
    } = props;

    // A static view has no script and one body for every visitor, so it must
    // not vary on the visitor's cookie.
    const theme: ThemeData | null =
      this.theme === false || noTheme || staticView
        ? null
        : {
            cookie: this.theme.cookie ?? DEFAULT_THEME_COOKIE,
            default: this.theme.default ?? null,
            value: readThemeCookie(req, this.theme.cookie ?? DEFAULT_THEME_COOKIE),
          };

    // Keyed like the `.json` envelope: the path without its locale segment,
    // so `/de-DE` and `/de-DE/` both land on `/` (#948).
    const pageDataKey = urlLocaleSegment
      ? splitLocalePrefix(pathname, [urlLocaleSegment]).pathname
      : pathname;

    const result = {
      kind: "view",
      data: {
        meta,
        pageData: {
          [pageDataKey]: viewData,
        },
        __csrf: csrfTokenHMAC.toString("base64"),
        // Placeholder — re-snapshotted at render time (below) so everything
        // that resolved while styles and modules loaded still makes the
        // document payload instead of streaming.
        prefetchedData: {} as Record<string, Record<string, any>>,
        i18n,
        auth: { user },
        breadcrumbs,
        router: {
          urlLocaleSegment,
          pathname: currentPathName,
          params,
          currentPath: pathname,
          searchParams: url.search,
          is404: !currentPathName ? true : false,
          views: table.manifest[currentPathName] ?? ["404"],
          // Sent back with every navigation (`ROUTES_VERSION_HEADER`).
          ...(table.version ? { version: table.version } : {}),
          // Only on the document: a client-side navigation never changes host.
          domain: req.domain ? clientDomain(req) : null,
        },
        appId,
        // Evaluated key -> value only. Rules, conditions, segment criteria and
        // the bucketing seed stay on the server: with the seed and a subject id
        // anyone could compute another user's bucket for every flag, including
        // unreleased ones.
        features,
        // `null` when these views run no theme script (`theme: false`,
        // `"no-theme"`); `ThemeProvider` then starts on `"light"` as before.
        theme,
      },
      head: {},
    };

    const Root = this.root;
    const currentViews = table.manifest[currentPathName];
    return async (params: {
      /**
       * `static` is set for a static view, which has no client to load CSS
       * later: the styles must cover the views' whole import graph. `layout`
       * is its own document layout, whose CSS then replaces the app's
       * stylesheet.
       */
      getStyles: (p: string[], options?: { static?: boolean; layout?: string }) => Promise<any[]>;
      viewImportMap: any;
      bootstrapModules?: string[];
      /**
       * Source of an object of `() => import(url)` by view name, for a caller
       * that set no `clientBuild`.
       */
      loaders?: string;
      cssManifest?: Record<string, string[]>;
      ogMap: Record<string, any>;
      /**
       * Full view modules (not just default exports) so `Route` can render a
       * view's `Loading`/`Error` exports on the server — a streamed shell
       * carries real fallbacks, and they must match what the client hydrates.
       */
      viewModules?: Record<string, any>;
      /**
       * The client entry, when the server wants it booted from the bootstrap
       * script instead of handed to React as a `bootstrapModule`: `module` is
       * imported, `preload` is every chunk that import pulls in.
       *
       * React preloads its own `bootstrapModules` with `fetchPriority="low"`
       * hardcoded (Fizz has no option for it), which parks the one module
       * that unblocks hydration behind everything else the page is fetching.
       * Emitting the `modulepreload` ourselves gets it the browser's default
       * script priority, and it is the same request either way — the
       * `import()` below consumes the preloaded module (#352).
       */
      clientEntry?: { module: string; preload: string[] };
      /**
       * Built chunk URLs per view name, like `cssManifest`. Only the current
       * route's chain is preloaded.
       */
      modulePreloadManifest?: Record<string, string[]>;
      /**
       * The prefix the client build was built with. `cssManifest` carries
       * manifest paths, not URLs — they double as the `id` of the `<style>`
       * each one is inlined into — so the client needs the base to fetch one.
       */
      assetBase?: string;
      /** Where island client modules are served from; see `injectIslands`. */
      resolveIsland?: IslandResolver;
      /**
       * Identifies the client build, so a static page with `navigation` loads
       * a page of another deploy in full rather than swapping it in.
       */
      buildId?: string;
    }) => {
      const {
        bootstrapModules = [],
        loaders,
        getStyles,
        viewImportMap,
        cssManifest,
        ogMap,
        viewModules,
        clientEntry,
        modulePreloadManifest,
        assetBase,
        resolveIsland,
        buildId,
      } = params;

      // `clientEntry` and `bootstrapModules` are two spellings of the same job,
      // and running both would boot the entry twice — once through React's
      // `<script type="module">`, once through the `import()` below. The entry
      // wins where it is offered, so React is handed nothing and never emits
      // the `fetchPriority="low"` preload that made it worth taking over.
      const reactBootstrapModules = clientEntry ? [] : bootstrapModules;

      // The page's own part of the route table, and the client build of its
      // views only (see `RouteParts`).
      const build = this.clientBuild ?? {
        chunks: {},
        css: cssManifest ?? {},
        preload: modulePreloadManifest ?? {},
      };
      const { id: partId, chunks, ...part } = table.parts.part(currentPathName, build);

      const bootstrapScriptContent = (data: string) =>
        [
          data,
          `window.loaders=${this.clientBuild ? loadersSource(chunks) : (loaders ?? "{}")}`,
          // How the client imports the views a later part names. Here rather
          // than in the client bundle, so both import a chunk by one URL,
          // resolved against the document and left alone by the bundler.
          "window.importChunk=function(u){return import(u)}",
          // Nothing imports the entry when the server routed it through
          // `clientEntry` — the bootstrap script is where it starts. The
          // `.catch` re-throws out of the microtask because a bare `import()`
          // here would report a chunk that 404s after a deploy, or an entry
          // that throws while evaluating, as an `unhandledrejection` only —
          // which `window.onerror`-based reporters do not see. The page would
          // then sit permanently unhydrated with nothing raised.
          ...(clientEntry
            ? [
                `import(${JSON.stringify(clientEntry.module)}).catch(function(e){setTimeout(function(){throw e})})`,
              ]
            : []),
        ].join(";");

      if (isOgRequest) {
        let ogHandler = null;
        let ogComponent = null;
        // `currentViews` is `undefined` on an unmatched route. Without the
        // guard `GET /nope.og` throws here and `httpProd` answers with the raw
        // stack trace, where the 404 below is what a crawler should get.
        for (const view of currentViews ?? []) {
          if (typeof ogMap[view] === "function") {
            ogComponent = view;
            ogHandler = ogMap[view];
          }
        }
        if (!ogHandler) {
          return new Response("Not found", { status: 404 });
        }
        const data = Object.values(result.data.pageData)[0];

        try {
          await renderToReadableStream(createElement(ogHandler, data[ogComponent]), {
            onError: () => {},
          });
        } catch (err) {
          const { fonts, ...options } = err.satoriOptions;
          const _fonts = await Promise.all(
            fonts.map((font) => {
              return getTtfFont(font.name, font.weight, font.style).then((data) => ({
                ...font,
                data,
              }));
            }),
          );

          const ogHeaders = new Headers(headers);
          ogHeaders.set("Content-Type", "image/png");
          const [satori, sharp] = await Promise.all([
            loadSatori(),
            loadSharp("Rendering an OG image"),
          ]);
          const svg = await satori(err.jsx, { ...options, fonts: _fonts });
          const png = await sharp(Buffer.from(svg))
            .png({
              compressionLevel: 0,
              effort: 10,
            })
            .toBuffer();

          return new Response(new Uint8Array(png), { headers: ogHeaders });
        }

        return new Response("data");
      }

      if (staticView && currentPathName) {
        return await this.renderStatic({
          req,
          runInRequestScope,
          staticView,
          currentViews,
          data: result.data,
          serverQueries,
          headers,
          getStyles,
          viewImportMap,
          viewModules,
          resolveIsland,
          buildId,
          status: props.status ?? 200,
        });
      }

      // `notFound` (#828): the not-found document is a static one, rendered
      // with these views' own not-found view where the app's `404` would be.
      // The client router mounts `"404"` for it, so that is the name it is
      // given here; `onNotFound`'s props are under it in `pageData`.
      if (staticView && !currentPathName && this.notFound) {
        const view = this.notFound.view;
        if (!viewImportMap[view]) {
          throw new Error(
            `The not-found view "${view}" (route.view.notFound) was not found. It is a view path: a file at app/views/${view}.tsx.`,
          );
        }
        return await this.renderStatic({
          req,
          runInRequestScope,
          staticView,
          currentViews: [view],
          data: result.data,
          serverQueries,
          headers,
          getStyles,
          viewImportMap: { ...viewImportMap, "404": viewImportMap[view] },
          viewModules: viewModules && { ...viewModules, "404": viewModules[view] },
          resolveIsland,
          buildId,
          status: props.refusedStatus ?? 404,
        });
      }

      // The part's `modulePreloadManifest` is there because a client-side
      // navigation reaches a route's chunks the same serial way a hard load
      // did, one `import()` per level, so it needs the same list the shell
      // head carries (`preloadRouteModules`, #352).
      Object.assign(result.data, part, { part: partId });
      // Only when there is one: the client's default is the root-relative `/`,
      // and a payload without the key is the one every app shipped before it.
      if (assetBase && assetBase !== "/") {
        result.data["assetBase"] = assetBase;
      }
      // What the client compares a navigation's `x-gemi-build` with (#1056).
      // Not in dev, which has one build.
      if (buildId && buildId !== "dev") {
        result.data["buildId"] = buildId;
      }

      // Hydration reaches each route segment through `window.loaders`, i.e. an
      // `import()` the browser cannot see until the entry has run — and it
      // sees a nested chunk only once its parent has parsed. On a real
      // network that serial chain shows every boundary's `Loading` fallback
      // where server-rendered content already is, collapsing the page height
      // and restoring it a round trip later (#352). Preloaded in the shell
      // head, the whole chain is fetched in parallel with the entry and is
      // resident before hydration asks for it.
      //
      // An unmatched route leaves `currentViews` undefined but still renders a
      // document — the `404` view, the one route class most likely to be hit
      // cold — so it preloads that view's chain, mirroring the `["404"]` the
      // client mounts.
      // The links are cached per route; the nonce is per request (#1195).
      const preloadLinks = withNonce(
        this.modulePreloadLinks({
          clientEntry,
          modulePreloadManifest,
          views: currentViews ?? ["404"],
        }),
        cspNonce,
      );

      // The `404` document has no route views; it is styled with the `404`
      // view's chain, as it is preloaded above (#951).
      const styles = withNonce(await getStyles(currentViews ?? ["404"]), cspNonce);

      // Everything resolved by now ships in the document payload; everything
      // still in flight streams in behind it. The snapshot marks its entries
      // as shipped so the injector doesn't send them twice.
      result.data.prefetchedData = serverQueries.snapshotResolved();
      serverQueries.markRenderStart();

      const deadline = new AbortController();
      const deadlineTimer = setTimeout(() => deadline.abort(), STREAM_DEADLINE_MS);

      // Decided before the render call because it changes *render-time*
      // behavior: React splits any boundary bigger than
      // `progressiveChunkSize` (~12.8KB) out of the shell as it renders, and
      // awaiting `allReady` afterwards settles the data but cannot undo the
      // split — a non-JS reader would see a body whose content is parked in
      // `<div hidden>` + `$RC()` reveal scripts (#286, #289). Two audiences
      // need the settled document: crawlers (detected by UA — progressive
      // chunking only exists to reach a browser sooner, which is worthless to
      // a client that buffers the whole response) and routes that declared
      // `"no-stream"` (marketing/content pages that must render for
      // JS-disabled humans, text browsers, and failed-script loads too).
      const settled = isBotUserAgent(userAgent) || noStream;

      // Dev-only: collect the streamed bytes so the close hook can measure
      // what a no-JS reader gets (#294). A settled document carries its
      // content inline by construction — nothing to measure — and a route
      // already hinted this boot skips the collection entirely.
      const shellObserver =
        process.env.NODE_ENV !== "production" &&
        !settled &&
        currentPathName &&
        this.shellReporter.shouldObserve(currentPathName)
          ? createShellContentObserver()
          : null;

      // Which dictionaries a page reads is only knowable once it has rendered,
      // so they cannot ride the `__GEMI_DATA__` snapshot (serialized below,
      // before the render starts). The sink collects them during the render and
      // the injector streams each one into the document.
      const dictionarySink = createDictionarySink();

      try {
        const stream = await renderToReadableStream(
          createElement(Fragment, {
            // Three children whatever the number of links and styles, as the
            // browser hydrates them, so `useId` agrees (#1200).
            children: documentChildren(
              // React hoists these into `<head>`, ahead of the inlined
              // stylesheets, so the browser starts the fetches on the shell's
              // first bytes.
              preloadLinks,
              [
                ...styles,
                ...(theme
                  ? [
                      createElement("script", {
                        key: "theme-script",
                        nonce: cspNonce,
                        dangerouslySetInnerHTML: {
                          __html: themeScriptSource(
                            htmlSafeJson({ cookie: theme.cookie, default: theme.default }),
                          ),
                        },
                      }),
                    ]
                  : []),
              ],
              createElement(Root, {
                data: result.data,
                viewImportMap,
                viewModules,
                serverQueries,
                dictionarySink,
                cspNonce,
                key: "root",
              }),
            ),
          }),
          {
            bootstrapScriptContent: bootstrapScriptContent(
              `window.__GEMI_DATA__ = ${htmlSafeJson(result.data)}`,
            ),
            bootstrapModules: reactBootstrapModules,
            // React's own inline scripts: the bootstrap script, the reveal
            // scripts of streamed boundaries, its module preloads (#1195).
            // Scripts only: a style nonce would make React drop the app's
            // `<style precedence>` rules that carry none.
            nonce: cspNonce,
            signal: deadline.signal,
            ...(settled ? { progressiveChunkSize: Number.MAX_SAFE_INTEGER } : {}),
            // A query rejecting inside a streamed segment is expected: React
            // client-renders that boundary and the browser surfaces the error
            // through its own fetch. Log it and move on.
            onError(error: unknown) {
              if (process.env.NODE_ENV !== "production") {
                console.error(error);
              }
            },
          },
        );

        stream.allReady
          .catch(() => {})
          .finally(() => clearTimeout(deadlineTimer));

        // A settled response waits for everything before the first byte.
        // Works only together with the `progressiveChunkSize` override
        // above: this waits for the data, that keeps the content inline
        // instead of script-revealed.
        if (settled) {
          await stream.allReady.catch(() => {});
        }

        return new Response(
          injectQueryPayloads(stream, serverQueries, {
            // A settled body has no shell-then-stream phase — its first byte
            // already carries everything — so only progressive responses mark
            // one; the summary then reports `shellAt === settledAt` for the
            // settled ones.
            onShell: settled ? undefined : () => serverQueries.markShell(),
            onChunk: shellObserver?.onChunk,
            // The APM-visible end of the request: the body closed, not the
            // handler returned (that was at time-to-shell).
            onClose: () =>
              runInRequestScope(() => {
                this.completeStream(req, serverQueries.summarize(deadline.signal.aborted));
                if (shellObserver) {
                  // The injector's `onChunk` collected the exact bytes the
                  // visitor got; measured once the body closed (#294).
                  this.shellReporter.report(currentPathName, shellObserver.measure());
                }
              }),
          },
          dictionarySink,
          cspNonce),
          {
            status: !currentPathName ? (props.refusedStatus ?? 404) : (props.status ?? 200),
            headers,
          },
        );
      } catch (err) {
        clearTimeout(deadlineTimer);
        // The document below writes the message and stack into the page for
        // the dev overlay. In production they would reach whoever loaded the
        // page (#523), so the error goes on to the server's last-resort
        // handler instead, which answers a generic 500 and reports it. No
        // body will close to end the span, so it ends here.
        if (process.env.NODE_ENV === "production") {
          runInRequestScope(() =>
            this.completeStream(req, serverQueries.summarize(deadline.signal.aborted)),
          );
          throw err;
        }
        const stream = await renderToReadableStream(createElement("div"), {
          bootstrapScriptContent: bootstrapScriptContent(
            `window.error= ${htmlSafeJson(err.message)}; window.stack_trace=${htmlSafeJson(err.stack)};window.__GEMI_DATA__ = ${htmlSafeJson(result.data)}`,
          ),
          bootstrapModules:
            process.env.NODE_ENV === "development"
              ? ["/render-error.js", ...reactBootstrapModules]
              : reactBootstrapModules,
          nonce: cspNonce,
        });
        // The failed-render body still closes, and the span-ending hook is
        // pinned to the body closing, not the render succeeding — a span that
        // only ends on happy paths leaks for exactly the requests worth
        // seeing. No shell mark: this body is one settled error document.
        return new Response(
          injectQueryPayloads(
            stream,
            serverQueries,
            {
              onClose: () =>
                runInRequestScope(() =>
                  this.completeStream(req, serverQueries.summarize(deadline.signal.aborted)),
                ),
            },
            undefined,
            cspNonce,
          ),
          {
            status: !currentPathName ? (props.refusedStatus ?? 404) : (props.status ?? 200),
            headers,
          },
        );
      }
    };
  }

  /**
   * The status a view route's middleware or loader error answers with as the
   * app's `404` view, or `null` for an error that is not a refusal and goes
   * on as before (#726):
   *
   * - a missing record (`RecordNotFoundError`): 404;
   * - a request breaker whose page answer is a 403 or a 404
   *   (`InsufficientPermissionsError`, `NotFoundError`, `FileNotFoundError`,
   *   or an app's own breaker with that status): its status;
   * - a policy denial: 403, reported through `onRequestFail` as before;
   * - a 403 or 404 from a loader's `Query.instant` (already reported): its
   *   status.
   *
   * Any other breaker (a redirect, a 409) keeps its own answer.
   */
  private viewRefusalStatus(
    httpRequest: HttpRequest,
    err: unknown,
    reportedQueryErrors: Set<unknown>,
  ): number | null {
    if (isRecordNotFoundError(err)) {
      return 404;
    }
    if ((err as any)?.kind === GEMI_REQUEST_BREAKER_ERROR) {
      const status = (err as any).payload?.view?.status;
      return status === 403 || status === 404 ? status : null;
    }
    if (isPolicyDeniedError(err)) {
      if (!reportedQueryErrors.has(err)) {
        this.hooks.onRequestFail(httpRequest, err);
      }
      console.error(err);
      return 403;
    }
    if (err instanceof QueryError && (err.status === 403 || err.status === 404)) {
      return err.status;
    }
    return null;
  }

  /**
   * The matched route for a navigation's envelope, and its part when the
   * browser does not have it yet.
   */
  private routeAnswer(
    table: ViewRouteTable,
    routePath: string,
    params: Record<string, any>,
    knownParts: Set<string>,
  ): { route: MatchedRoute; part?: RoutePart } {
    const part = table.parts.part(routePath, this.clientBuild ?? NO_CLIENT_BUILD);
    return {
      route: {
        routePath,
        views: table.manifest[routePath] ?? [],
        params,
        ...(table.version ? { version: table.version } : {}),
      },
      ...(knownParts.has(part.id) ? {} : { part }),
    };
  }

  /**
   * Which routes the links on a page lead to (`?for=/a&for=/b`), so a click on
   * one that is in another router starts its chunks with its data rather than
   * after it.
   *
   * Runs what the routers and layouts around the route run, as this visitor,
   * and leaves out a part they refuse: a link is no reason to name the routes
   * behind a guard. A route's own middleware and handler are not run, nor any
   * rate limit, since the page is not being visited. A path left out costs
   * nothing but the head start: the click asks for it like any other.
   */
  private async handleRouteParts(
    req: Request,
    url: URL,
    carried?: CarriedContext | null,
  ): Promise<Response> {
    const knownParts = knownPartIds(req) ?? new Set<string>();
    const answer: RoutePartsAnswer = { parts: [], routes: {} };
    let version = req.headers.get(ROUTES_VERSION_HEADER);
    const chosenConfigs = new Map();
    // Decided once per part: every link into a guarded section would
    // otherwise run the guard again.
    const allowed = new Map<string, boolean>();

    const paths = new Set(url.searchParams.getAll("for").slice(0, MAX_ASKED_PATHS));
    for (const path of paths) {
      if (!/^\/(?!\/)/.test(path)) continue;
      const target = new URL(path, url.origin);
      const { table } = await this.tables.resolve(
        [target.pathname],
        (match) => this.pageRequest(req, target, match),
        chosenConfigs,
      );
      // The page is from before a publish: it learns that from its next
      // navigation, whose answer replaces the routes it has.
      if (version && table.version && table.version !== version) continue;
      const match = matchViewRoute(table.flat, target.pathname);
      if (!match || match.route.dynamic || match.route.segments.at(-1)?.viewPath === "FILE") {
        continue;
      }

      const part = table.parts.part(match.routePath, this.clientBuild ?? NO_CLIENT_BUILD);
      if (!knownParts.has(part.id)) {
        if (!allowed.has(part.id)) {
          const passes = await this.passesGate(req, target, table, match, carried);
          allowed.set(part.id, passes);
          if (passes) answer.parts.push(part);
        }
        if (!allowed.get(part.id)) continue;
      }
      answer.routes[path] = match.routePath;
      if (table.version) answer.version = version = table.version;
    }

    return Response.json(answer, { headers: { "Cache-Control": "private, no-store" } });
  }

  /** `req`'s visitor asking for the page at `target`. */
  private pageRequest(req: Request, target: URL, match: ViewRouteMatch) {
    const pageRequest = new Request(target, { headers: req.headers });
    const domain = requestDomain(req);
    if (domain) setRequestDomain(pageRequest, domain);
    return new HttpRequest<any, any>(pageRequest, match.params, "view", match.routePath);
  }

  /** Whether `req`'s visitor gets past the routers and layouts around a route. */
  private async passesGate(
    req: Request,
    target: URL,
    table: ViewRouteTable,
    match: ViewRouteMatch,
    carried?: CarriedContext | null,
  ): Promise<boolean> {
    const { middleware, features } = table.parts.gate(match.routePath);
    if (middleware.length === 0 && features.length === 0) return true;

    // The page's own request, as its middleware would see it.
    const httpRequest = this.pageRequest(req, target, match);
    return await RequestContext.run(
      httpRequest,
      async () => {
        try {
          const registry = app(MiddlewareRegistry);
          await registry.runMiddleware(registry.withoutRateLimits(middleware));
          return await this.passesFeatureGates(features);
        } catch {
          // A refusal, a redirect to sign in, or a guard that failed: not one
          // of them is a yes.
          return false;
        }
      },
      carried,
    );
  }

  async handleViewRequest(req: Request, carried?: CarriedContext | null) {
    const url = new URL(req.url);
    if (url.pathname === ROUTE_PARTS_PATH && (req.method === "GET" || req.method === "HEAD")) {
      return await this.handleRouteParts(req, url, carried);
    }
    // One table for all of the request: what the path is a suffix, a locale or
    // a route of depends on the routes, and a publish may come in between.
    const { table, failure } = await this.tables.resolve(
      possibleRoutePaths(url.pathname, app(Translator).supportedLocales),
      (match) => new HttpRequest<any, any>(req, match.params, "view", match.routePath),
    );
    // A file route declared at the literal path (`/.well-known/x.json`) is
    // that file, not a view's data URL (#1275). Only the suffix is cut.
    const isViewDataRequest = isViewDataPath(table.flat, url.pathname);
    const isOgRequest = isViewOgPath(table.flat, url.pathname);
    const urlPathnameWithLocale = isViewDataRequest
      ? url.pathname.slice(0, -".json".length)
      : isOgRequest
        ? url.pathname.slice(0, -".og".length)
        : url.pathname;

    const [, maybeLocale, ...rest] = urlPathnameWithLocale.split("/");
    let urlPathname = urlPathnameWithLocale;
    let urlLocaleSegment = null;
    let urlLocale: string | null = null;

    const translator = app(Translator);

    // The route the path names as it stands, before any locale is read off it.
    const directMatch = matchViewRoute(table.flat, urlPathnameWithLocale);

    // Whether this request takes part in locale routing at all: a locale-aware
    // app, on a view tree that did not opt out (`localeRouting: "off"`, e.g. a
    // domain group serving pages that are not the app's own UI), for a route
    // without the `"no-locale"` directive. Without it, the URL never carries a
    // locale, nothing redirects, and nothing is detected per visitor.
    const localeRouted =
      translator.isLocaleAware &&
      this.localeRouting === "prefix" &&
      !directMatch?.route.middleware.includes(NO_LOCALE_DIRECTIVE);

    if (localeRouted && translator.supportedLocales.includes(maybeLocale)) {
      urlPathname = `/${rest.join("/")}`;
      urlLocaleSegment = maybeLocale;
      urlLocale = maybeLocale;
    }

    // A page's address has no trailing slash: `/about/` (or `/about//`) is
    // sent for good to `/about`, query and all, since no route pattern
    // matches it and it would otherwise be a 404 (`/:path*` included). Only a
    // document request, and only a path no route matches as it stands; ahead
    // of the locale redirects, which keep the path's slash. A path that starts
    // with `//` is left alone: its slashless form would be a protocol-relative
    // Location naming another host.
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      !isViewDataRequest &&
      !isOgRequest &&
      directMatch === null &&
      url.pathname.endsWith("/") &&
      !url.pathname.startsWith("//")
    ) {
      const slashless = url.pathname.replace(/\/+$/, "");
      // A locale's root keeps its slash (`/de-DE/` is its home page, #948).
      const localeRoot = localeRouted && translator.supportedLocales.includes(slashless.slice(1));
      if (slashless && !localeRoot) {
        return new Response("", {
          status: 301,
          headers: { Location: `${slashless}${url.search}` },
        });
      }
    }

    // A first path segment is not necessarily a locale, and the shapes overlap:
    // `de-luxe` is a language `de` with a legal 4-letter subtag, `en-suite` the
    // same for `en`. No tightening of the tag pattern separates them, so route
    // existence is the signal — a path the app actually serves is served, and
    // only one it does not is read as a locale that needs redirecting. Without
    // this, `/de-luxe` answered `302 /de-DE` and the page was gone.
    const pathIsARoute = urlLocale === null && directMatch !== null;

    if (localeRouted && !isOgRequest && urlLocale === null && !pathIsARoute) {
      // A locale prefix the app doesn't serve verbatim but can map onto one it
      // does — `/en/about` → `/en-US/about`, `/de-AT/about` → `/de-DE/about` —
      // is sent to that locale's URL rather than rendered as an unknown path.
      const resolvedLocale = resolveLocale(
        maybeLocale,
        translator.supportedLocales,
        translator.defaultLocale,
      );
      if (resolvedLocale) {
        // `rest` is the path after the locale segment; `.json` is re-appended
        // so a route-data request lands on the data it asked for.
        const restPath = rest.length ? `/${rest.join("/")}` : "";
        return new Response("", {
          status: 302,
          headers: {
            "Cache-Control": "private, no-cache, no-store, max-age=0, must-revalidate",
            Location: `/${resolvedLocale}${restPath}${isViewDataRequest ? ".json" : ""}${url.search}`,
          },
        });
      }
    }

    if (localeRouted && !isOgRequest) {
      const locale = app(Translator).detectLocale(
        new HttpRequest(req, {}, "view", urlPathname),
      );

      if (urlLocale === null && locale !== translator.defaultLocale) {
        const _pathname = url.pathname === "/" ? "" : url.pathname;
        return new Response("", {
          status: 302,
          headers: {
            "Cache-Control": "private, no-cache, no-store, max-age=0, must-revalidate",
            Location: `/${locale}${_pathname}${url.search}`,
          },
        });
      }
    }

    urlPathname = urlPathname.replace("//", "/");
    let handlers: ViewRouteExec[] = [];
    let middlewares: (RouterMiddleware | string)[] = [];
    let currentPathName: null | string = null;
    let params: Record<string, any> = {};
    let partial: PartialRenderInfo | null = null;
    // `"no-stream"` in a route's (or its router's) middleware list opts the
    // route out of progressive streaming: everyone gets the fully settled
    // document a bot UA would (#289). It is a directive read here, not real
    // middleware — the middleware runner ignores unknown aliases.
    let noStream = false;
    let noTheme = false;
    // Flags gating the matched route, checked once the request scope is open
    // and middleware has run.
    let featureGates: string[] = [];
    // The matched route's `.static()` options, if it has any.
    let staticView: StaticViewOptions | undefined;
    // Whether the path names a route at all, whatever happens to it later.
    let matched = false;
    // A `this.file(...)` route: an asset, not a page.
    let fileRoute = false;

    try {
      let match = matchViewRoute(table.flat, urlPathname);
      // A `"no-locale"` route has no locale-prefixed URL: `/tr-TR/about` is
      // not its page under another name.
      if (urlLocale && match?.route.middleware.includes(NO_LOCALE_DIRECTIVE)) {
        match = null;
      }
      if (match) {
        matched = true;
        currentPathName = match.routePath;
        params = match.params;
        handlers = match.route.exec;
        if (match.route.dynamic && failure) {
          // Its config, not its page, but reported and answered like one.
          handlers = [
            () => {
              throw failure.error;
            },
          ];
        }
        middlewares = match.route.middleware;
        featureGates = match.route.features;
        noStream = middlewares.includes("no-stream");
        noTheme = middlewares.includes(NO_THEME_DIRECTIVE);
        staticView = match.route.static;
        fileRoute = match.route.segments.at(-1)?.viewPath === "FILE";

        // Only navigations skip work. A document request renders the whole
        // tree, and the client has nothing to carry forward yet.
        if (isViewDataRequest && this.partialRendering) {
          const from = req.headers.get(PARTIAL_RENDER_HEADER);
          // What the client has was rendered with the routes it names. With
          // others, only what is outside every config is still the same.
          const sameRoutes = req.headers.get(ROUTES_VERSION_HEADER) === table.version;
          const plan = resolvePartialRender({
            flatViewRoutes: sameRoutes ? table.flat : this.flatViewRoutes,
            supportedLocales: app(Translator).supportedLocales,
            from,
            origin: url.origin,
            to: { segments: match.route.segments, params, search: url.search },
          });

          if (plan.startIndex > 0) {
            handlers = handlers.slice(plan.startIndex);
            partial = { from, carriedViews: plan.carriedViews };
          }
        }
      }
    } catch (err) {
      // TODO: Handle this
      throw err;
    }

    // A static view's handler output reaches the browser only as the markup
    // it renders, and an app may rely on that (return a whole record, render
    // part of it). The `.json` payload would hand over all of it, and nothing
    // asks for one: the client router loads static routes as documents.
    //
    // A client router that does not have this route yet asks, though, and is
    // told to load the page (`x-gemi-parts`), as it is for a file: a handler
    // that writes one must not run for a payload nothing would read.
    const heldVersion = req.headers.get(ROUTES_VERSION_HEADER);
    const knownParts = !isViewDataRequest
      ? null
      : // It forgets the routes of another version when it gets this one's.
        heldVersion && table.version && heldVersion !== table.version && knownPartIds(req)
        ? new Set<string>()
        : knownPartIds(req);
    if (knownParts && (staticView || fileRoute)) {
      return Response.json(
        { document: true },
        { headers: { "Cache-Control": "private, no-store", Vary: ROUTE_PARTS_HEADER } },
      );
    }
    if (staticView && isViewDataRequest) {
      return new Response("Not found", { status: 404 });
    }

    const httpRequest = new HttpRequest(req, params, "view", currentPathName);
    this.hooks.onRequestStart(httpRequest);
    return await RequestContext.run(httpRequest, async () => {
      let pageData: {
        cookies: Set<string>;
        headers: Headers;
        currentPathName: string | null;
        data: Record<string, any>;
        prefetchedData: Record<string, any>;
        user: any; // TODO: fix type
        params: Record<string, any>;
        urlLocaleSegment: string | null;
        meta: any;
        appId: string;
        features: Record<string, boolean>;
      } | null = null;
      const ctx = RequestContext.getStore();
      // The HTTP server drives the response body — and therefore every stream
      // lifecycle callback — after `app.fetch` returned, outside the kernel
      // AsyncLocalStorage scope and outside this request's context (the same
      // phenomenon `createServerQueryFetcher` documents for render-discovered
      // fetches). Facades and `req.ctx()` inside `onStreamComplete` /
      // `onRequestFail` would break there, so capture both scopes while they
      // are live and re-enter them around every hook invocation below.
      const kernelStore = kernelContext.getStore();
      const runInRequestScope = <T>(fn: () => T): T =>
        kernelContext.run(kernelStore, () => RequestContext.runWith(ctx, fn));
      // Before middleware and handlers, so every `Query.prefetch` along the
      // way lands in one live, request-scoped store.
      ctx.serverQueries = new ServerQueryStore(createServerQueryFetcher(req));
      // A query rejecting during the streamed render (or a fire-and-forget
      // prefetch) never throws the handler, so the catch below can't see it —
      // error tracking wired to `onRequestFail` would miss server-side work
      // that failed. Route rejections through the hook here. The identity set
      // keeps `Query.instant` rethrows — which DO reach the catch — from
      // reporting the same error twice.
      const reportedQueryErrors = new Set<any>();
      ctx.serverQueries.onQueryFail((entry) => {
        reportedQueryErrors.add(entry.error);
        try {
          // In scope, and with the rejection handler attached *inside* the
          // scope, so a facade-using hook works for render-phase failures
          // exactly as it does for handler-phase ones.
          runInRequestScope(() =>
            Promise.resolve(this.hooks.onRequestFail(httpRequest, entry.error)).catch(
              () => {},
            ),
          );
        } catch {
          // An error-reporting hook must not break the settle chain it
          // observes — a suspended segment is waiting on it.
        }
      });

      // A static view is one body for every visitor, so it sets no cookie of
      // its own — no `i18n-locale`, `session_id` or `csrf_token` — unless it
      // asked for one. A per-visitor `Set-Cookie` is what keeps a CDN from
      // caching a page. The handler and middleware still set what they set.
      //
      // A path no route matches is already known to render `notFound`, so it
      // takes that page's policy (#828).
      //
      // A file route is an asset, and gets the same treatment as a static
      // view with no opt-ins (#1094).
      const staticCookies = staticCookiePolicy(
        fileRoute
          ? {}
          : (staticView ??
              (currentPathName === null && !isViewDataRequest
                ? this.notFound?.static
                : undefined)),
      );

      if (urlLocale) {
        const locale = urlLocale.replaceAll("/", "");
        Lang.setLocale(locale, { cookie: staticCookies.locale });
      } else if (translator.isLocaleAware && !localeRouted) {
        // Out of locale routing: the default locale, not the visitor's, and no
        // cookie, unless `detectLocale` names one below. Middleware may still
        // pick one with `Lang.setLocale`.
        ctx.setLocale(translator.defaultLocale);
      } else {
        Lang.setLocale(undefined, { cookie: staticCookies.locale });
      }

      const httpRequest = ctx.req;

      // Before middleware, so that everything downstream — middleware, handlers,
      // feature-flag bucketing — reads one id, and the same one the browser is
      // about to be given. Both the document and the `.json` navigation path
      // come through here, which is the point: minting only on the document path
      // left a client-side navigation with no subject to bucket on.
      if (staticCookies.session) {
        ensureSessionId();
      }

      try {
        // A view middleware can resolve the record the route is about — the
        // workspace named in the path, the membership it implies — and raise
        // `RecordNotFoundError` doing it. That means here what it means in a
        // loader, so it is caught rather than left to the break path below:
        // the answer is not a refusal, it is this request becoming an
        // unmatched one.
        //
        // A refusal is caught the same way (#726): a 403 or 404 request
        // breaker (`InsufficientPermissionsError`, a resource policy's
        // `NotFoundError`), or a policy denial. It used to be answered with
        // the breaker's message as a plain-text body, which a browser shows
        // as a blank page. It renders the app's `404` view instead, under the
        // refusal's own status.
        let refusedStatus: number | null = null;

        // These views' own locale (#1092): before middleware and whether or
        // not a route matched, so the not-found page sees it too. Here rather
        // than above so a throw reaches `onRequestFail`.
        if (this.detectLocale && !localeRouted && app(Translator).isLocaleAware) {
          const { supportedLocales, defaultLocale } = app(Translator);
          const detected = await this.detectLocale(httpRequest, { supportedLocales, defaultLocale });
          const locale =
            typeof detected === "string"
              ? resolveLocale(detected, supportedLocales, defaultLocale)
              : null;
          if (locale) {
            ctx.setLocale(locale);
          }
        }

        try {
          await app(MiddlewareRegistry).runMiddleware(middlewares);
        } catch (err) {
          refusedStatus = this.viewRefusalStatus(httpRequest, err, reportedQueryErrors);
          if (refusedStatus === null) {
            throw err;
          }
        }

        // After middleware, not at match time: `auth` is what puts the user on
        // the request context, and a route gated on a flag that targets signed-in
        // users has to see them. The route table is built once at boot and is
        // shared by every visitor, so this is the only place a per-user decision
        // about a route can be made.
        //
        // Clearing the match rather than throwing is what produces the real 404:
        // the framework renders the application's `404` view exactly when
        // `currentPathName` is null, so a gated route becomes indistinguishable
        // from one that was never defined — status, view and component tree
        // included. A `RequestBreakerError` here would instead return a bare
        // text body, which both looks broken and confirms the route exists.
        //
        // A missing record or a refusal joins the gate here rather than getting a branch of
        // its own, because the outcome is the same one and it is spelled in
        // exactly these three assignments. Short-circuited: a request whose
        // middleware already found nothing must not go on to evaluate flags.
        if (
          refusedStatus !== null ||
          (featureGates.length > 0 && !(await this.passesFeatureGates(featureGates)))
        ) {
          currentPathName = null;
          handlers = [];
          // `routePath` too, and not only for tidiness: it is what selects this
          // request's translation namespace below, so leaving it would serve the
          // gated route's dictionary alongside its 404 while a genuinely
          // unmatched path carries none. For an unannounced feature the
          // translation keys are usually the most descriptive thing about it,
          // which makes that difference the leak this block exists to prevent.
          //
          // Safe this late: the feature context was built and memoized by the
          // gate check above, so a `when` reading `ctx.request.routePath` has
          // already seen the real value.
          httpRequest.routePath = "";
        }

        const translator = app(Translator);
        // Two ways to be an i18n app now. `isEnabled` means the legacy
        // `prefetch` config has dictionaries to serve; configured
        // `supportedLocales` alone means the app uses `defineDictionary` and
        // still needs its locale detected, or every `useDictionary` would fall
        // back to its source language. `isLocaleAware` is the same predicate
        // the locale-prefix redirect above uses — they have to agree.
        const hasLegacyDictionaries = translator.isEnabled;
        const isI18nEnabled = translator.isLocaleAware;
        // Shipped whether or not the app is locale-aware: `useFormatter` and
        // `useDictionary(...).format` read the zone (and, without a resolved
        // locale, the default one) from here, so the browser formats in exactly
        // what the server rendered with and hydration finds the same text.
        const detectionRequest = new HttpRequest(req, httpRequest.params as any);
        let i18n: Record<string, any> = {
          defaultLocale: translator.defaultLocale,
          timeZone: translator.detectTimeZone(detectionRequest),
        };
        if (isI18nEnabled) {
          let locale = null;
          if (urlLocale) {
            locale = urlLocale.replaceAll("/", "");
            ctx.setLocale(locale);
          } else if (!localeRouted) {
            // Whatever middleware chose, else the default set above.
            locale = ctx.locale ?? translator.defaultLocale;
          } else {
            locale = translator.detectLocale(detectionRequest);
            ctx.setLocale(locale);
          }

          const translations = hasLegacyDictionaries
            ? translator.getPageTranslations(locale, httpRequest.routePath)
            : {};

          i18n = {
            ...i18n,
            supportedLocales: translator.supportedLocales,
            currentLocale: locale,
            dictionary: {
              [locale]: translations,
            },
            defaultLocale: translator.defaultLocale,
            // Tells the client router not to read or write a locale segment.
            ...(localeRouted ? {} : { localeRouting: "off" }),
          };
        }

        // Outside the `isI18nEnabled` branch on purpose. `defineDictionary`
        // needs no `translation` config at all — that is what `docs/i18n.md`
        // presents as the whole setup — so gating the preload on it left the
        // documented minimal app taking the unwarmed path: every
        // `useDictionary` suspends, and on a streamed route each component's
        // markup lands in `<div hidden>` behind a `$RC()` reveal instead of
        // inline in the shell (#286/#289). A reader without JS would see the
        // Suspense fallback where the page text belongs.
        //
        // An empty locale means the app configured none; `preloadDictionaries`
        // then warms each dictionary under its own source language, which is
        // the key `useDictionary` will ask for. It returns immediately when
        // nothing is registered, so an app with no dictionaries pays nothing.
        await preloadDictionaries(i18n.currentLocale ?? "");

        // Handlers gate the response — they decide redirects, status codes,
        // cookies — so they are awaited. Queries do not: `Query.prefetch`
        // starts its request the moment it is called (a live store, so a
        // prefetch after a handler's first `await` is no longer silently
        // dropped), and both response shapes stream whatever is still in
        // flight — the document as interleaved payload scripts, the `.json`
        // navigation payload as NDJSON lines (#290).
        // The loader's own lookup — `Page.findUniqueOrThrow(...)` guarding the
        // route — lands here. Becoming an unmatched request is the whole
        // answer: `currentPathName` being null is what makes the framework
        // render the application's `404` view, under a 404 for a page load and
        // under `is404` in a `.json` navigation's envelope. Same three
        // assignments as the gate above; this one cannot be folded into it
        // because a loader only runs after that decision is made.
        //
        // What it does NOT do is clear `ctx.serverQueries`. A loader that
        // prefetched before it threw keeps those results in the payload — they
        // ran as this user, under this request's policies, so it is waste
        // rather than a leak, and the guard belongs at the top of the loader
        // where the issue's example puts it.
        let data: unknown[];
        try {
          data = await Promise.all(handlers.map((fn) => fn(httpRequest as any)));
        } catch (err) {
          // A refusal too, as for middleware above (#726).
          refusedStatus = this.viewRefusalStatus(httpRequest, err, reportedQueryErrors);
          if (refusedStatus === null) {
            throw err;
          }
          currentPathName = null;
          handlers = [];
          httpRequest.routePath = "";
          data = [];
        }

        // The `404` view has no handler of its own: this is where the app
        // gives it a title and metadata (#954).
        let notFoundProps: void | Record<string, unknown> = undefined;
        if (currentPathName === null) {
          notFoundProps = await this.hooks.onNotFound(httpRequest, {
            status: refusedStatus ?? 404,
          });
          // Out of locale routing, the not-found page renders in the locale
          // current now, so `onNotFound` (or a handler before it threw) may
          // pick it with `Lang.setLocale` (#1099). `detectLocale` runs
          // before anyone knows the request ends here, so a rule meant only
          // for the 404 (say, `Accept-Language` where pages ignore it) has
          // nowhere else to live. Matched pages keep the payload decided
          // above; on locale-routed views the URL decides.
          if (isI18nEnabled && !localeRouted && ctx.locale && ctx.locale !== i18n.currentLocale) {
            const locale = ctx.locale;
            i18n = {
              ...i18n,
              currentLocale: locale,
              dictionary: {
                [locale]: hasLegacyDictionaries
                  ? translator.getPageTranslations(locale, httpRequest.routePath)
                  : {},
              },
            };
            await preloadDictionaries(locale);
          }
        }

        // The direction the page's locale is written in, settled once the
        // locale is. The layout's `htmlAttributes.dir`, `useDirection()` and
        // the bidi isolation of interpolated values all read it, so the server
        // and the hydrating browser agree, and `translation.directions`
        // reaches the browser without shipping the config.
        i18n = {
          ...i18n,
          dir: translator.direction(i18n.currentLocale ?? i18n.defaultLocale),
        };

        // The app's default fills whatever the handlers left unset (#1042).
        if (this.defaultMeta && !ctx.metadata.hasAllDefaultFields) {
          ctx.metadata.applyDefaults(
            typeof this.defaultMeta === "function"
              ? await this.defaultMeta(httpRequest)
              : this.defaultMeta,
          );
        }
        // And whether these views may be translated (#1087).
        if (this.translate !== undefined) {
          ctx.metadata.applyTranslateDefault(this.translate);
        }

        const cookies = ctx.cookies;
        const headers = ctx.headers;
        // A refusal depends on who asked, and turns into the page itself
        // when they may see it, at the same url: nothing may replay it.
        if (refusedStatus !== null) {
          headers.set("Cache-Control", "no-store");
        }
        // The status the route's own page answers with (#1456), named by its
        // loader or middleware with `req.ctx().setStatus`. Only for the
        // route's own view: a request that became the `404` view answers that.
        const pageStatus = currentPathName ? (ctx.status ?? 200) : null;
        // A 429 or a 503 is a moment's answer: no cache keeps it unless the
        // loader said how. Before the static view's `cacheControl`, which
        // leaves a header that is there alone.
        if (pageStatus !== null && pageStatus >= 300 && !headers.has("Cache-Control")) {
          headers.set("Cache-Control", "no-store");
        }

        pageData = {
          data,
          cookies,
          headers,
          user: ctx.user,
          prefetchedData: ctx.serverQueries.snapshotResolved(),
          currentPathName,
          params: httpRequest.params,
          urlLocaleSegment,
          meta: ctx.renderMeta(),
          appId: app(KernelId).id,
          // After the handlers, deliberately: middleware and handlers are what
          // populate `ctx.user`, and a flag targeted at a signed-in user has to
          // see them. Before the render, necessarily: the document payload is
          // written as `bootstrapScriptContent` at the top of the body, so a
          // flag discovered mid-render could not be added to it.
          features: await app(FeatureManager).forClient(),
        };

        const { params, user } = pageData;

        const viewData = {};
        const breadcrumbs = {};
        for (const part of data ?? []) {
          const [key, value] = Object.entries(part)?.[0] ?? [];
          if (!key || !value) {
            continue;
          }
          breadcrumbs[`${key}:${currentPathName}`] = (value as any).breadcrumb;
          viewData[key] = value;
        }
        // The static not-found document's props (#828). Only there: the app's
        // hydrated `404` would ship them in its payload to a view that takes none.
        const notFoundDocument =
          currentPathName === null && this.notFound && !isViewDataRequest
            ? this.notFound.static
            : undefined;
        if (notFoundDocument && notFoundProps) {
          viewData["404"] = notFoundProps;
        }

        const fileOutput: FileOutput | undefined = (viewData as any).FILE;
        if (fileOutput) {
          // No `session_id` of gemi's own, as for a static view: the cookies
          // sent are the ones the handler and middleware set.
          try {
            await this.onRequestEnd(httpRequest, { mintSession: false });
          } catch (err) {
            Log.error(err?.message ?? 'Error in "onRequestEnd" event handler', {
              err: JSON.stringify(err),
            });
          }

          // A handler's own Response carries the context too — `cache:public`,
          // a `Vary` — with its own headers winning, as on an api route.
          let response: Response;
          if (fileOutput instanceof Response) {
            response = mergeContextIntoResponse(fileOutput, headers, cookies);
          } else {
            for (const cookie of cookies) {
              headers.append("Set-Cookie", cookie.toString());
            }
            response = await createFileResponse(fileOutput, headers);
          }
          return dropCookiesFromSharedCacheable(response, currentPathName);
        }

        if (isViewDataRequest) {
          // NDJSON: envelope first — sent at handler speed — then one line
          // per query as it settles (#290). The client commits the
          // navigation off the envelope and hydrates the rest as it lands.
          headers.set("Content-Type", "application/x-ndjson; charset=utf-8");
          // The body depends on the route the client came from, so no shared
          // cache may serve one client's partial response to another.
          headers.append("Vary", `${PARTIAL_RENDER_HEADER}, ${ROUTE_PARTS_HEADER}, ${ROUTES_VERSION_HEADER}`);

          cookies.forEach((cookie) => headers.append("Set-Cookie", cookie.toString()));
          privateWhenSettingCookies(headers, currentPathName);

          await this.hooks.onRequestEnd(httpRequest);

          const envelope = {
            // Nothing that rendered touched the metadata, so the segments
            // that were skipped are still the ones that own it.
            meta: partial && !ctx.metadata.touched ? null : pageData.meta,
            data: {
              [urlPathname]: viewData,
            },
            breadcrumbs,
            // Resolved-so-far; the rest streams behind the envelope. The
            // snapshot marks its entries shipped so they aren't sent twice.
            prefetchedData: ctx.serverQueries.snapshotResolved(),
            i18n,
            // Sent on every navigation, **including a partial render**. Unlike
            // `meta`, flags are a property of the request rather than of the
            // segments that re-ran — omitting them on a partial would leave the
            // client showing the previous route's flag values.
            features: pageData.features,
            is404: !currentPathName,
            appId: pageData.appId,
            partial,
            // Only for a client that asks, and never for a request that became
            // the `404` view: a refused route is not named.
            ...(knownParts && currentPathName !== null
              ? this.routeAnswer(table, currentPathName, params, knownParts)
              : {}),
          };

          return new Response(
            createRoutePayloadStream(envelope, ctx.serverQueries, undefined, ({ aborted }) =>
              // No shell was marked, so the summary reports
              // `shellAt === settledAt` — the NDJSON body is one payload, not
              // a shell followed by streamed content.
              runInRequestScope(() =>
                this.completeStream(httpRequest, ctx.serverQueries.summarize(aborted)),
              ),
            ),
            {
              headers,
              // The status the page load answers (#1427): a path no route
              // has, a missing record or a refusal is not a 200 to whoever
              // probes the `.json` address. The client router reads an NDJSON
              // body whatever its status; `is404` is what it renders by.
              // A loader's own status (#1456) the same way: the client router
              // renders the route's view by the envelope, not the status.
              status: pageStatus ?? refusedStatus ?? 404,
            },
          );
        }

        headers.set("Content-Type", "text/html; charset=utf-8");

        // The streamed/settled decision is UA-derived (crawlers get inline
        // settled documents), so the body varies by User-Agent and a shared
        // cache must key on it — otherwise a cached browser shell full of
        // fallbacks and reveal scripts gets served to a bot. `no-stream`
        // routes serve one settled body to everyone, so they stay cacheable
        // without the (CDN-hostile) Vary.
        // A static view is one settled body for everyone, like `no-stream` —
        // unless the request became a 404, which renders as usual.
        //
        // A missing record turned a static route into the app's hydrated
        // `404`, which gets the cookies a hydrated page does — or into the
        // static `notFound` document, which gets that page's (#828).
        const documentStatic = currentPathName ? staticView : notFoundDocument;
        const staticDocument = Boolean(documentStatic);
        const documentCookies = staticCookiePolicy(documentStatic);
        if (!noStream && !staticDocument) {
          headers.append("Vary", "User-Agent");
        }

        if (!staticDocument || documentCookies.session) {
          ensureSessionId();
        }

        for (const cookie of cookies) {
          headers.append("Set-Cookie", cookie.toString());
        }

        // const { csrfToken, csrfTokenHMAC } = this.generateCSRFTokenWithHmac();

        if (!staticDocument || documentCookies.csrf) {
          const csrfToken = Bun.CSRF.generate(process.env.SECRET);
          headers.append(
            "Set-Cookie",
            `csrf_token=${csrfToken}; HttpOnly; Secure; SameSite=Strict; Expires=${new Date(Date.now() + 1000 * 60 * 60 * 24).toUTCString()}`,
          );
        }

        try {
          await this.onRequestEnd(httpRequest, {
            mintSession: !staticDocument || documentCookies.session,
          });
        } catch (err) {
          Log.error(err?.message ?? 'Error in "onRequestEnd" event handler', {
            err: JSON.stringify(err),
          });
        }

        // The `notFound` page's `cacheControl` is for a path no route has
        // (#828). A route that became a 404 (a refusal, a missing record, a
        // feature gate) depends on who asked, so a shared cache must not keep it.
        if (staticDocument && (currentPathName || !matched)) {
          applyStaticCacheControl(headers, documentStatic!);
        }
        // A hydrated page under `cache:public` sets `session_id` and
        // `csrf_token`, so it is lowered to private (#1098). A static page
        // that set a cookie is already `private, no-store` above.
        privateWhenSettingCookies(headers, currentPathName);

        // A hydrated document's inline scripts carry the request's nonce, the
        // one the app's own CSP header reads with `cspNonce()` (#1195). A
        // static one has none of its own: its scripts are allowed by hash
        // (`renderStatic`), so it stays one cacheable body.
        const cspNonce = staticDocument ? undefined : cspNonceOf(req);
        if (!staticDocument) {
          applyStrictCsp(headers, this.csp, { nonce: cspNonce });
        }
        // Whoever minted it, a nonce must not reach a shared cache.
        if (mintedCspNonce(req)) {
          privateWhenNonced(headers, currentPathName, staticDocument);
        }

        return await this.render({
          req: httpRequest,
          table,
          runInRequestScope,
          csrfTokenHMAC: Buffer.from(""),
          currentPathName,
          headers,
          i18n,
          params,
          pathname: url.pathname,
          serverQueries: ctx.serverQueries,
          userAgent: req.headers.get("user-agent"),
          noStream,
          noTheme,
          url,
          user,
          viewData,
          breadcrumbs,
          urlLocaleSegment,
          meta: pageData.meta,
          appId: pageData.appId,
          features: pageData.features,
          isOgRequest,
          // Not when the request became a 404 (a gate or a missing record):
          // that renders the app's `404` view, which hydrates as usual —
          // unless these views have a static `notFound` (#828).
          staticView: documentStatic,
          refusedStatus: refusedStatus ?? undefined,
          status: pageStatus ?? undefined,
          cspNonce,
        });
      } catch (err) {
        if (err.kind === GEMI_REQUEST_BREAKER_ERROR) {
          // A cookie set before the break (an OAuth round trip's state cookie
          // ahead of `Redirect.external`) goes out with it, as on an api route.
          const broken = isViewDataRequest
            ? viewDataBreakResponse(err.payload.viewData ?? err.payload.api, pageUrlOf(url))
            : viewBreakResponse(err.payload.view);
          // A middleware's own Response (#1481) carries the context's headers
          // too, as on an api route: a `cors` after it, a `Cache-Control`.
          if (err instanceof RespondWith) {
            return mergeContextIntoResponse(broken, ctx.headers, ctx.cookies);
          }
          for (const cookie of ctx.cookies) broken.headers.append("Set-Cookie", cookie.toString());
          return broken;
        }
        // `Query.instant` rethrows the entry's error object into this catch —
        // already reported when the rejection settled, so skip the duplicate.
        if (!reportedQueryErrors.has(err)) {
          this.hooks.onRequestFail(httpRequest, err);
        }
        // A loader or a middleware read a policied model it may not see. Left
        // to throw, it became the server's 500, whose body in production is
        // the error's stack and so the policy's message: a server error for
        // what is a refusal. The developer keeps the reason through
        // `onRequestFail` above and the log; the client gets the api's 403
        // body on a `.json` navigation and a 403 page otherwise.
        if (isPolicyDeniedError(err)) {
          console.error(err);
          return isViewDataRequest ? policyDeniedResponse() : viewBreakResponse(policyDeniedView());
        }
        // The same refusal one step removed: the loader's `Query.instant` hit
        // an api route that answered 403, a policy denial there among them.
        // The api side logged it and the query's rejection reported it, so
        // the view only passes the refusal on instead of turning it into a
        // 500.
        if (err instanceof QueryError && err.status === 403) {
          return isViewDataRequest ? policyDeniedResponse() : viewBreakResponse(policyDeniedView());
        }
        throw err;
      }
    }, carried);
  }
}

/** The parts the browser says it has; `null` for a client that does not say. */
function knownPartIds(req: Request): Set<string> | null {
  const header = req.headers.get(ROUTE_PARTS_HEADER);
  return header === null ? null : new Set(header.split(",").map((id) => id.trim()));
}

/** Source of `{ view: () => import(url) }`, for the bootstrap script. */
function loadersSource(chunks: Record<string, string>): string {
  const entries = Object.entries(chunks).map(
    ([view, url]) => `${JSON.stringify(view)}:()=>import(${JSON.stringify(url)})`,
  );
  return `{${entries.join(",")}}`;
}

/** `elements` with the request's CSP nonce, when there is one (#1195). */
function withNonce(elements: ReactElement[], nonce: string | undefined): ReactElement[] {
  return nonce ? elements.map((element) => cloneElement(element, { nonce } as never)) : elements;
}

/** The visitor's stored theme, if the cookie holds one gemi recognises. */
function readThemeCookie(req: HttpRequest, cookie: string): ThemeData["value"] {
  const value = req.cookies?.get(cookie);
  return isTheme(value) ? value : null;
}
