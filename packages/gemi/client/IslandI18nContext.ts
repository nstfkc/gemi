import { type Context, createContext, useContext } from "react";
import { useRouteData } from "./useRouteData";
import { textDirection, type TextDirection } from "../i18n/direction";

/**
 * The page's i18n, as much of it as an island on a static page gets (#1095):
 * the locale strings resolve in and the zone dates are formatted in.
 */
export interface IslandI18n {
  /** The page's resolved locale; absent when the app configures none. */
  currentLocale?: string;
  defaultLocale?: string;
  /** The IANA zone dates are formatted in, resolved on the server. */
  timeZone?: string;
  /** The direction the locale is written in, resolved on the server. */
  dir?: "ltr" | "rtl";
}

/** The key the island runtime (`h`) finds this context under. */
export const ISLAND_I18N_CONTEXT_KEY = "gemi.islandI18n";

/**
 * @internal Provided around an island's own root on a static page: by the
 * server while it renders the island, and by the island runtime when it
 * hydrates it, from the document's `gemi-island-i18n` payload. `null`
 * everywhere else.
 *
 * On `globalThis`, like `StaticRenderContext`: the runtime is plain source
 * with no imports of gemi's, so it looks the context up by this key, and the
 * published package bundles `gemi/client` and the server side separately.
 */
export const IslandI18nContext: Context<IslandI18n | null> = ((globalThis as Record<symbol, unknown>)[
  Symbol.for(ISLAND_I18N_CONTEXT_KEY)
] ??= createContext<IslandI18n | null>(null)) as Context<IslandI18n | null>;

/**
 * @internal The page's i18n payload: the route's in a view, the island's own
 * on a static page, where an island is a React root of its own and the
 * route's does not reach it.
 */
export function usePageI18n(): IslandI18n | undefined {
  const { i18n } = useRouteData();
  const island = useContext(IslandI18nContext);
  return i18n ?? island ?? undefined;
}

/**
 * @internal The direction `locale` is written in on this page: the one the
 * server resolved (with the app's `translation.directions`) when `locale` is
 * the page's own, else derived from the tag.
 */
export function pageDirection(
  i18n: IslandI18n | undefined,
  locale: string | null | undefined,
): TextDirection {
  const pageLocale = i18n?.currentLocale ?? i18n?.defaultLocale;
  if (i18n?.dir && (!locale || locale === pageLocale)) return i18n.dir;
  return textDirection(locale ?? pageLocale);
}
