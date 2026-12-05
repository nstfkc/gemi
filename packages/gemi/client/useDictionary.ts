import { use, useContext, type JSX } from "react";
import type { DictionaryHandle } from "../i18n/defineDictionary";
import { setActiveLocale } from "../i18n/dictionaryRegistry";
import type { DictionaryTranslations } from "../i18n/dictionaryShape";
import { parseTranslation } from "../utils/parseTranslation";
import type { ParseTranslationParams, Prettify } from "../utils/type";
import { DictionarySinkContext } from "./DictionarySinkContext";
import { useFormatter } from "./useFormatter";
import { usePageI18n } from "./IslandI18nContext";

type Parser<T extends Record<string, string>> = Prettify<
  {
    [K in keyof T]: ParseTranslationParams<T[K]>;
  }[keyof T]
>;

type ParamsOrNever<T> = T extends Record<string, never>
  ? [params?: never]
  : [params: T];

/**
 * Read a dictionary declared with `defineDictionary`, next to the component
 * that uses it.
 *
 * ```tsx
 * const t = useDictionary(homeDict);
 * t("title", { name });
 * ```
 *
 * Keys and interpolation params come straight from the literal — there is no
 * name string to keep in sync and no `gemi.d.ts` augmentation.
 *
 * Normally this resolves without suspending: the server seeds the strings it
 * rendered with into the hydration payload, and the router warms a view's
 * dictionaries while it is already loading that view's chunks. It falls back to
 * suspending on the locale's chunk when neither happened — a dictionary inside
 * a `lazy()` subtree, or the first render after a locale switch.
 *
 * Replaces `useTranslator`, which is deprecated.
 */
export function useDictionary<const T extends DictionaryTranslations>(
  dictionary: DictionaryHandle<T>,
) {
  // In an island on a static page, the island's own copy of the page's
  // locale (#1095): the route's does not reach a root of its own.
  const i18n = usePageI18n();
  const sink = useContext(DictionarySinkContext);
  // An app with i18n switched off still renders dictionaries — fall back to the
  // source language rather than blowing up on an empty `i18n` payload.
  const locale = i18n?.currentLocale ?? dictionary.locales[0];
  // Tells the view loader which locale's chunks to warm on the next
  // navigation. `__GEMI_DATA__` only knows the locale the document loaded in.
  setActiveLocale(locale);
  // Before `use()` below, so the hook order is the same on a replayed render.
  // Same locale the strings resolve in, so `t.format` never disagrees with `t`.
  const format = useFormatter({ locale });

  // `loadForRender`, not the plain loader: a rejected locale chunk must not
  // rethrow out of `use()` and take the route down. It degrades to no strings,
  // and the per-key lookup below falls back to the key — what `useTranslator`
  // did. Called on the handle rather than the registry so a dictionary declared
  // at module scope survives the registry being reset under it.
  //
  // `use()` on every thenable a render could have suspended on, including once
  // it has resolved (#494): React replays a component that suspended in `use()`
  // once the thenable resolves, and only `use()` itself puts the mount hook
  // dispatcher back — so a replay that took the synchronous path would run
  // every later hook under the update dispatcher and throw "Update hook called
  // on initial render" at the first `useState`.
  //
  // Strings that were already in hand when their thenable was made skip it
  // (#542): no render ever suspended on that thenable, and under `act` even a
  // fulfilled `use()` makes a later thrown suspense (a `useQuery`) park forever.
  const thenable = dictionary.loadForRender(locale);
  const strings = thenable.inHand ?? use(thenable);

  // Reported from the render phase, and deliberately so: on the server the
  // strings have to reach the document before the segment that used them is
  // revealed, or hydration would find them missing and refetch. The sink
  // de-duplicates, and it is null in the browser.
  sink?.use(dictionary.id, locale, strings);

  // Annotated `string` rather than inferred: `parseTranslation` returns `any`
  // (it hands back a JSX element on the `t.jsx` path), and letting that leak
  // through would silently defeat the key and param checking below — every
  // call site would typecheck against `any`.
  function parse<K extends keyof T & string, U extends T[K] = T[K]>(
    key: K,
    ...args: ParamsOrNever<Parser<U extends Record<string, string> ? U : never>>
  ): string {
    const template = strings[key];
    if (typeof template !== "string") {
      console.error(
        `Unresolved translation key:${key} locale:${locale} dictionary:${dictionary.id}`,
      );
      return key;
    }
    const [params = {}] = args;
    return parseTranslation(template, params as any, { dir: format.dir }) as string;
  }

  parse.jsx = <K extends keyof T & string, U extends T[K] = T[K]>(
    key: K,
    ...args: ParamsOrNever<Parser<U extends Record<string, string> ? U : never>>
  ) => {
    return parse(key, ...(args as any)) as unknown as JSX.Element;
  };

  /**
   * Formatting in this dictionary's locale and the app's time zone. See
   * `useFormatter`.
   */
  parse.format = format;

  return parse;
}
