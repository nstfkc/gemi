import {
  ROUTE_PARTS_HEADER,
  ROUTES_VERSION_HEADER,
  type MatchedRoute,
  type RoutePart,
} from "../utils/routePart";
import { decodePathParams } from "../utils/pathParams";
import { compareRouteSpecificity } from "../utils/routeSpecificity";
import { urlPattern } from "./urlPattern";

export interface RouteMatch extends MatchedRoute {
  /**
   * Whether this is the server's answer too. `false` is a guess: a route the
   * browser does not have could be the one that answers (`looseRoutes`), so
   * chunks may be started on it but nothing may be rendered.
   */
  certain: boolean;
}

/**
 * The routes this page knows: its own part of the app's (`RouteParts` on the
 * server), and those of every part a navigation or a link on the page has
 * brought since. A path it does not match is not a 404, only one to ask the
 * server about.
 */
export class RouteTable {
  private readonly parts = new Set<string>();
  private readonly routes = new Map<string, string[]>();
  /** Patterns some part could vouch for. The other routes are guesses. */
  private readonly certain = new Set<string>();
  private readonly staticRoutes = new Set<string>();
  private readonly css = new Map<string, string[]>();
  private readonly preload = new Map<string, string[]>();
  /** What the server said a path is, where the table alone cannot tell. */
  private readonly answers = new Map<string, string>();

  constructor(
    part: Partial<RoutePart>,
    /** The version of the routes that came from a `this.dynamic(...)`. */
    private version: string | null = null,
  ) {
    this.learn(part);
  }

  /**
   * The routes to come are of `version`. The ones here of another version are
   * forgotten, with everything known about them: they were published over.
   */
  renew(version: string | undefined) {
    if (!version || version === this.version) return;
    if (this.version !== null) {
      this.parts.clear();
      this.routes.clear();
      this.certain.clear();
      this.staticRoutes.clear();
      this.answers.clear();
    }
    this.version = version;
  }

  /** Whether routes of `version` go with the ones here. */
  takes(version: string | undefined) {
    return !version || this.version === null || version === this.version;
  }

  learn(part: Partial<RoutePart>) {
    if (part.id) this.parts.add(part.id);
    const loose = new Set(part.looseRoutes);
    for (const [routePath, views] of Object.entries(part.routeManifest ?? {})) {
      this.routes.set(routePath, views);
      if (!loose.has(routePath)) this.certain.add(routePath);
    }
    for (const routePath of part.staticRoutes ?? []) this.staticRoutes.add(routePath);
    for (const [view, files] of Object.entries(part.cssManifest ?? {})) this.css.set(view, files);
    for (const [view, files] of Object.entries(part.modulePreloadManifest ?? {})) {
      this.preload.set(view, files);
    }
  }

  /** Keeps the server's answer for a path the table can only guess at. */
  confirm(pathname: string, routePath: string) {
    if (this.has(routePath) && !this.match(pathname)?.certain) {
      this.answers.set(pathname, routePath);
    }
  }

  /** The route of a pathname without its locale segment, or `null`. */
  match(pathname: string): RouteMatch | null {
    const path = pathname === "" ? "/" : pathname;
    const answer = this.answers.get(path);
    const routePath =
      answer ??
      [...this.routes.keys()]
        .filter((route) => urlPattern(route).test({ pathname: path }))
        .sort(compareRouteSpecificity)[0];
    if (routePath === undefined) return null;
    return {
      routePath,
      views: this.viewsOf(routePath),
      // Decoded once after matching, as the server's `matchViewRoute` does, so
      // a refresh and an in-app navigation hand a view the same ID (#1322).
      // A malformed escape gets no params: the server matches no route for
      // it, and the `.json` envelope's `is404` brings up the `404` view.
      params:
        decodePathParams(urlPattern(routePath).exec({ pathname: path })?.pathname.groups ?? {}) ??
        {},
      certain: answer !== undefined || this.certain.has(routePath),
    };
  }

  has(routePath: string) {
    return this.routes.has(routePath);
  }

  /** The view chain of a route pattern, outermost layout first. */
  viewsOf(routePath: string): string[] {
    return this.routes.get(routePath) ?? [];
  }

  isStatic(routePath: string) {
    return this.staticRoutes.has(routePath);
  }

  cssOf(routePath: string): string[] {
    return this.viewsOf(routePath).flatMap((view) => this.css.get(view) ?? []);
  }

  modulesOf(routePath: string): string[] {
    return this.viewsOf(routePath).flatMap((view) => this.preload.get(view) ?? []);
  }

  /** What tells the server which routes this page has. */
  get headers(): Record<string, string> {
    return {
      [ROUTE_PARTS_HEADER]: [...this.parts].join(","),
      ...(this.version ? { [ROUTES_VERSION_HEADER]: this.version } : {}),
    };
  }
}
