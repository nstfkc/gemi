import {
  type ComponentType,
  type Context,
  type ReactElement,
  type ReactNode,
  Fragment,
  createContext,
  createElement,
  lazy,
  use,
  useContext,
} from "react";
import type { DictionarySink } from "../i18n/dictionarySink";
import type { LocaleStrings } from "../i18n/dictionaryShape";
import { DictionarySinkContext } from "./DictionarySinkContext";
import { type IslandI18n, IslandI18nContext } from "./IslandI18nContext";
import {
  type PrefetchedData,
  QueryManagerContext,
  type QueryManagerContextValue,
} from "./QueryManagerContext";
import { QueryResource } from "./QueryResource";
import {
  type ServerQueriesLike,
  type ServerQueryEntryLike,
  ServerQueryContext,
} from "./ServerQueryContext";

/**
 * When an island's code is fetched and hydrated, per marker.
 *
 * - `"eager"` (default): as soon as the page has parsed. The island's chunks
 *   and React are `modulepreload`ed from the head, so they are usually in
 *   cache by then.
 * - `"idle"`: on `requestIdleCallback` (a timeout where unsupported).
 * - `"visible"`: when the island's content first scrolls into view. Suits a
 *   heavy island far down the page, like a canvas or a map.
 */
export type IslandLoad = "eager" | "idle" | "visible";

export interface IslandOptions {
  /** When the island hydrates on a static page. Defaults to `"eager"`. */
  load?: IslandLoad;
  /** Which export of the module is the component. Defaults to `"default"`. */
  export?: string;
  /**
   * Also `modulepreload` the chunks the island's code loads with `import()`,
   * on static pages that render it, so a lazy piece it needs right after
   * hydrating (an animation runtime, say) arrives with it instead of one
   * round trip later. Applies to `"eager"` islands only; hydrated views are
   * unaffected. Defaults to `false`.
   */
  preloadDynamic?: boolean;
}

/**
 * `() => import("./Counter")`, the argument `island()` takes. gemi's Vite
 * plugin adds the module's build key and the module itself, so the server can
 * render it synchronously in a hydrated view and point a static page at its
 * built chunk.
 */
export type IslandLoader<M = any> = (() => Promise<M>) & {
  /** @internal The module's path from the project root, the client manifest's key. */
  gemiIsland?: string;
  /** @internal The module, statically imported by the plugin. */
  gemiModule?: M;
};

/** @internal One island module a static page uses: an entry of the page's island table. */
export interface IslandEntry {
  /** The module's build key, or `undefined` when the plugin did not run. */
  module: string | undefined;
  export: string;
  load: IslandLoad;
  /** Preload the entry's dynamic imports too: set when any island() call sharing this entry asks. */
  preloadDynamic?: boolean;
}

interface IslandInstance {
  html: Promise<string>;
  index: number;
  uid: string;
  props: string | undefined;
}

/**
 * @internal Provided by the view router around a static view's render; `null`
 * everywhere else, which is how `island()` knows to render a plain component.
 */
export interface StaticRenderCollector {
  /** The page's island table: what the loader imports, by marker index. */
  islands: IslandEntry[];
  /**
   * Renders one island as its own React root, settled, to HTML. Supplied by
   * the server, so this module never imports `react-dom/server`.
   */
  render: (element: ReactElement, identifierPrefix: string) => Promise<string>;
  /** Per-instance render state, keyed by the island's props object. */
  instances: WeakMap<object, IslandInstance>;
  /** Instances rendered so far, for each one's `identifierPrefix`. */
  count: number;
  /**
   * What an island's own root gets of the page's i18n (#1095). Each read of
   * it sets `i18nUsed`.
   */
  i18n: IslandI18n;
  /**
   * The app has a locale configured: the page then always carries its i18n
   * for its islands, read or not, since an island may first read it in the
   * browser (a subtree that mounts after a click).
   */
  localeAware: boolean;
  /** The dictionary sink `useDictionary` reports into inside an island's root. */
  sink: DictionarySink;
  /** An island read the page's locale or zone (`useDictionary`, `useFormatter`). */
  i18nUsed: boolean;
  /** The dictionaries islands read, as `[id, locale, strings]`, once each. */
  dictionaries: IslandDictionary[];
  /**
   * What an island's `useQuery` reads through on the server (#1155): the
   * request's prefetched queries, and nothing else. `null` without a store.
   */
  queries: ServerQueriesLike | null;
  /** The prefetched queries islands read, by path and variant, once each. */
  queriesRead: Map<string, IslandQueryEntry>;
  /**
   * A query cache for one island's root, seeded as the browser's will be:
   * with the prefetched data of each path the island reads. `null` without a
   * store.
   */
  createQueryManager: () => QueryManagerContextValue | null;
}

/** @internal A query the request started, as an island reads it. */
export interface IslandQueryEntry extends ServerQueryEntryLike {
  /** Concrete path, params applied. */
  path: string;
  /** Sorted search params, the key `useQuery` derives. */
  variantKey: string;
  source: "prefetch" | "render";
}

/**
 * @internal The request's query store, as much of it as islands need: the
 * entry a query already has, never a new one.
 */
export interface IslandQuerySource {
  find(
    path: string,
    options?: {
      params?: Record<string, any>;
      search?: Record<string, string | number | boolean | null>;
    },
  ): IslandQueryEntry | undefined;
  /** Every entry of one concrete path, whatever its search. */
  entriesFor(path: string): IslandQueryEntry[];
}

/** @internal One dictionary an island read: what the island runtime seeds. */
export type IslandDictionary = [id: string, locale: string, strings: LocaleStrings];

/**
 * @internal The page's i18n as the island runtime reads it, from the
 * document's `<script type="application/json" id="gemi-island-i18n">`.
 */
export interface IslandI18nPayload extends IslandI18n {
  /** Seeded into the dictionary registry before the island hydrates. */
  dictionaries?: IslandDictionary[];
}

/** @internal */
export function createStaticRenderCollector(
  render: StaticRenderCollector["render"],
  i18n: IslandI18n = {},
  store?: IslandQuerySource,
): StaticRenderCollector {
  const seen = new Set<string>();
  const queriesRead = new Map<string, IslandQueryEntry>();
  // An island joins a query the request prefetched (in flight or done) and
  // records it for the document. Anything else, a query only the page's own
  // render started included, is not served: the island renders it as it
  // would with no store, and fetches it in the browser. A failed prefetch is
  // not served either, so the island handles the error where it can retry.
  const queries: ServerQueriesLike | null = store
    ? {
        ensure(path, options) {
          const entry = store.find(path, options);
          if (!entry || entry.source !== "prefetch" || entry.status === "rejected") return null;
          record(entry);
          return entry;
        },
      }
    : null;
  const record = (entry: IslandQueryEntry) =>
    queriesRead.set(`${entry.path}?${entry.variantKey}`, entry);
  // In the browser the islands' cache starts from the document's block, so
  // the island's server cache starts from the prefetched data too, and a
  // query that reads the cache without suspending (`suspense: false`,
  // `lazy`) renders what it will hydrate with. Only the variants a render
  // looks at are recorded for the document.
  const createQueryManager = (): QueryManagerContextValue | null => {
    if (!store) return null;
    const resources = new Map<string, QueryResource>();
    return {
      getResource(key, initialState) {
        let resource = resources.get(key);
        if (!resource) {
          const prefetched = new Map(
            store
              .entriesFor(key)
              .filter((entry) => entry.source === "prefetch" && entry.status === "resolved")
              .map((entry) => [entry.variantKey, entry]),
          );
          resource = new QueryResource(
            key,
            prefetched.size > 0
              ? Object.fromEntries(Array.from(prefetched, ([variantKey, entry]) => [variantKey, entry.data]))
              : (initialState ?? {}),
          );
          const peek = resource.peek.bind(resource);
          resource.peek = (variantKey) => {
            const entry = prefetched.get(variantKey);
            if (entry) record(entry);
            return peek(variantKey);
          };
          resources.set(key, resource);
        }
        return resource;
      },
      hydrate() {},
      allResources: () => resources.values(),
      clearErrors() {},
    };
  };
  const collector: StaticRenderCollector = {
    queries,
    queriesRead,
    createQueryManager,
    islands: [],
    render,
    instances: new WeakMap(),
    count: 0,
    i18n: {},
    localeAware: Boolean(i18n.currentLocale),
    i18nUsed: false,
    dictionaries: [],
    sink: {
      use(id, locale, strings) {
        const key = `${id} ${locale}`;
        if (seen.has(key)) return;
        seen.add(key);
        collector.dictionaries.push([id, locale, strings]);
      },
      onUse() {},
    },
  };
  // Read through getters so the collector learns whether any island needed
  // the page's i18n: in an app without a locale, a page whose islands read
  // none of it is left as it was.
  for (const key of ["currentLocale", "defaultLocale", "timeZone", "dir"] as const) {
    Object.defineProperty(collector.i18n, key, {
      enumerable: true,
      get() {
        collector.i18nUsed = true;
        return i18n[key];
      },
    });
  }
  return collector;
}

/**
 * @internal The payload for a page with islands: always in an app with a
 * locale, else only when an island read the zone or a dictionary. Its
 * `dictionaries` are only the ones islands read during the server render.
 */
export function islandI18nPayload(collector: StaticRenderCollector): IslandI18nPayload | undefined {
  if (!collector.i18nUsed && !collector.localeAware) return undefined;
  const { currentLocale, defaultLocale, timeZone, dir } = collector.i18n;
  return {
    ...(currentLocale ? { currentLocale } : {}),
    ...(defaultLocale ? { defaultLocale } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(dir ? { dir } : {}),
    ...(collector.dictionaries.length > 0 ? { dictionaries: collector.dictionaries } : {}),
  };
}

/**
 * @internal The prefetched queries the page's islands read on the server, in
 * `prefetchedData` shape (`{ path: { variantKey: data } }`), for the
 * document's `gemi-island-queries` block. Only those that resolved; absent
 * when there are none, so a page whose islands read no query is unchanged.
 */
export function islandQueriesPayload(collector: StaticRenderCollector): PrefetchedData | undefined {
  let payload: PrefetchedData | undefined;
  for (const entry of collector.queriesRead.values()) {
    if (entry.status !== "resolved") continue;
    payload ??= {};
    (payload[entry.path] ??= {})[entry.variantKey] = entry.data;
  }
  return payload;
}

/** @internal The element an island's static children land in. */
export const ISLAND_SLOT_TAG = "gemi-slot";
/** @internal On the empty slot an island's own render leaves for its children. */
export const ISLAND_SLOT_ATTRIBUTE = "data-slot";
/** @internal On the template holding the children the page tree rendered. */
export const ISLAND_SLOT_TEMPLATE_ATTRIBUTE = "data-gemi-slot";

/** The property gemi's Vite plugin attaches to an island's loader. */
export const ISLAND_MODULE_KEY = "gemiIsland";

const CONTEXT_KEY = Symbol.for("gemi.staticRender");

/**
 * @internal On `globalThis` rather than a module-level `createContext`: the
 * published package bundles `gemi/client` and the server side separately, so a
 * plain module singleton would give the provider and the islands two different
 * context objects.
 */
export const StaticRenderContext: Context<StaticRenderCollector | null> = ((
  globalThis as Record<symbol, unknown>
)[CONTEXT_KEY] ??= createContext<StaticRenderCollector | null>(null)) as Context<
  StaticRenderCollector | null
>;

const isProduction = () =>
  typeof process !== "undefined" && process.env?.NODE_ENV === "production";

/**
 * Throws when `value` would not survive `JSON.stringify` and `JSON.parse`
 * unchanged, naming the prop. An island's props cross from the server to the
 * browser as JSON: a function would vanish and a `Date` would arrive as a
 * string, so the island would hydrate with other props than it rendered with.
 */
export function assertSerialisableProps(value: unknown, island: string): void {
  const seen = new Set<object>();
  const fail = (path: string, what: string): never => {
    throw new Error(
      `${island}: the prop \`${path}\` is ${what}. An island's props are sent to the browser ` +
        `as JSON, so they must be plain data: strings, finite numbers, booleans, null, ` +
        `arrays and plain objects. Pass static markup as children instead.`,
    );
  };
  const walk = (v: unknown, path: string, inArray: boolean): void => {
    switch (typeof v) {
      case "string":
      case "boolean":
        return;
      case "number":
        if (!Number.isFinite(v)) fail(path, String(v));
        return;
      case "undefined":
        // Dropped from an object, which reads back the same; not in an array.
        if (inArray) fail(path, "undefined (it would arrive as null)");
        return;
      case "function":
        fail(path, "a function");
        return;
      case "symbol":
      case "bigint":
        fail(path, `a ${typeof v}`);
        return;
    }
    if (v === null) return;
    const object = v as Record<string, unknown>;
    if (seen.has(object)) fail(path, "a circular reference");
    if ("$$typeof" in object) fail(path, "a React element");
    seen.add(object);
    if (Array.isArray(object)) {
      object.forEach((item, i) => walk(item, `${path}[${i}]`, true));
    } else {
      const proto = Object.getPrototypeOf(object);
      if (proto !== Object.prototype && proto !== null) {
        fail(path, `an instance of ${proto?.constructor?.name || "a class"}`);
      }
      for (const [key, item] of Object.entries(object)) {
        walk(item, path ? `${path}.${key}` : key, false);
      }
    }
    seen.delete(object);
  };
  walk(value, "", false);
}

const withQueryManager = (manager: QueryManagerContextValue | null, element: ReactElement) =>
  manager ? createElement(QueryManagerContext.Provider, { value: manager }, element) : element;

const hasChildren = (children: unknown) =>
  children !== undefined && children !== null && typeof children !== "boolean";

type AnyComponent = ComponentType<any>;

/**
 * Makes a component an island: hydrated on its own on a static page, an
 * ordinary component everywhere else.
 *
 * ```tsx
 * // app/views/site/Counter.tsx: a plain React component
 * export default function Counter({ start }: { start: number }) {
 *   const [n, setN] = useState(start);
 *   return <button onClick={() => setN(n + 1)}>{n}</button>;
 * }
 *
 * // where it is used
 * const Counter = island(() => import("./Counter"), { load: "visible" });
 * <Counter start={3} />
 * ```
 *
 * - In a **static** view (`this.view(...).static()`), it server-renders the
 *   component as its own React root inside a `<gemi-island>` marker and
 *   serialises its props. The page gets a tiny loader that, on the island's
 *   `load` trigger, imports React (one chunk shared by every island) and the
 *   component's chunk and calls `hydrateRoot` on the marker.
 * - In a **hydrated** view, it is the component itself: rendered inline, with
 *   the page's context, and nothing extra to load.
 *
 * Write the loader exactly as `() => import("./path")` inside the `island(`
 * call: gemi's Vite plugin finds that call, builds the module as its own
 * client entry and imports it statically for the server.
 *
 * Props must be plain data (checked in dev). `children` are rendered on the
 * server as static HTML and passed through untouched. On a static page the
 * island is a separate React root, so context from the page does not reach it,
 * except the page's locale and time zone: `useDictionary` and `useFormatter`
 * work inside it, and the strings it read travel with the page. Its
 * `useQuery` reads the queries the view handler prefetched
 * (`Query.prefetch`, `Query.instant`): rendered on the server and shipped
 * with the page, so it hydrates without fetching them.
 */
export function island<M extends { default: AnyComponent }>(
  loader: () => Promise<M>,
  options?: IslandOptions & { export?: "default" },
): M["default"];
export function island<M, K extends keyof M & string>(
  loader: () => Promise<M>,
  options: IslandOptions & { export: K },
): M[K];
export function island(loader: IslandLoader, options: IslandOptions = {}): AnyComponent {
  if (typeof loader !== "function") {
    throw new Error(
      'island() takes `() => import("./Component")` and options since gemi 0.110. ' +
        'The island("name", Component, () => import("./x.island")) form was removed: see UPGRADE.md.',
    );
  }
  const exportName = options.export ?? "default";
  const load: IslandLoad = options.load ?? "eager";
  const preloadDynamic = options.preloadDynamic === true ? true : undefined;
  const key = loader[ISLAND_MODULE_KEY];
  const label = `island(${key ?? "() => import(…)"}${exportName === "default" ? "" : `#${exportName}`})`;

  const pick = (mod: Record<string, unknown>): AnyComponent => {
    const component = mod?.[exportName];
    if (typeof component !== "function" && (typeof component !== "object" || component === null)) {
      throw new Error(`${label}: the module has no component export \`${exportName}\`.`);
    }
    return component as AnyComponent;
  };

  // A hydrated view renders the component in place. The plugin imported the
  // module statically; without it (a test that doesn't run the plugin) the
  // component loads lazily and suspends once.
  let inline: AnyComponent | undefined;
  const inlineComponent = (): AnyComponent =>
    (inline ??= loader.gemiModule
      ? pick(loader.gemiModule)
      : lazy(() => loader().then((mod) => ({ default: pick(mod) }))));

  const register = (collector: StaticRenderCollector): number => {
    const known = collector.islands.findIndex(
      (entry) =>
        key !== undefined && entry.module === key && entry.export === exportName && entry.load === load,
    );
    if (known !== -1) {
      // Another island() call with the same entry may be the one asking.
      if (preloadDynamic) collector.islands[known].preloadDynamic = true;
      return known;
    }
    return collector.islands.push({ module: key, export: exportName, load, preloadDynamic }) - 1;
  };

  const start = (collector: StaticRenderCollector, props: Record<string, unknown>): IslandInstance => {
    const { children, ...rest } = props;
    if (!isProduction()) {
      assertSerialisableProps(rest, label);
    }
    const uid = `i${collector.count++}-`;
    const component = loader.gemiModule
      ? Promise.resolve(pick(loader.gemiModule))
      : loader().then(pick);
    // The island's own render is a root of its own, as it will be in the
    // browser: islands nested in it are plain components of that root. Its
    // children are not rendered here: they belong to the page (and its
    // context), so the page tree renders them next to the marker and
    // `spliceIslandSlots` moves their HTML into this empty slot.
    //
    // It gets the page's locale and zone, and the island's sink records the
    // dictionaries it reads, so the browser can hydrate it with the same
    // strings without fetching them (#1095). Likewise its `useQuery` reads
    // the queries the request prefetched, which travel with the page (#1155).
    const html = component.then((Component) =>
      collector.render(
        createElement(
          StaticRenderContext.Provider,
          { value: null },
          createElement(
            IslandI18nContext.Provider,
            { value: collector.i18n },
            createElement(
              DictionarySinkContext.Provider,
              { value: collector.sink },
              createElement(
                ServerQueryContext.Provider,
                { value: collector.queries },
                withQueryManager(
                  collector.createQueryManager(),
                  hasChildren(children)
                    ? createElement(
                        Component,
                        rest,
                        createElement(ISLAND_SLOT_TAG, { [ISLAND_SLOT_ATTRIBUTE]: uid, style: { display: "contents" } }),
                      )
                    : createElement(Component, rest),
                ),
              ),
            ),
          ),
        ),
        uid,
      ),
    );
    // A rejection surfaces through `use`; this keeps it from also being
    // reported as unhandled.
    html.catch(() => {});
    const json = JSON.stringify(rest);
    return { html, index: register(collector), uid, props: json === "{}" ? undefined : json };
  };

  function Island(props: Record<string, unknown>): ReactNode {
    const collector = useContext(StaticRenderContext);
    if (!collector) {
      return createElement(inlineComponent(), props);
    }

    // Suspending on `use` re-renders this component with the same props
    // object, so the render it started is found again rather than restarted.
    let instance = collector.instances.get(props);
    if (!instance) {
      instance = start(collector, props);
      collector.instances.set(props, instance);
    }

    const marker = createElement("gemi-island", {
      "data-island": instance.index,
      "data-uid": instance.uid,
      // React escapes attribute values, so the JSON needs (and must get) no
      // escaping of its own.
      "data-props": instance.props,
      style: { display: "contents" },
      dangerouslySetInnerHTML: { __html: use(instance.html) },
    });
    if (!hasChildren(props.children)) {
      return marker;
    }
    // The children, rendered here in the page tree with the page's context
    // (islands among them are islands of their own), in a template the
    // static document splices into the island's slot before it is sent.
    return createElement(
      Fragment,
      null,
      marker,
      createElement("template", { [ISLAND_SLOT_TEMPLATE_ATTRIBUTE]: instance.uid }, props.children as ReactNode),
    );
  }

  Island.displayName = label;
  return Island;
}
