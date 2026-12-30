/**
 * The ids of the route parts a page already has, sent on `.json` navigations
 * and prefetches so the answer can bring the part of the page it is for when
 * the browser does not have it yet. Its presence, even empty, is what asks for
 * `route` and `part` in the envelope: a client that does not send it gets the
 * payload without them.
 */
export const ROUTE_PARTS_HEADER = "x-gemi-parts";

/**
 * The version of the routes a page has, for an app with `this.dynamic(...)`:
 * sent on the same requests, once a document or an answer has named one. The
 * routes of another version are not the page's any more, whatever they are
 * called.
 */
export const ROUTES_VERSION_HEADER = "x-gemi-routes";

/**
 * Where the browser asks which routes the links on a page lead to. Ends in
 * `.json` like every other navigation payload, so it is answered with the
 * build it came from.
 */
export const ROUTE_PARTS_PATH = "/__gemi__/routes.json";

/** How many paths one such request may name. */
export const MAX_ASKED_PATHS = 50;

/** The routes of one router and what the browser needs to open them. */
export interface RoutePart {
  id: string;
  /** View chain per route pattern, outermost layout first. */
  routeManifest: Record<string, string[]>;
  /**
   * Patterns of this part that a more specific route outside it could answer
   * instead: `/:slug` when `/pricing` is in another router. A match on one is
   * a guess until the server has said so.
   */
  looseRoutes?: string[];
  /** Patterns declared `.static()`: a navigation to one loads the document. */
  staticRoutes?: string[];
  /** The URL each view's chunk is imported from. */
  chunks: Record<string, string>;
  cssManifest: Record<string, string[]>;
  modulePreloadManifest: Record<string, string[]>;
}

/** The route the server matched, in a navigation's envelope. */
export interface MatchedRoute {
  routePath: string;
  views: string[];
  params: Record<string, string>;
  /** Set for an app with `this.dynamic(...)`: the version of its routes. */
  version?: string;
}

/** What `ROUTE_PARTS_PATH` answers. */
export interface RoutePartsAnswer {
  parts: RoutePart[];
  /** The route pattern of each path asked about whose part the browser may have. */
  routes: Record<string, string>;
  /** The version of the routes it names, as `MatchedRoute.version`. */
  version?: string;
}
