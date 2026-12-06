import {
  useCallback,
  useContext,
  useEffect,
  useInsertionEffect,
  useRef,
  useState,
  StrictMode,
  memo,
  useTransition,
  Suspense,
  useSyncExternalStore,
} from "react";

import type { PropsWithChildren, ComponentType, lazy } from "react";
import { ErrorBoundary, type FallbackProps } from "react-error-boundary";

import { ServerDataContext } from "./ServerDataProvider";
import { ClientRouterContext, ClientRouterProvider } from "./ClientRouterContext";
import type { ComponentTree } from "./types";
import {
  ComponentsContext,
  ComponentsProvider,
  loadViewModule,
  subscribeViewModules,
} from "./ComponentContext";
import { QueryManagerContext, QueryManagerProvider, type QueryConfig } from "./QueryManagerContext";
import { I18nProvider } from "./I18nContext";
import { useNavigate } from "./useNavigate";
import { type PageData, type RouteState, RouteStateProvider } from "./RouteStateContext";
import type { Action } from "history";
import { useRouteData } from "./useRouteData";
import { rememberDocumentLocale, updateMeta } from "./Head";
import { resolveHtmlAttributes, textDirection, type RootLayoutProps } from "./htmlAttributes";
import { DocumentDirectionContext } from "./useDirection";
import { RouteTransitionProvider } from "./RouteTransitionProvider";
import { ThemeProvider } from "./ThemeProvider";
import { canonicalPath } from "../utils/pathParams";
import { initialRenderedRoute } from "../utils/partialRender";
import { mergeCarriedSegments } from "./helpers/mergeCarriedSegments";
import { routeDataUrl } from "./helpers/routeDataUrl";
import { loadRoutePayload } from "./helpers/loadRoutePayload";
import { isExternalRedirect } from "../utils/intendedUrl";
import {
  resetAuthenticationIncident,
  setAuthenticationNavigator,
} from "./authenticationErrors";
import {
  isChunkLoadError,
  navigationStarted,
  recoverFromBuildMismatch,
  recoverFromRedirectLoop,
} from "./chunkLoadRecovery";
import { restoreScroll } from "./scrollRestoration";

declare global {
  interface Window {
    loaders: Record<string, () => void>;
  }
}

function sameViews(a: string[] = [], b: string[] = []) {
  return a.length === b.length && a.every((view, i) => view === b[i]);
}

interface RouteProps {
  componentPath: string;
  pathname: string;
  action: Action | null;
}

/**
 * The error UI of a view that exports no `Error` of its own. Plain markup with
 * a few inline styles, so it stays readable when the page's stylesheet is the
 * thing that failed to load. A chunk that would not load (a deploy between page
 * load and navigation, two releases serving at once) cannot be fixed by
 * rendering the view again, since the browser keeps the failed import, so then
 * it offers a full reload of the page instead of a reset.
 */
const DefaultQueryErrorFallback = (props: FallbackProps) => {
  const stale = isChunkLoadError(props.error);
  return (
    <div role="alert" style={fallbackStyle}>
      <p style={{ margin: "0 0 12px" }}>
        {stale ? "This page didn't finish loading." : "Something went wrong."}
      </p>
      <button
        type="button"
        style={fallbackButtonStyle}
        onClick={() => (stale ? window.location.reload() : props.resetErrorBoundary())}
      >
        {stale ? "Reload page" : "Try again"}
      </button>
    </div>
  );
};

const fallbackStyle = {
  padding: "24px 16px",
  fontFamily: "system-ui, -apple-system, sans-serif",
  fontSize: "15px",
  lineHeight: 1.5,
} as const;

const fallbackButtonStyle = {
  font: "inherit",
  padding: "6px 14px",
  border: "1px solid currentColor",
  borderRadius: "6px",
  background: "transparent",
  color: "inherit",
  cursor: "pointer",
} as const;

const Route = memo((props: PropsWithChildren<RouteProps>) => {
  const { componentPath, pathname } = props;
  const { viewImportMap, getViewModule } = useContext(ComponentsContext);
  const { clearErrors } = useContext(QueryManagerContext);
  const { data } = useRouteData();

  // `Loading` / `Error` are optional named exports of the view module,
  // subscribed so a Route that rendered before its chunk arrived re-reads
  // the registry once it lands. On the server `getViewModule` reads the
  // eagerly-loaded modules the http server passed in — a streaming render
  // suspends for real, so the `Loading` fallback it puts in the shell must be
  // the same one the client hydrates.
  const getModule = useCallback(
    () => getViewModule?.(componentPath),
    [getViewModule, componentPath],
  );
  const mod = useSyncExternalStore(subscribeViewModules, getModule, getModule);

  const componentData = data?.[pathname]?.[componentPath] ?? {};
  const Component = viewImportMap[componentPath];

  if (!Component) {
    const NotFound = viewImportMap["404"];
    return <NotFound />;
  }
  const Loading = mod?.Loading;
  const ErrorFallback = mod?.Error ?? DefaultQueryErrorFallback;

  return (
    <ErrorBoundary FallbackComponent={ErrorFallback} resetKeys={[pathname]} onReset={clearErrors}>
      <Suspense fallback={Loading ? <Loading /> : null}>
        {/* Keyed by view path so swapping views remounts the view (fresh
            state), while the boundary above — keyed by tree slot in `Tree` —
            stays revealed across the swap. */}
        <Component key={componentPath} {...componentData}>
          {props.children}
        </Component>
      </Suspense>
    </ErrorBoundary>
  );
});

export const Tree = memo(
  (props: {
    action: Action;
    tree: ComponentTree;
    entries: string[];
    pathname: string;
    /** Index into `entries` this level of the tree renders. */
    depth?: number;
  }) => {
    const { entries, tree, pathname, action, depth = 0 } = props;

    return (
      <>
        {/* `entries` is the matched route's chain, outermost layout first, so
            each level renders the one view at its own position. Matching on
            membership instead mounted a view twice when it also sat at
            another depth of the tree (#788). */}
        {tree
          .filter(([path]) => path === entries[depth])
          .map((node, slot) => {
            const [path, subtree] = node;
            // Keyed by tree SLOT, not by view path: the Suspense/error
            // boundary inside `Route` must survive a sibling swap (Home →
            // Pricing under the same layout), so React treats it as already
            // revealed and a suspending navigation keeps the previous page on
            // screen. A path key would remount the boundary every navigation,
            // and a brand-new boundary commits its fallback the moment any
            // sibling content (the layout's re-rendered chrome) commits —
            // blanking the outgoing page. The view itself still remounts when
            // the path changes: `Route` keys its Component render.
            if (subtree.length > 0) {
              return (
                <Route
                  action={action}
                  key={`slot-${slot}`}
                  componentPath={path}
                  pathname={pathname}
                >
                  <Tree
                    action={action}
                    tree={subtree}
                    entries={entries}
                    pathname={pathname}
                    depth={depth + 1}
                  />
                </Route>
              );
            }
            return (
              <Route
                action={action}
                key={`slot-${slot}`}
                componentPath={path}
                pathname={pathname}
              />
            );
          })}
      </>
    );
  },
);

/**
 * How many redirects one navigation follows client-side before gemi stops and
 * loads the page in full. Each hop is a `history.replaceState`, and a loop of
 * them (two routes redirecting to each other) used to spin until the browser
 * threw: Safari allows 100 calls in 10 seconds.
 */
const MAX_CLIENT_REDIRECTS = 5;

const Routes = (props: { componentTree: ComponentTree }) => {
  const { componentTree } = props;
  const [isPending, startTransition] = useTransition();
  const [isFetching, setIsFetching] = useState(false);
  const { routerSubject, fetchRouteCSS, preloadRouteModules, takePrefetched } =
    useContext(ClientRouterContext);
  const { hydrate } = useContext(QueryManagerContext);

  const [transitionPath, setTransitionPath] = useState<[string, string]>([
    null,
    routerSubject?.getValue().pathname,
  ]);

  const {
    breadcrumbs,
    pageData,
    i18n,
    prefetchedData,
    features,
    appId: currentAppId,
    buildId,
    router,
  } = useContext(ServerDataContext);
  const isNotFoundDocument = Boolean(router?.is404);

  const [routeState, setRouteState] = useState<RouteState & PageData>({
    params: routerSubject?.getValue().params,
    search: routerSubject?.getValue().search,
    pathname: routerSubject?.getValue().pathname,
    views: routerSubject?.getValue().views,
    action: null,
    key: routerSubject?.getValue().key,
    hash: routerSubject?.getValue().hash,
    state: routerSubject?.getValue().state,
    routePath: routerSubject?.getValue().routePath,
    locale: routerSubject?.getValue().locale,
    breadcrumbs,
    data: pageData,
    i18n,
    prefetchedData,
    features: features ?? {},
    appId: currentAppId,
  });

  // Stable for the router's lifetime (#1383).
  const { replace } = useNavigate();

  // `onAuthenticationError`'s `redirect()` navigates through the router, and
  // its sign-in URL carries the page on screen without the locale segment, as
  // the server's redirect does (#1119).
  useEffect(
    () =>
      setAuthenticationNavigator({
        replace: (path) => {
          void replace(path);
        },
        current: () => {
          const state = routerSubject?.getValue();
          return state ? { pathname: state.pathname, search: state.search ?? "" } : null;
        },
      }),
    [routerSubject, replace],
  );
  // Once per navigation, after it has committed: by the history entry, so two
  // navigations that render the same views each get their scroll (#1215).
  const { key: navigationKey, action, hash = "" } = routeState;
  const shallow = Boolean(routeState.state?.shallow);
  useEffect(() => {
    if (navigationKey === undefined) return;
    restoreScroll({ key: navigationKey, action, hash, shallow });
  }, [navigationKey, action, hash, shallow]);

  // A new page is a new incident.
  useEffect(() => {
    resetAuthenticationIncident();
  }, [routeState.pathname, routeState.search]);

  // Adopt what the document was rendered with. Without this the initial payload
  // only ever reaches a component that mounts on the first render, and one that
  // mounts on a later navigation — into a route whose layout has since been
  // carried forward rather than re-run — would fetch it over `/api` instead.
  useEffect(() => {
    hydrate(prefetchedData);
  }, [hydrate, prefetchedData]);

  // The route currently on screen, in `x-gemi-from` form. Updated when a
  // response is committed, never when one is merely requested — a navigation
  // that fails must leave the base the server carries segments from intact.
  //
  // A 404 document mounted only the `404` view, so it carries nothing, as
  // after a navigation that ended in `is404`.
  const renderedRouteRef = useRef(isNotFoundDocument ? "" : initialRenderedRoute(routeState));

  // The views on screen, for the subscriber below, whose closure outlives the
  // render it was created in.
  //
  // Recorded in an insertion effect, which runs while the commit mutates the
  // DOM, before any layout effect in the tree. A passive (or layout) effect
  // here runs after the routes' own layout effects, so a shallow navigation
  // sent from one of them right after a route commits was measured against
  // the previous route's views and fetched again.
  const committedViewsRef = useRef(routeState.views);
  useInsertionEffect(() => {
    committedViewsRef.current = routeState.views;
  }, [routeState.views]);

  // What the subscriber below calls, read at call time. The subscription
  // itself depends on nothing that changes between navigations (#1383): one
  // that is torn down and re-made in a navigation's commit misses whatever a
  // view's effect sends in that commit — the effects run child-first, between
  // the unsubscribe and the new subscribe, and `Subject` does not replay.
  const subscriberDepsRef = useRef({
    fetchRouteCSS,
    preloadRouteModules,
    takePrefetched,
    hydrate,
    buildId,
  });
  useInsertionEffect(() => {
    subscriberDepsRef.current = {
      fetchRouteCSS,
      preloadRouteModules,
      takePrefetched,
      hydrate,
      buildId,
    };
  });

  // The URLs the current navigation has been redirected through, starting with
  // the one it set out for. `followingRedirectRef` is set just before the
  // router follows a redirect, whose `replace` reaches the subscriber below
  // synchronously, so that navigation carries the chain on; any other
  // navigation starts a new one.
  const redirectChainRef = useRef<string[]>([]);
  const followingRedirectRef = useRef(false);

  useEffect(() => {
    return routerSubject?.subscribe(async (routerState) => {
      const { fetchRouteCSS, preloadRouteModules, takePrefetched, hydrate, buildId } =
        subscriberDepsRef.current;
      const { pathname, search, state, views } = routerState;
      const here = currentUrl();
      redirectChainRef.current = followingRedirectRef.current
        ? [...redirectChainRef.current, here]
        : [here];
      followingRedirectRef.current = false;
      // A full load an earlier navigation started and the page is still here
      // for was cancelled ("Stay" on a dirty editor's prompt): this navigation
      // gets its own recovery rather than being discarded behind it.
      navigationStarted();
      setTransitionPath((current) => {
        const [, prevTarget] = current;
        return [prevTarget, pathname];
      });
      if (routerState.views.length === 0) {
        // Same reason as the `is404` branch below: the tree about to be mounted
        // carries none of the segments the stale `from` would have the server
        // skip.
        renderedRouteRef.current = "";
        setRouteState((routerState) => ({
          ...routerState,
          views: ["404"],
        }));
        return;
      }

      // A shallow navigation keeps the data on screen, so it can only stay
      // shallow while the views do too: a different set of views has nothing
      // under the current data and would mount with empty props (#1048).
      // Anything else is fetched like a normal navigation.
      if (state?.shallow && sameViews(views, committedViewsRef.current)) {
        setRouteState((state) => ({
          ...state,
          ...routerState,
          // The same page under another spelling (`/u/john%40x.com` from
          // `/u/john@x.com`): its data has to be found under the new one.
          ...(pathname !== state.pathname &&
          canonicalPath(pathname) === canonicalPath(state.pathname) &&
          state.data?.[state.pathname]
            ? { data: { ...state.data, [pathname]: state.data[state.pathname] } }
            : null),
        }));
        return;
      }

      const localeSegment = routerState.locale ? `/${routerState.locale}` : "";

      const url = routeDataUrl({ pathname, search, localeSegment });
      const from = renderedRouteRef.current;
      setIsFetching(true);

      // `fetchRouteCSS` keys off the route manifest, so it needs the pattern
      // rather than the concrete path — `/posts/:id`, not `/posts/123`.
      fetchRouteCSS(routerState.routePath).catch((e) => console.error(e));
      // Announced before the imports below start, so each view's own static
      // imports are already in flight rather than discovered one parse at a
      // time once its chunk lands (#352).
      preloadRouteModules(routerState.routePath);
      // Through `loadViewModule` so the module registry — and with it each
      // view's `Loading`/`Error` exports — is populated before the
      // transition commits the new surface.
      //
      // The rejection is handled by the route's `lazy()`, which reaches the
      // same import, and by the chunk recovery inside `loadViewModule`; left
      // unhandled here it was only noise in an error reporter .
      for (const component of views) {
        loadViewModule(component).catch(() => {});
      }

      const payload = await loadRoutePayload({
        url,
        from,
        takePrefetched,
        renderedRoute: () => renderedRouteRef.current,
        // Query results streaming behind the envelope (#290): hydrating each
        // settles the segment suspended on it — the same wake path streamed
        // documents use.
        onQueryPayload: ([path, variantKey, data]) => {
          hydrate({ [path]: { [variantKey]: data } });
        },
        // Another build answered (a deploy in progress, two releases behind
        // one load balancer): its data is for its own views, and rendering it
        // with this page's views is how a deploy became "Something went
        // wrong" (#1056). The page is loaded in full instead, once per URL.
        buildId,
        onOtherBuild: (serverBuild) =>
          recoverFromBuildMismatch({
            url: window.location.href,
            clientBuild: buildId!,
            serverBuild,
          }),
      });

      if (payload) {
        const {
          data,
          i18n,
          prefetchedData,
          breadcrumbs,
          meta,
          directive = {},
          is404 = false,
          appId,
          features,
        } = payload;
        updateMeta(meta, i18n?.currentLocale ?? i18n?.defaultLocale, i18n?.dir);
        if (directive?.kind === "Redirect") {
          // An absolute URL (`Redirect.external`, an off-origin sign-in page)
          // is not a route: the router would prefix a locale and look it up.
          if (isExternalRedirect(directive?.path)) {
            window.location.replace(directive.path);
          } else if (directive?.path) {
            const chain = redirectChainRef.current;
            const target = new URL(directive.path, window.location.href);
            // Back to a URL this navigation already passed through, or more
            // hops than any sane redirect chain takes: a loop. Following it
            // would replace the history entry forever, so the page is loaded
            // in full instead, once; the server answers a document request
            // afresh. Refused (it already did that inside the cooldown), the
            // current page stays on screen.
            if (
              chain.includes(target.pathname + target.search) ||
              chain.length > MAX_CLIENT_REDIRECTS
            ) {
              console.error(
                `gemi: stopped following client redirects that loop: ${[...chain, target.pathname + target.search].join(" -> ")}`,
              );
              if (!recoverFromRedirectLoop(target.href)) {
                setIsFetching(false);
              }
              return;
            }
            // `directive.path` is a concrete url the server built, not a route
            // pattern, so there is nothing to substitute. It used to need an
            // empty `params` and an `as unknown` to get past the signature —
            // the framework's own copy of the bug apps hit.
            followingRedirectRef.current = true;
            void replace(directive.path);
            // Only the navigation `replace` started synchronously may carry the
            // chain; one that did not happen (same URL, an absolute path) must
            // not hand it to the next, unrelated navigation.
            followingRedirectRef.current = false;
          }

          return;
        }

        // Returns, rather than falling through. The commit below spreads
        // `routerState`, which carries the *matched* route's views — so without
        // the return this updater's `["404"]` is queued and then overwritten in
        // the same batch, and the route renders its real views with no data.
        //
        // Reachable only since `.feature()`: a path the client cannot match is
        // caught by the `views.length === 0` guard above and never fetched, so
        // `is404` from the server used to imply an empty client `views`. A gated
        // route keeps its manifest entry, which is exactly the case where the
        // server says 404 and the client still knows how to render the page.
        if (is404) {
          // Not `${pathname}${search}`. `x-gemi-from` tells the server which
          // segments are already mounted so it can skip their handlers, and
          // after this commit the mounted tree is `["404"]` — none of the target
          // route's layouts, and none of the previous route's either. The empty
          // string is what the server reads as "carry nothing".
          renderedRouteRef.current = "";
          startTransition(() => {
            setRouteState((state) => ({
              ...state,
              ...routerState,
              appId,
              i18n,
              features: features ?? state.features,
              // After the spread, deliberately.
              views: ["404"],
            }));
          });
          setIsFetching(false);
          return;
        }

        const carriedViews: string[] = payload.partial?.carriedViews ?? [];
        renderedRouteRef.current = `${pathname}${search}`;

        // Adopt what the server just prefetched before the new surface mounts
        // and its queries read the cache, otherwise they refetch it over /api.
        // Safe here: this callback is async, so we are past the render phase.
        hydrate(prefetchedData);

        startTransition(() => {
          setRouteState((state) => ({
            ...routerState,
            appId,
            i18n,
            // `?? state.features` rather than a bare assignment: an error-path
            // or older-server envelope carrying no flags must leave the current
            // values on screen, not blank every flag mid-session.
            features: features ?? state.features,
            prefetchedData,
            ...mergeCarriedSegments(
              state,
              { pathname, routePath: routerState.routePath, data, breadcrumbs },
              carriedViews,
            ),
          }));
        });
      }
      setIsFetching(false);
    });
  }, [routerSubject, replace]);

  return (
    <RouteTransitionProvider
      isPending={isPending}
      isFetching={isFetching}
      transitionPath={transitionPath}
    >
      <RouteStateProvider state={routeState}>
        <Tree
          action={routeState.action}
          // The path the router is on, as the server keyed the view data: the
          // requested URL, or the history entry's after a navigation. Not
          // rebuilt from the params, which are decoded (#1322): re-encoding
          // `john@x.com` gives `john%40x.com`, and a `:` in a concrete path
          // would be read as a param.
          pathname={routeState.pathname || "/"}
          tree={componentTree}
          entries={routeState.pathname ? routeState.views : ["404"]}
        />
      </RouteStateProvider>
    </RouteTransitionProvider>
  );
};

function currentUrl() {
  return window.location.pathname + window.location.search;
}

export const ClientRouter = (props: {
  viewImportMap?: Record<string, ReturnType<typeof lazy>>;
  /** Server only: full view modules for `Loading`/`Error` fallbacks. */
  viewModules?: Record<string, Record<string, any>>;
  RootLayout: ComponentType<RootLayoutProps>;
  /** App-wide `useQuery` defaults; per-call config always wins. */
  queryConfig?: QueryConfig;
}) => {
  const { RootLayout } = props;
  const {
    routeManifest,
    router,
    componentTree,
    pageData,
    cssManifest,
    modulePreloadManifest,
    assetBase,
    breadcrumbs,
    i18n,
    meta,
  } = useContext(ServerDataContext);
  const locale = i18n.currentLocale ?? i18n.defaultLocale;
  const localeDir = i18n.dir ?? textDirection(locale);
  const htmlAttributes = resolveHtmlAttributes(meta?.htmlAttributes, locale, localeDir);
  const documentDirection =
    htmlAttributes.dir === "auto" ? localeDir : htmlAttributes.dir;
  rememberDocumentLocale(locale, Boolean(meta?.htmlAttributes));

  return (
    <ThemeProvider>
      <I18nProvider>
        <QueryManagerProvider queryConfig={props.queryConfig}>
          <ComponentsProvider viewImportMap={props.viewImportMap} modules={props.viewModules}>
            <ClientRouterProvider
              cssManifest={cssManifest}
              modulePreloadManifest={modulePreloadManifest}
              assetBase={assetBase}
              searchParams={router.searchParams}
              params={router.params}
              pageData={pageData}
              is404={router.is404}
              is500={false}
              pathname={router.pathname}
              currentPath={router.currentPath}
              routeManifest={routeManifest}
              breadcrumbs={breadcrumbs}
              urlLocaleSegment={router.urlLocaleSegment}
            >
              <StrictMode>
                <DocumentDirectionContext.Provider value={documentDirection}>
                  <RootLayout locale={i18n.currentLocale} htmlAttributes={htmlAttributes}>
                    <Routes componentTree={componentTree} />
                  </RootLayout>
                </DocumentDirectionContext.Provider>
              </StrictMode>
            </ClientRouterProvider>
          </ComponentsProvider>
        </QueryManagerProvider>
      </I18nProvider>
    </ThemeProvider>
  );
};
