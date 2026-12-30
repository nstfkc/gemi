import { flattenComponentTree } from "../../client/helpers/flattenComponentTree";
import type { HttpRequest } from "../../http/HttpRequest";
import { DynamicRoute, ViewRouter, type ViewRoutes } from "../../http/ViewRouter";
import { compareRouteSpecificity } from "../../utils/routeSpecificity";
import { createComponentTree } from "./createComponentTree";
import {
  createFlatViewRoutes,
  joinRoutePath,
  removeGroupPrefix,
  type FlatViewRoutes,
} from "./createFlatViewRoutes";
import { createRouteManifest } from "./createRouteManifest";
import { matchViewRoute, type ViewRouteMatch } from "./matchViewRoute";
import { patternsOverlap, RouteParts, type GuardsOf } from "./routeParts";

/**
 * Every view route of one host group, compiled from its routers: what the
 * dispatcher matches a request against. An app has one, made at boot. With
 * `this.dynamic(...)` it has one more per version of each config, in which
 * the config's routes stand where the mount is.
 */
export class ViewRouteTable {
  readonly flat: FlatViewRoutes;
  /** View chain per route pattern. */
  readonly manifest: Record<string, string[]>;
  /** Patterns declared `.static()`. */
  readonly staticRoutes: string[];
  /** The table as browsers get it: a page's own part, not all of it. */
  readonly parts: RouteParts;

  constructor(
    routes: ViewRoutes,
    guardsOf: GuardsOf,
    /** Names the loaded configs in the table; `null` for the app's own. */
    readonly version: string | null = null,
    /** The table the app booted with, for one that has configs in it. */
    base?: ViewRouteTable,
  ) {
    const flat = createFlatViewRoutes(routes);
    this.flat = base ? inBaseOrder(flat, base.flat) : flat;
    this.manifest = createRouteManifest(routes);
    this.staticRoutes = Object.entries(this.flat)
      .filter(([, route]) => route.static)
      .map(([path]) => path);
    this.parts = new RouteParts(
      routes,
      this.flat,
      this.manifest,
      this.staticRoutes,
      guardsOf,
    );
  }
}

/**
 * `flat` in the order requests are matched in. The app's own routes answer
 * before a config's do, however specific the config's are, because a config
 * is only loaded for a path none of them has: its routes go where the
 * placeholder of their mount was.
 */
function inBaseOrder(flat: FlatViewRoutes, base: FlatViewRoutes): FlatViewRoutes {
  const isOwn = (path: string) => path in base && !base[path].dynamic;
  const loaded = Object.keys(flat).filter((path) => !isOwn(path) && !flat[path].dynamic);
  const ordered: FlatViewRoutes = {};
  for (const [path, route] of Object.entries(base)) {
    // Its own route, or a mount whose config is not in this table.
    if (!route.dynamic || flat[path]?.dynamic) {
      ordered[path] = flat[path];
    } else if (!path.endsWith(REST)) {
      if (flat[path]) ordered[path] = flat[path];
    } else {
      const below = path.slice(0, -REST.length);
      for (const key of loaded) {
        if (key === (below || "/") || key.startsWith(`${below}/`)) ordered[key] ??= flat[key];
      }
    }
  }
  return ordered;
}

/** Everything below a mount. It does not match `/` itself, so a mount stands at two paths. */
const REST = "/:_path*";

/** How many versions of a config, and of tables with them, stay compiled. */
const MAX_VERSIONS = 200;

/** Keeps the entries read or written last. */
class Recent<T> {
  private readonly entries = new Map<string, T>();

  get(key: string): T | undefined {
    const value = this.entries.get(key);
    if (value !== undefined) this.set(key, value);
    return value;
  }

  set(key: string, value: T) {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size > MAX_VERSIONS) this.entries.delete(this.entries.keys().next().value!);
  }

  delete(key: string) {
    this.entries.delete(key);
  }
}

interface Mount {
  route: DynamicRoute;
  /** Where it stands, without groups: `""` for the root, `"/shop"`. */
  path: string;
  configs: Recent<Promise<LoadedConfig>>;
}

interface LoadedConfig {
  /** `null` when the config was `null`: no routes for this request. */
  version: string | null;
  routes: ViewRoutes;
}

const NO_CONFIG: LoadedConfig = { version: null, routes: {} };

/** `routes` with every router constructed, and what `replace` gives for each mount. */
function mapRoutes(
  routes: ViewRoutes,
  replace: (mount: DynamicRoute) => ViewRoutes[string],
): ViewRoutes {
  // What compiles the table calls `new` on a router every time.
  const constructed = (router: Pick<ViewRouter, "middlewares" | "featureGates" | "routes">) =>
    function () {
      return {
        middlewares: router.middlewares,
        featureGates: router.featureGates,
        routes: mapped.get(router)!,
      };
    } as unknown as new () => ViewRouter;
  const mapped = new Map<object, ViewRoutes>();

  return Object.fromEntries(
    Object.entries(routes).map(([path, handler]) => {
      if (handler instanceof DynamicRoute) return [path, replace(handler)];
      if ("run" in handler && !("children" in handler)) return [path, handler];
      const router = "run" in handler ? new handler.children() : new handler();
      mapped.set(router, mapRoutes(router.routes, replace));
      if (!("run" in handler)) return [path, constructed(router)];
      return [path, Object.create(handler, { children: { value: constructed(router) } })];
    }),
  );
}

/** `routes` less the ones whose path in the app, `pathOf`, is in `taken`. */
function withoutPaths(
  routes: ViewRoutes,
  taken: (path: string) => boolean,
  pathOf: (path: string) => string,
): ViewRoutes {
  const kept: ViewRoutes = {};
  for (const [path, handler] of Object.entries(routes)) {
    if ("run" in handler && !("children" in handler)) {
      if (!taken(pathOf(removeGroupPrefix(path)))) kept[path] = handler;
      continue;
    }
    const router = "run" in handler ? new handler.children() : new handler();
    const inside = withoutPaths(router.routes, taken, (below) =>
      pathOf(removeGroupPrefix(joinRoutePath(path, below))),
    );
    const less = function () {
      return { ...router, routes: inside };
    } as unknown as new () => ViewRouter;
    kept[path] =
      "run" in handler ? Object.create(handler, { children: { value: less } }) : less;
  }
  return kept;
}

/** The request a config is chosen by, for as long as it is being chosen. */
function lendRequest(req: HttpRequest<any, any>, mountPath: string) {
  let returned = false;
  const lent = new Proxy(req, {
    get(target, key) {
      if (returned) {
        throw new Error(
          `The request that this.dynamic(...) at "${mountPath}" gave loadConfig was read after loadConfig returned. Its routes are kept for every request of the same version, so a handler must read the request it is called with.`,
        );
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { lent, end: () => void (returned = true) };
}

/** The table to serve a request with. */
export interface ResolvedTable {
  table: ViewRouteTable;
  /**
   * Set when a config could not be loaded. Its mount still stands in `table`,
   * and a request that matches it fails with this once its middleware ran.
   */
  failure?: { error: unknown };
}

/** The view routes of a host group, with the ones its `this.dynamic(...)` load. */
export class ViewRouteTables {
  /** The app's own routes. */
  readonly base: ViewRouteTable;
  /** The views the mounts name, loaded up front like those of any route. */
  readonly dynamicViews: string[];

  private readonly routes: ViewRoutes;
  private readonly mounts: Mount[] = [];
  private readonly tables = new Recent<ViewRouteTable>();

  constructor(
    routes: ViewRoutes,
    private readonly guardsOf: GuardsOf,
    /** Throws for a path a view cannot have. Asked about a config's too. */
    private readonly assertPaths: (paths: string[]) => void = () => {},
  ) {
    const dynamics: DynamicRoute[] = [];
    this.routes = mapRoutes(routes, (route) => {
      dynamics.push(route);
      return route;
    });
    this.dynamicViews = [...new Set(dynamics.flatMap((route) => route.views))];
    this.base = new ViewRouteTable(
      dynamics.length > 0 ? this.withConfigs(new Map()) : routes,
      guardsOf,
    );
    assertPaths(Object.keys(this.base.flat));

    const own = Object.keys(this.base.flat).filter((path) => !this.base.flat[path].dynamic);
    for (const route of dynamics) {
      const rest = Object.keys(this.base.flat).find(
        (path) => path.endsWith(REST) && this.base.flat[path].dynamic === route,
      );
      const other = rest
        ? own.find((path) => compareRouteSpecificity(path, rest) === 0 && patternsOverlap(path, rest))
        : "another this.dynamic(...)";
      if (!rest || other) {
        throw new Error(
          `A this.dynamic(...) answers every path below its own that no other route has, and ${other} is mounted there too. Remove one of them, or mount them at different paths.`,
        );
      }
      this.mounts.push({ route, path: rest.slice(0, -REST.length), configs: new Recent() });
    }
  }

  /**
   * The table for a request that names a route by one of `pathnames` (with
   * and without its suffix, its locale). A mount's config is only asked for
   * when one of them gets as far as the mount.
   */
  async resolve(
    pathnames: string[],
    requestFor: (match: ViewRouteMatch) => HttpRequest<any, any>,
    /** Shared by the calls of one visitor's request: a config is chosen once in it. */
    chosen: Map<string, Promise<LoadedConfig>> = new Map(),
  ): Promise<ResolvedTable> {
    let table = this.base;
    if (this.mounts.length === 0) return { table };

    const configs = new Map<DynamicRoute, LoadedConfig>();
    for (;;) {
      const match = pathnames
        .map((pathname) => matchViewRoute(table.flat, pathname))
        .find((found) => found?.route.dynamic);
      if (!match) return { table };

      const mount = this.mounts.find(({ route }) => route === match.route.dynamic)!;
      const { _path, ...params } = match.params;
      const key = JSON.stringify([this.mounts.indexOf(mount), params]);
      try {
        let choosing = chosen.get(key);
        if (!choosing) {
          choosing = this.load(mount, requestFor({ ...match, params }));
          chosen.set(key, choosing);
        }
        configs.set(mount.route, await choosing);
        table = this.compiled(configs);
      } catch (error) {
        return { table, failure: { error } };
      }
    }
  }

  private async load(mount: Mount, req: HttpRequest<any, any>): Promise<LoadedConfig> {
    const at = mount.path || "/";
    const { lent, end } = lendRequest(req, at);
    let config: Awaited<ReturnType<DynamicRoute["load"]>>;
    try {
      config = await mount.route.load(lent, new ViewRouter());
    } finally {
      end();
    }
    if (!config) return NO_CONFIG;

    const { version, routes } = config;
    if (typeof version !== "string" || version === "") {
      throw new Error(
        `loadConfig of this.dynamic(...) at "${at}" answered no version. It is what the routes are kept by: a string that changes whenever they do, and that no other config of this mount has.`,
      );
    }
    let loading = mount.configs.get(version);
    if (!loading) {
      loading = (async () => ({ version, routes: this.checked(mount, await routes()) }))();
      mount.configs.set(version, loading);
      // The next request tries again.
      loading.catch(() => mount.configs.delete(version));
    }
    return await loading;
  }

  /** A config's routes, once they are known to be ones this app can serve. */
  private checked(mount: Mount, routes: ViewRoutes): ViewRoutes {
    const at = mount.path || "/";
    const checked = mapRoutes(routes, () => {
      throw new Error(
        `The config of this.dynamic(...) at "${at}" has a this.dynamic(...) of its own. A config declares its routes itself.`,
      );
    });
    const layouts = Object.values(createFlatViewRoutes(checked)).map(
      (route) => route.static?.layout,
    );
    const views = [...flattenComponentTree(createComponentTree(checked)), ...layouts];
    const missing = [...new Set(views)].filter((view) => view && !mount.route.views.includes(view));
    if (missing.length > 0) {
      throw new Error(
        `The config of this.dynamic(...) at "${at}" renders ${missing.map((view) => `"${view}"`).join(", ")}, not in the \`views\` it was declared with. The app loads its views when it starts, so a mount names every view its configs may use.`,
      );
    }
    const own = this.base.flat;
    return withoutPaths(
      checked,
      (path) => path in own && !own[path].dynamic,
      (path) => removeGroupPrefix(joinRoutePath(at, path)),
    );
  }

  private compiled(configs: Map<DynamicRoute, LoadedConfig>): ViewRouteTable {
    const key = JSON.stringify(this.mounts.map(({ route }) => configs.get(route)?.version));
    let table = this.tables.get(key);
    if (!table) {
      const version = Bun.hash(key).toString(36);
      table = new ViewRouteTable(this.withConfigs(configs), this.guardsOf, version, this.base);
      this.assertPaths(Object.keys(table.flat));
      this.tables.set(key, table);
    }
    return table;
  }

  /** The app's routes with each config where its mount is, and a placeholder for the others. */
  private withConfigs(configs: Map<DynamicRoute, LoadedConfig>): ViewRoutes {
    return mapRoutes(this.routes, (mount) => {
      const config = configs.get(mount);
      const router = config
        ? { middlewares: mount.middlewares, featureGates: mount.featureGates, routes: config.routes }
        : { middlewares: [], featureGates: [], routes: { "/": mount, [REST]: mount } };
      return function () {
        return router;
      } as unknown as new () => ViewRouter;
    });
  }
}
