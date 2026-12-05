/**
 * The browser side of islands, shared by the Vite plugin (which builds it), the
 * servers (which point the loader at it) and the tests.
 *
 * No imports: the Vite plugin is built on its own and the servers load it at
 * boot, so this file stays plain strings.
 */

/**
 * The module that hydrates islands: React, `react-dom/client` and the small
 * `h(marker, Component)` below. A virtual module of gemi's Vite plugin that
 * every island entry imports, so the islands on a page share one copy of
 * React, in one chunk.
 */
export const ISLAND_RUNTIME_ID = "virtual:gemi-island-runtime";

/** What `resolveId` turns `ISLAND_RUNTIME_ID` into (Vite's virtual-module convention). */
export const RESOLVED_ISLAND_RUNTIME_ID = `\0${ISLAND_RUNTIME_ID}`;

/**
 * The query that turns a module into its island entry: `Counter.tsx?gemi-island`
 * is a module of the plugin's that re-exports `Counter.tsx` as `m` next to the
 * runtime's `h`. It is what a static page imports for an island, and so it
 * is what the client manifest lists, keyed `app/…/Counter.tsx?gemi-island`,
 * with React and `react-dom/client` among its imports.
 */
export const ISLAND_ENTRY_QUERY = "?gemi-island";

/** The island entry module for `file` (an absolute path or a root-relative URL). */
export function islandEntrySource(file: string) {
  return `import * as m from ${JSON.stringify(file)};
export { m };
export { h } from ${JSON.stringify(ISLAND_RUNTIME_ID)};
`;
}

/**
 * `h(marker, Component)`: hydrates one `<gemi-island>` marker with the island's
 * component and the props the server serialised into `data-props`.
 *
 * The island's static children were rendered on the server into a
 * `<gemi-slot>` (the first one that belongs to this marker, not to an island
 * nested in it). They are handed back to the component as that same element
 * with the server's HTML, so hydration matches and React leaves them alone.
 *
 * `data-uid` is the `identifierPrefix` the server rendered the island with, so
 * `useId` agrees on both sides and two islands never share an id.
 *
 * When the page carries `#gemi-island-i18n` (its islands read the page's
 * locale or dictionaries, #1095), the dictionaries in it are seeded into the
 * dictionary registry through `__GEMI_DICT__` and the island's root gets the
 * locale and zone in `IslandI18nContext` (found on `globalThis`, where
 * `gemi/client` puts it), so `useDictionary` resolves synchronously, with the
 * strings the server rendered, and fetches nothing. An island that does not
 * import `gemi/client` has no such context to read, and is left as it was.
 *
 * The island's root reads queries through the cache the page's islands
 * share (found on `globalThis` under `gemi.islandQueries`, where `gemi/client`
 * puts it, #1155). When the page carries `#gemi-island-queries` (its islands
 * read queries the request prefetched), that `{ path: { variantKey: data } }`
 * payload seeds the cache first, so `useQuery` hydrates with the server's
 * data and does not refetch it.
 *
 * Written as a function body with `createElement` and `hydrateRoot` free, so a
 * test can run it against real React without a bundler.
 */
export const ISLAND_HYDRATE_SOURCE = `function h(marker, Component) {
  if (typeof Component !== "function" && (typeof Component !== "object" || Component === null)) {
    throw new Error("gemi: island module has no component export for " + marker.outerHTML.slice(0, 80));
  }
  const json = marker.getAttribute("data-props");
  const props = json ? JSON.parse(json) : {};
  let slot = null;
  for (const candidate of marker.querySelectorAll("gemi-slot")) {
    if (candidate.closest("gemi-island") === marker) {
      slot = candidate;
      break;
    }
  }
  const children = slot
    ? [createElement("gemi-slot", {
        style: { display: "contents" },
        suppressHydrationWarning: true,
        dangerouslySetInnerHTML: { __html: slot.innerHTML },
      })]
    : [];
  let element = createElement(Component, props, ...children);
  const i18n = document.getElementById("gemi-island-i18n");
  const context = globalThis[Symbol.for("gemi.islandI18n")];
  if (i18n && context) {
    const payload = (i18n.p = i18n.p || JSON.parse(i18n.textContent));
    const dictionaries = (self.__GEMI_DICT__ = self.__GEMI_DICT__ || []);
    for (const entry of payload.dictionaries || []) dictionaries.push(entry);
    element = createElement(context.Provider, {
      value: { currentLocale: payload.currentLocale, defaultLocale: payload.defaultLocale, timeZone: payload.timeZone, dir: payload.dir },
    }, element);
  }
  const cache = globalThis[Symbol.for("gemi.islandQueries")];
  if (cache) {
    const queries = document.getElementById("gemi-island-queries");
    if (queries) cache.seed((queries.p = queries.p || JSON.parse(queries.textContent)));
    element = createElement(cache.Provider, null, element);
  }
  return hydrateRoot(marker, element, {
    identifierPrefix: marker.getAttribute("data-uid") || undefined,
  });
}`;

/** The runtime module's source, as the plugin serves and builds it. */
export const ISLAND_RUNTIME_SOURCE = `import { createElement } from "react";
import { hydrateRoot } from "react-dom/client";
export ${ISLAND_HYDRATE_SOURCE}
`;

/**
 * The island loader, inlined into a static document that uses islands.
 *
 * Kept byte-for-byte constant (the per-page island table travels in a
 * separate `<script type="application/json">`, which a Content Security Policy
 * does not treat as script), so a strict policy can allow it by hash:
 * `script-src 'sha256-…'` with `ISLAND_LOADER_CSP_HASH`. Everything it loads
 * is a plain `import()` of a same-origin (or asset-base) file.
 *
 * The table is `{ i: [{ s: entry URL, e: export, l: load }] }` and each
 * marker's `data-island` indexes `i`. Per marker, on its schedule: import the
 * island's entry (the module as `m`, the runtime's `h`), then
 * `h(marker, m[export])`, which calls `hydrateRoot`. A failure is logged and
 * leaves the server-rendered markup in place.
 */
export const ISLAND_LOADER_SOURCE =
  'const d=document,c=JSON.parse(d.getElementById("gemi-islands").textContent),' +
  "w=f=>(window.requestIdleCallback||setTimeout)(f)," +
  "m=(e,o)=>{if(!e.g){e.g=1;import(o.s).then(x=>x.h(e,x.m[o.e])).catch(r=>console.error(r))}};" +
  'for(const e of d.querySelectorAll("gemi-island")){const o=c.i[e.dataset.island];if(!o)continue;' +
  'if(o.l=="eager")m(e,o);else if(o.l=="idle"||!window.IntersectionObserver||!e.children.length)w(()=>m(e,o));' +
  "else{const v=new IntersectionObserver(n=>{if(n.some(x=>x.isIntersecting)){v.disconnect();m(e,o)}});for(const k of e.children)v.observe(k)}}";
