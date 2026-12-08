import { createContext, useContext, useSyncExternalStore } from "react";
import type { TextDirection } from "../i18n/direction";
import { pageDirection, usePageI18n } from "./IslandI18nContext";

/**
 * @internal The direction the router rendered `<html>` with on the first
 * page: the layout's `htmlAttributes.dir`, `Meta.htmlAttributes` included.
 * Absent in an island on a static page, which reads the page's i18n instead.
 */
export const DocumentDirectionContext = createContext<TextDirection | null>(null);

// The direction client navigations have moved `<html>` to since. Browser only:
// on the server every render reads the context, never this.
let navigated: TextDirection | null = null;
const listeners = new Set<() => void>();

/** @internal Called by `updateMeta` when a navigation settles the page's direction. */
export function setDocumentDirection(dir: TextDirection) {
  if (navigated === dir) return;
  navigated = dir;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The direction the page is written in, `"ltr"` or `"rtl"`: the `dir` gemi
 * renders `<html>` with. It follows the request's locale (`ar`, `he`, `fa`,
 * `ur` and the like are right to left; `translation.directions` overrides),
 * a `Meta.htmlAttributes({ lang, dir })` the response set, and client
 * navigations.
 *
 * ```tsx
 * const dir = useDirection();
 * <ChevronIcon className={dir === "rtl" ? "-scale-x-100" : undefined} />
 * ```
 *
 * The server render and the hydrating browser read the same value, so it is
 * safe to branch on during render. For layout, prefer logical CSS
 * (`margin-inline-start`, Tailwind's `ms-*`/`ps-*`/`start-*`), which needs no
 * hook at all.
 */
export function useDirection(): TextDirection {
  const i18n = usePageI18n();
  const fromLocale = pageDirection(i18n, undefined);
  const initial = useContext(DocumentDirectionContext) ?? fromLocale;
  return useSyncExternalStore(
    subscribe,
    () => navigated ?? initial,
    () => initial,
  );
}
