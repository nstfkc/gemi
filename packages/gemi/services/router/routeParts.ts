import type { ViewRoutes } from "../../http/ViewRouter";
import type { RoutePart } from "../../utils/routePart";
import { compareRouteSpecificity } from "../../utils/routeSpecificity";
import { joinRoutePath, removeGroupPrefix, type FlatViewRoutes } from "./createFlatViewRoutes";

/**
 * What the client build knows about each view: the servers hand it to the
 * dispatcher, which sends a browser only the views of the parts it gets.
 */
export interface ClientBuild {
  /** The URL each view's chunk is imported from, by view name. */
  chunks: Record<string, string>;
  /** Manifest paths of each view's stylesheets. */
  css: Record<string, string[]>;
  /** Every chunk a view's import pulls in, for `modulepreload`. */
  preload: Record<string, string[]>;
}

/** The build of a caller that named none. */
export const NO_CLIENT_BUILD: ClientBuild = { chunks: {}, css: {}, preload: {} };

/** The entries of a middleware list that can turn a visitor away, each spelled one way only. */
export type GuardsOf = (middleware: FlatViewRoutes[string]["middleware"]) => unknown[];

interface PlacedRoute {
  /** The routers and layouts around the route, outermost first, by number. */
  routers: number[];
  /**
   * How many of those routers a page has to be under for the route to be in
   * its part. All of them, or one fewer for a router's index page (`"/"` of
   * the router at `/account`), which the routers around it know too.
   */
  indexFrom: number;
}

/** Where every route sits in the tree of routers. Keys as in `FlatViewRoutes`. */
function placeRoutes(
  routes: ViewRoutes,
  next: { router: number },
  routers: number[],
): Record<string, PlacedRoute> {
  const placed: Record<string, PlacedRoute> = {};
  for (const [routePath, handler] of Object.entries(routes)) {
    const isIndex = removeGroupPrefix(`/${routePath}`).replace(/\/+/g, "") === "";
    const isLayout = "run" in handler && "children" in handler;
    if ("run" in handler && !isLayout) {
      placed[removeGroupPrefix(routePath)] = {
        routers,
        indexFrom: isIndex ? routers.length - 1 : routers.length,
      };
      continue;
    }
    const router: any = isLayout ? handler : new (handler as any)();
    const children: ViewRoutes = isLayout ? new (handler as any).children().routes : router.routes;
    const inside = placeRoutes(children, next, [...routers, next.router++]);
    for (const [path, place] of Object.entries(inside)) {
      placed[removeGroupPrefix(joinRoutePath(routePath, path))] = {
        routers: place.routers,
        // Still an index one router further out only when this one is mounted
        // at that router's own path (a group, `"(app)/"`).
        indexFrom:
          place.indexFrom === routers.length && isIndex ? routers.length - 1 : place.indexFrom,
      };
    }
  }
  return placed;
}

/** `a` and `b` agree on their first `length` routers. */
function sharedRouters(a: number[], b: number[]) {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length++;
  return length;
}

const isStaticSegment = (segment: string) => !/[:*+?()]/.test(segment);

/** Whether some path could match both patterns. Unsure counts as yes. */
export function patternsOverlap(a: string, b: string): boolean {
  const x = a.split("/").filter(Boolean);
  const y = b.split("/").filter(Boolean);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    // An optional or repeated segment can stand for none or several.
    if (/[*+?(]/.test(x[i] ?? "") || /[*+?(]/.test(y[i] ?? "")) return true;
    if (x[i] === undefined || y[i] === undefined) return false;
    if (isStaticSegment(x[i]) && isStaticSegment(y[i]) && x[i] !== y[i]) return false;
  }
  return true;
}

/** The app's own router: the first of the two gemi mounts side by side. */
const ROOT_ROUTER = [0, 1];

/**
 * The route table, cut into the parts a browser gets.
 *
 * A page used to carry every route of the app, with the chunks, stylesheets
 * and preload lists of every view, on every document: most of it for pages
 * its visitor never opens, and with the paths of pages they may not open. Now
 * it carries its own part: the routes of its router, of the routers around it,
 * and the index page of each router directly inside those. A layout's children
 * are a router too. Of those it leaves out every route behind a guard or a
 * feature flag the page itself is not behind: its visitor may not get past it,
 * and the path alone says the page is there. The rest arrives with the
 * navigation that needs it, or ahead of it for the links on the page
 * (`ViewRouteDispatcher.handleRouteParts`).
 */
export class RouteParts {
  private readonly places: Record<string, PlacedRoute>;
  private readonly shapes = new Map<string, PartShape>();
  private readonly parts = new WeakMap<ClientBuild, Map<string, RoutePart>>();
  private readonly conditions = new Map<string, unknown[]>();
  /** Every condition seen, numbered, so that a set of them can be a key. */
  private readonly numbers = new Map<unknown, number>();

  constructor(
    routes: ViewRoutes,
    private readonly flat: FlatViewRoutes,
    /** Every route's views, `createRouteManifest(routes)`. */
    private readonly manifest: Record<string, string[]>,
    private readonly staticRoutes: string[],
    /** Asked on requests only: the app's aliases are not known before. */
    private readonly guardsOf: GuardsOf,
  ) {
    this.places = placeRoutes(routes, { router: 1 }, [0]);
  }

  /** What a visitor has to get past to open `routePath`: guards and feature flags. */
  gate(routePath: string) {
    const { middleware = [], features = [] } = this.flat[routePath] ?? {};
    return { guards: this.guardsOf(middleware), features };
  }

  private conditionsOf(routePath: string): unknown[] {
    let conditions = this.conditions.get(routePath);
    if (!conditions) {
      const { guards, features } = this.gate(routePath);
      conditions = [...guards, ...features.map((key) => `feature ${key}`)];
      this.conditions.set(routePath, conditions);
      for (const condition of conditions) {
        if (!this.numbers.has(condition)) this.numbers.set(condition, this.numbers.size);
      }
    }
    return conditions;
  }

  /**
   * The part for a page. `null` is a page no route matched: it gets the root
   * router's.
   */
  part(routePath: string | null, build: ClientBuild): RoutePart {
    const routers = (routePath !== null && this.places[routePath]?.routers) || ROOT_ROUTER;
    const passed = new Set(routePath === null ? [] : this.conditionsOf(routePath));
    const numbers = [...passed].map((condition) => this.numbers.get(condition)!);
    const key = `${routers.join(".")}|${numbers.sort((a, b) => a - b).join(".")}`;
    let ofBuild = this.parts.get(build);
    if (!ofBuild) this.parts.set(build, (ofBuild = new Map()));
    let part = ofBuild.get(key);
    if (!part) {
      let shape = this.shapes.get(key);
      if (!shape) this.shapes.set(key, (shape = this.shape(routers, passed)));
      ofBuild.set(key, (part = fillPart(shape, build)));
    }
    return part;
  }

  /** A part's routes, the same for every build of the client. */
  private shape(routers: number[], passed: Set<unknown>): PartShape {
    const routeManifest: Record<string, string[]> = {};
    const outside: string[] = [];
    for (const [path, views] of Object.entries(this.manifest)) {
      const place = this.places[path];
      const shared = place ? sharedRouters(place.routers, routers) : 0;
      const inside =
        place !== undefined &&
        place.indexFrom <= shared &&
        this.conditionsOf(path).every((condition) => passed.has(condition));
      // A file route has nothing to render: like any route the part leaves
      // out, a navigation to it asks the server, which says to load it. So
      // does one into a mount whose config this table has not.
      const view = views.at(-1);
      if (inside && view !== "FILE" && view !== "DYNAMIC") routeManifest[path] = views;
      else outside.push(path);
    }

    // The browser takes the most specific route it has. That is the server's
    // answer unless a route it has not is more specific still, or one it has
    // is the server's first choice all the same: the app's own `/:slug` before
    // the `/about` of a config.
    const rank = new Map(Object.keys(this.flat).map((path, index) => [path, index]));
    const first = (a: string, b: string) => (rank.get(a) ?? 0) < (rank.get(b) ?? 0);
    const looseRoutes = Object.keys(routeManifest).filter(
      (path) =>
        outside.some(
          (other) =>
            compareRouteSpecificity(other, path) !== 0 &&
            first(other, path) &&
            patternsOverlap(other, path),
        ) ||
        Object.keys(routeManifest).some(
          (other) =>
            compareRouteSpecificity(path, other) < 0 &&
            first(other, path) &&
            patternsOverlap(other, path),
        ),
    );
    const staticRoutes = this.staticRoutes.filter((path) => path in routeManifest);
    return {
      routeManifest,
      ...(looseRoutes.length > 0 ? { looseRoutes } : {}),
      ...(staticRoutes.length > 0 ? { staticRoutes } : {}),
    };
  }
}

type PartShape = Pick<RoutePart, "routeManifest" | "looseRoutes" | "staticRoutes">;

/** `shape` with what `build` has for its views. */
function fillPart(shape: PartShape, build: ClientBuild): RoutePart {
  // The `404` view renders for any path, so every part has it.
  const views = new Set(["404", ...Object.values(shape.routeManifest).flat()]);
  const pick = <T>(of: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(of).filter(([view]) => views.has(view)));
  const part = {
    ...shape,
    chunks: pick(build.chunks),
    cssManifest: pick(build.css),
    modulePreloadManifest: pick(build.preload),
  };
  // Named by what is in it: a tab from another release never claims to have a
  // part it holds an older version of.
  return { id: Bun.hash(JSON.stringify(part)).toString(36), ...part };
}
