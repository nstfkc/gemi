import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  memo,
  type ComponentProps,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type SyntheticEvent,
} from "react";

import { applyParams } from "../utils/applyParams";
import { canonicalPath } from "../utils/pathParams";
import { routeHref } from "../utils/routeHref";
import { isAbsoluteUrl, type AbsoluteUrl } from "../utils/domainUrl";
import { useLocation } from "./useLocation";
import type { UrlParser, ViewResult } from "./types";
import { useNavigate } from "./useNavigate";
import type { ViewRPC } from "./rpc";
import type { Prettify } from "../utils/type";
import { useParams } from "./useParams";
import { I18nContext } from "./I18nContext";
import { useRouteTransition } from "./RouteTransitionProvider";
import { usePrefetch } from "./usePrefetch";
import { ClientRouterContext } from "./ClientRouterContext";

type Views = {
  [K in keyof ViewRPC as K extends `view:${infer P}`
    ? P
    : never]: ViewResult<K>;
};

type Search = Record<string, string | number | boolean | undefined | null>;

/**
 * When to warm the target route's data, styles and chunks.
 *
 * - `hover` — the moment the pointer arrives, or on touch or keyboard focus.
 * - `intent` — hover held long enough to read as intent, so a cursor sweeping
 *   across a nav bar does not fire a request per link it crosses.
 * - `viewport` — as the link comes into view.
 * - `render` — as soon as the link renders.
 *
 * Several can be combined. The useful pairing is a bulk strategy with an
 * interactive one — `["viewport", "intent"]` warms the link on the way past and
 * warms it again on approach if the cached payload has since gone stale.
 * `hover` and `intent` together is just `hover`, since it fires first.
 *
 * Every strategy stands down on metered or very slow connections.
 */
export type PrefetchStrategy = "hover" | "intent" | "viewport" | "render";

/** How long the pointer has to rest on an `intent` link before it counts. */
const INTENT_DELAY = 100;

/** How far ahead of the viewport a `viewport` link starts warming. */
const VIEWPORT_MARGIN = "200px";

type LinkBaseProps<T extends keyof Views> = Omit<
  ComponentProps<"a">,
  "href"
> & {
  active?: boolean;
  href: T;
  hash?: string;
  /** Off unless set. `false` is accepted so it can be driven by a variable. */
  prefetch?: PrefetchStrategy | readonly PrefetchStrategy[] | false;
  params: UrlParser<T>;
  search?: T extends keyof Views
    ? Views[T]["input"] extends Record<string, never>
      ? Search
      : Prettify<Partial<Views[T]["input"]> & Search>
    : Search;
};

/** A link to one of the app's own view routes, handled by the client router. */
export type LinkProps<T extends keyof Views, U = UrlParser<T>> = U extends Record<
  string,
  never
>
  ? Omit<LinkBaseProps<T>, "params">
  : LinkBaseProps<T>;

function normalizeSearch(search: Search): Record<string, string> {
  return Object.fromEntries(
    Object.entries(search)
      .filter(([_k, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, String(v)]),
  ) as Record<string, string>;
}

/** A link to another host — `useDomain().url(...)` — which the router cannot reach. */
export type ExternalLinkProps = Omit<ComponentProps<"a">, "href"> & {
  href: AbsoluteUrl;
  active?: boolean;
};

// `ComponentProps<typeof Link>` cannot see through an overloaded generic
// signature and comes out `{}` — derive prop types from `LinkProps` and
// `ExternalLinkProps` instead.
type LinkComponent = {
  (props: ExternalLinkProps): ReactElement;
  <T extends keyof Views>(props: LinkProps<T>): ReactElement;
};

/**
 * A path renders an anchor the client router handles; an absolute URL, one on
 * another of the app's hosts, a plain anchor the browser loads in full — the
 * router would otherwise push the path into the current host.
 */
export const Link = memo((props: any) => {
  if (isAbsoluteUrl(props.href)) {
    const { active = false, ...rest } = props as ExternalLinkProps;
    return <a data-active={active} {...rest} />;
  }
  const Route = RouteLink as unknown as (props: any) => ReactElement;
  return <Route {...props} />;
}) as unknown as LinkComponent;

/**
 * Clicks the router must not take over, so the browser does what it would for a
 * plain anchor: a new tab or window for `target="_blank"` and for cmd/ctrl/
 * shift/alt-clicks, the context action for a middle click, a file for
 * `download`, and nothing at all when a handler has already cancelled the click.
 */
function leaveClickToBrowser(event: ReactMouseEvent<HTMLAnchorElement>) {
  if (event.defaultPrevented) {
    return true;
  }
  if (event.button !== 0) {
    return true;
  }
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return true;
  }
  const anchor = event.currentTarget;
  const target = anchor.getAttribute("target");
  if (target && target !== "_self") {
    return true;
  }
  return anchor.hasAttribute("download");
}

const RouteLink = memo(<T extends keyof Views>(props: LinkProps<T>) => {
  const _params = useParams();
  const { isTransitioning, targetPath } = useRouteTransition();
  const {
    href,
    onClick,
    onMouseEnter,
    onMouseLeave,
    onTouchStart,
    onFocus,
    onBlur,
    ref,
    hash = "",
    active = false,
    prefetch,
    params = {},
    search = {},
    ...rest
  } = { params: _params, search: {}, ...props };
  const { defaultLocale } = useContext(I18nContext);
  const { push } = useNavigate();
  const location = useLocation();
  const prefetchRoute = usePrefetch();
  const searchParams = new URLSearchParams(normalizeSearch(search));

  const path = applyParams(href, params);
  // `applyParams` drops the trailing slash, so the root route comes back empty
  // where every pathname the router reports says `/`.
  const resolvedPath = path || "/";
  let urlLocaleSegment = location.locale;
  if (urlLocaleSegment === defaultLocale) {
    urlLocaleSegment = "";
  }

  const localeSegment = urlLocaleSegment ? `/${urlLocaleSegment}` : "";

  const targetHref = routeHref(
    `${localeSegment}${path}`,
    searchParams.toString(),
    hash,
  );

  const currentHref = [location.pathname, location.search, location.hash]
    .filter((item) => !!item)
    .join("");

  // `path` holds re-encoded params and `location` the URL as the browser sent
  // it, so the two are compared by one spelling (#1322).
  const isCurrentHref = canonicalPath(currentHref) === canonicalPath(targetHref);
  const isPendingTarget =
    isTransitioning && canonicalPath(resolvedPath) === canonicalPath(targetPath ?? "");

  // Held in a ref because the prefetch callback is rebuilt on every router
  // render — an effect that depended on it would re-fire on renders that have
  // nothing to do with this link.
  const prefetchRouteRef = useRef(prefetchRoute);
  useEffect(() => {
    prefetchRouteRef.current = prefetchRoute;
  });

  // Clicking through to the path we are already on is a shallow navigation —
  // it moves the URL without fetching, so there is nothing to warm.
  const isShallowTarget = canonicalPath(resolvedPath) === canonicalPath(location.pathname);

  // Lets the router find out which route this is, if it cannot tell by itself.
  const { expectRoute } = useContext(ClientRouterContext);
  useEffect(() => {
    expectRoute?.(resolvedPath);
  }, [expectRoute, resolvedPath]);

  const strategies = !prefetch
    ? []
    : Array.isArray(prefetch)
      ? prefetch
      : [prefetch];
  const uses = (strategy: PrefetchStrategy) => strategies.includes(strategy);
  // Effects below key off the strategies, which arrive as an array literal with
  // a fresh identity on every render. The names are what actually matters.
  const strategyKey = strategies.join(",");

  // Repeats are the cache's problem, not this component's: it collapses a
  // hover storm into one request and lets a hover past the TTL refresh a
  // payload that has gone stale.
  const runPrefetch = () => {
    if (strategies.length === 0 || isShallowTarget) {
      return;
    }
    prefetchRouteRef.current(href, { params, search } as never);
  };

  useEffect(() => {
    if (uses("render")) {
      runPrefetch();
    }
  }, [strategyKey, targetHref]);

  const anchorRef = useRef<HTMLAnchorElement | null>(null);
  // A caller's own `ref` still has to reach them — under React 19 it arrives as
  // a plain prop, and the spread below would otherwise hand the element to one
  // of us and null to the other.
  //
  // Memoised because `Link` re-renders on every navigation in the app: a fresh
  // callback identity would have React detach and reattach the element each
  // time, handing a caller's ref callback a null it never asked for.
  const setAnchorRef = useCallback(
    (node: HTMLAnchorElement | null) => {
      anchorRef.current = node;
      if (typeof ref === "function") {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [ref],
  );

  useEffect(() => {
    if (!uses("viewport")) {
      return;
    }
    const element = anchorRef.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      return;
    }
    // One shot: a link scrolled past and back is already warm, and if its entry
    // has expired the next hover or click pays for a fresh one.
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          runPrefetch();
        }
      },
      { rootMargin: VIEWPORT_MARGIN },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [strategyKey, targetHref]);

  const intentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelIntent = () => {
    if (intentTimerRef.current !== null) {
      clearTimeout(intentTimerRef.current);
      intentTimerRef.current = null;
    }
  };
  useEffect(() => cancelIntent, []);

  /** A pointer arriving — the one signal `intent` waits on before believing. */
  const pointerArrived = () => {
    if (uses("hover")) {
      runPrefetch();
    } else if (uses("intent")) {
      cancelIntent();
      intentTimerRef.current = setTimeout(runPrefetch, INTENT_DELAY);
    }
  };

  /** Focus and touch are deliberate, so neither strategy makes them wait. */
  const linkTargeted = () => {
    if (uses("hover") || uses("intent")) {
      runPrefetch();
    }
  };

  /** Runs the caller's own handler first, then the prefetch trigger. */
  const prefetchOn =
    <E extends SyntheticEvent>(
      handler: ((event: E) => void) | undefined,
      trigger: () => void,
    ) =>
    (event: E) => {
      handler?.(event);
      trigger();
    };

  return (
    <a
      ref={setAnchorRef}
      data-active={active || isCurrentHref}
      // The resolved path, not the template: one template can back a whole list
      // of rows, and only the row that was clicked is heading anywhere.
      data-pending={isPendingTarget}
      href={targetHref}
      onClick={(e) => {
        // The caller's handler always runs, and runs first: it may want to
        // log, close a menu, or cancel the navigation with `preventDefault()`.
        onClick?.(e);
        if (leaveClickToBrowser(e)) {
          return;
        }
        if (isCurrentHref) {
          e.preventDefault();
          return;
        }
        // Already heading there: `history.push` moved the URL to this link's
        // target and its payload is still loading. Pushing again would only
        // add a duplicate history entry and restart the request (#1048).
        if (isPendingTarget) {
          const { pathname, search, hash: urlHash } = window.location;
          if (canonicalPath(`${pathname}${search}${urlHash}`) === canonicalPath(targetHref)) {
            e.preventDefault();
            return;
          }
        }

        if (hash === "") {
          e.preventDefault();
        }
        push(href, {
          hash,
          search,
          params,
          // Against the committed route, never `window.location`: while a
          // navigation is pending the URL already names its target, and a
          // shallow push there would mount the target's views on the previous
          // page's data (#1048).
          shallow: canonicalPath(path) === canonicalPath(location.pathname),
        } as unknown as never);
      }}
      onMouseEnter={prefetchOn(onMouseEnter, pointerArrived)}
      onMouseLeave={prefetchOn(onMouseLeave, cancelIntent)}
      onTouchStart={prefetchOn(onTouchStart, linkTargeted)}
      onFocus={prefetchOn(onFocus, linkTargeted)}
      onBlur={prefetchOn(onBlur, cancelIntent)}
      {...rest}
    />
  );
});
