/**
 * Which way a locale is written, and the bidi isolation that keeps
 * interpolated values from reordering the text around them.
 *
 * Dependency-free on purpose: components import it through `gemi/client`.
 */

export type TextDirection = "ltr" | "rtl";

// Scripts written right to left (ISO 15924).
const RTL_SCRIPTS = new Set([
  "adlm", "arab", "aran", "armi", "avst", "chrs", "cprt", "elym", "hatr", "hebr",
  "hung", "khar", "lydi", "mand", "mani", "mend", "narb", "nbat", "nkoo", "orkh",
  "ougr", "palm", "phli", "phlp", "phnx", "prti", "rohg", "samr", "sarb", "sogd",
  "sogo", "syrc", "thaa", "yezi",
]);

// Languages written right to left by default, by primary subtag. The fallback
// for a runtime whose `Intl.Locale` cannot name the script.
const RTL_LANGUAGES = new Set([
  "ar", "arc", "azb", "bal", "bqi", "ckb", "dv", "fa", "glk", "he", "iw", "khw",
  "ks", "lrc", "mzn", "nqo", "pnb", "ps", "prs", "rhg", "sd", "skr", "syr", "ug",
  "ur", "yi",
]);

const cache = new Map<string, TextDirection>();

function scriptOf(tag: string): string | undefined {
  // An explicit script subtag decides: `az-Arab` is Azerbaijani in Arabic script.
  const explicit = tag.split(/[-_]/).find((part, i) => i > 0 && /^[a-z]{4}$/i.test(part));
  if (explicit) return explicit.toLowerCase();
  try {
    // The likely script: `uz-AF` is Uzbek in Arabic script, `pa-PK` Shahmukhi.
    return new Intl.Locale(tag.replaceAll("_", "-")).maximize().script?.toLowerCase();
  } catch {
    return undefined;
  }
}

function textInfoDirection(tag: string): TextDirection | undefined {
  try {
    const locale = new Intl.Locale(tag.replaceAll("_", "-")) as Intl.Locale & {
      getTextInfo?: () => { direction?: string };
      textInfo?: { direction?: string };
    };
    const direction = (locale.getTextInfo?.() ?? locale.textInfo)?.direction;
    return direction === "rtl" || direction === "ltr" ? direction : undefined;
  } catch {
    return undefined;
  }
}

function resolve(tag: string): TextDirection {
  const script = scriptOf(tag);
  // A script `Intl` added after this list was written is left to `textInfo`.
  if (script && RTL_SCRIPTS.has(script)) return "rtl";
  if (script && script !== "zzzz") return "ltr";
  const language = tag.split(/[-_]/)[0]!.toLowerCase();
  return textInfoDirection(tag) ?? (RTL_LANGUAGES.has(language) ? "rtl" : "ltr");
}

/**
 * The direction `lang` is written in: `"rtl"` for Arabic, Hebrew, Persian,
 * Urdu and the like (and any tag naming a right-to-left script, such as
 * `pa-Arab`), else `"ltr"`.
 *
 * `overrides` (an app's `translation.directions`) win, keyed by the full tag or
 * its primary language.
 */
export function textDirection(
  lang: string | null | undefined,
  overrides?: Record<string, TextDirection> | null,
): TextDirection {
  const tag = lang?.trim() ?? "";
  if (!tag) return "ltr";
  if (overrides) {
    const override = overrides[tag] ?? overrides[tag.split(/[-_]/)[0]!.toLowerCase()];
    if (override === "rtl" || override === "ltr") return override;
  }
  let direction = cache.get(tag);
  if (direction === undefined) {
    if (cache.size >= 200) cache.delete(cache.keys().next().value!);
    direction = resolve(tag);
    cache.set(tag, direction);
  }
  return direction;
}

/** U+2068 FIRST STRONG ISOLATE: opens an isolate whose direction its own text decides. */
export const FSI = "⁨";
/** U+2069 POP DIRECTIONAL ISOLATE: closes it. */
export const PDI = "⁩";

/**
 * `text` wrapped in FSI…PDI, so the bidi algorithm lays it out on its own:
 * a Hebrew name followed by a number, or a price inside an Arabic sentence,
 * cannot reorder the text around it. For JSX, prefer `<bdi>`.
 */
export function isolate(text: string | number | bigint): string {
  const value = String(text);
  if (value === "" || (value.startsWith(FSI) && value.endsWith(PDI))) return value;
  return FSI + value + PDI;
}

// Strong right-to-left characters: Hebrew through NKo, Samaritan to Arabic
// Extended, the presentation forms, and the supplementary-plane RTL blocks.
const RTL_CHARACTER =
  /[֐-ࣿיִ-﷿ﹰ-ﻼ]|[\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/** Whether `text` holds a strong right-to-left character. */
export function hasRtlCharacters(text: string): boolean {
  return RTL_CHARACTER.test(text);
}

/**
 * Whether a value interpolated into text written in `dir` needs isolating:
 * always inside right-to-left text (a number or a Latin name next to Arabic
 * punctuation reorders), and in left-to-right text when the value itself holds
 * right-to-left characters. A left-to-right value in left-to-right text is
 * left as it is.
 */
export function needsIsolation(value: string, dir: TextDirection | undefined): boolean {
  if (value === "") return false;
  return dir === "rtl" || hasRtlCharacters(value);
}
