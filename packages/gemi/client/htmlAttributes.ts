import type { HtmlAttributes } from "../http/Metadata";
import { textDirection, type TextDirection } from "../i18n/direction";

export type { HtmlAttributes };
export { textDirection };

/**
 * The `<html>` attributes a layout receives: what the response set with
 * `Meta.htmlAttributes`, else the request's locale and its direction.
 *
 * `localeDir` is the direction the server resolved for `locale` (it applies
 * `translation.directions`); without one, it is derived from `locale` here.
 * A `lang` set through `Meta.htmlAttributes` brings its own direction.
 */
export function resolveHtmlAttributes(
  set: HtmlAttributes | null | undefined,
  locale: string | null | undefined,
  localeDir?: TextDirection | null,
): Required<Pick<HtmlAttributes, "lang" | "dir">> & HtmlAttributes {
  const lang = set?.lang ?? locale ?? "en";
  const dir =
    set?.dir ??
    (set?.lang === undefined && localeDir ? localeDir : textDirection(lang));
  return { ...set, lang, dir };
}

/** The props gemi renders a root layout (or a static view's layout) with. */
export interface RootLayoutProps {
  children: React.ReactNode;
  /** The request's locale; empty when the app configures none. */
  locale: string;
  /** For `<html {...htmlAttributes}>`: `lang` and `dir`, see `Meta.htmlAttributes`. */
  htmlAttributes: ReturnType<typeof resolveHtmlAttributes>;
}
