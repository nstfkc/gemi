export { TranslationServiceProvider } from "./TranslationServiceProvider";
export { Translator } from "./Translator";
export {
  defineTranslationConfig,
  translationConfigDefaults,
  type TranslationConfig,
} from "./config";
export { Dictionary } from "./Dictionary";

// The per-component dictionary API. `defineDictionary` is also exported from
// `gemi/client` (where components reach for it) and `gemi/dictionary` (the
// dependency-free entrypoint the Vite plugin's rewritten call sites import).
export {
  defineDictionary,
  type DictionaryHandle,
} from "./defineDictionary";
export { translate } from "./translate";
// How gemi maps a requested tag onto a supported locale (`en` → `en-US`,
// `de-AT` → `de-DE`), and a whole `Accept-Language` header onto the best one,
// for an app that negotiates a locale itself.
export { negotiateLocale, resolveLocale } from "./resolveLocale";
export type { DictionaryTranslations, LocaleStrings } from "./dictionaryShape";
export {
  textDirection,
  isolate,
  hasRtlCharacters,
  FSI,
  PDI,
  type TextDirection,
} from "./direction";
export {
  createFormatter,
  isValidTimeZone,
  DEFAULT_TIME_ZONE,
  type Formatter,
  type FormatterInit,
  type DateInput,
} from "./formatter";
