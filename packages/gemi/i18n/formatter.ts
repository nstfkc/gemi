/**
 * Locale- and time-zone-aware formatting, shared by `useFormatter`, the
 * `format` property of a `useDictionary` result and `Lang.formatter()`.
 *
 * Dependency-free on purpose: components import it, so it must not pull in the
 * server facades.
 *
 * Why the time zone is pinned: a `Date` formatted with no `timeZone` uses the
 * runtime's zone, which is the server's during SSR and the viewer's in the
 * browser. The two disagree for anyone not sitting in the server's zone, so the
 * same instant can print a different hour, or a different day, on each side —
 * a hydration mismatch at best, a wrong date at worst. Every formatter here
 * carries one zone, resolved on the server and shipped with the page, so both
 * sides print the same text.
 */

import { isolate, needsIsolation, textDirection, type TextDirection } from "./direction";

export type DateInput = Date | number | string;

export interface FormatterInit {
  /** BCP 47 locale tag. */
  locale: string;
  /** IANA time zone, such as `UTC` or `Europe/Istanbul`. */
  timeZone: string;
  /** The direction `locale` is written in; derived from `locale` when omitted. */
  dir?: TextDirection;
}

export interface Formatter {
  readonly locale: string;
  readonly timeZone: string;
  /** The direction the locale is written in, `"ltr"` or `"rtl"`. */
  readonly dir: TextDirection;
  /** A date, `{ dateStyle: "medium" }` unless options are given. */
  date(value: DateInput, options?: Intl.DateTimeFormatOptions): string;
  /** A time of day, `{ timeStyle: "short" }` unless options are given. */
  time(value: DateInput, options?: Intl.DateTimeFormatOptions): string;
  /** Date and time, `{ dateStyle: "medium", timeStyle: "short" }` unless options are given. */
  dateTime(value: DateInput, options?: Intl.DateTimeFormatOptions): string;
  number(value: number | bigint, options?: Intl.NumberFormatOptions): string;
  relative(
    value: number,
    unit: Intl.RelativeTimeFormatUnit,
    options?: Intl.RelativeTimeFormatOptions,
  ): string;
  /**
   * A list ("a, b and c"). Items are bidi-isolated (FSI…PDI) in a
   * right-to-left locale, and in any locale when the item holds
   * right-to-left text, so a Hebrew name cannot swap places with its comma.
   */
  list(values: Iterable<string>, options?: Intl.ListFormatOptions): string;
  /**
   * `value` wrapped in FSI…PDI, for concatenating a formatted price, date or
   * user-supplied name into text by hand. Interpolating through a dictionary
   * does this already. For JSX, prefer `<bdi>`.
   */
  isolate(value: string | number | bigint): string;
  /** The CLDR plural category for `count`: `one`, `few`, `other`, … */
  plural(count: number, options?: Intl.PluralRulesOptions): Intl.LDMLPluralRule;
  /**
   * The cached `Intl.DateTimeFormat` behind `date`/`time`/`dateTime`, with the
   * formatter's zone applied. For `formatToParts` or `formatRange`.
   */
  dateTimeFormat(options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat;
}

/** The zone used when the app configures none. */
export const DEFAULT_TIME_ZONE = "UTC";

/**
 * Whether `timeZone` is an IANA zone (or offset) this runtime's `Intl` accepts.
 * An unknown zone makes `Intl.DateTimeFormat` throw a `RangeError`, so a zone
 * that comes from a cookie or a user record is checked before it is trusted.
 */
export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || timeZone.length === 0) {
    return false;
  }
  // Asked on every `useFormatter` call, so a zone found valid is remembered.
  // Only valid ones are: `Intl` knows a finite number of names, while an
  // invalid one can be anything a cookie says.
  if (knownZones.has(timeZone)) {
    return true;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    return false;
  }
  if (knownZones.size < KNOWN_ZONES_LIMIT) {
    knownZones.add(timeZone);
  }
  return true;
}

const knownZones = new Set<string>();
/** Names match in any casing, so even the valid ones need a bound. */
const KNOWN_ZONES_LIMIT = 1000;

// Constructing an `Intl` formatter is the expensive part — it resolves locale
// data — so each one is built once per (kind, locale, options). Options are
// keyed by their JSON; callers pass small literal objects, and a key order
// difference only costs a duplicate entry, never a wrong result.
const cache = new Map<string, unknown>();
const CACHE_LIMIT = 500;

function cached<T>(key: string, create: () => T): T {
  let value = cache.get(key) as T | undefined;
  if (value === undefined) {
    if (cache.size >= CACHE_LIMIT) {
      // Insertion order: drop the oldest. Unbounded user-driven option objects
      // (a currency per row) must not grow a long-lived server process forever.
      cache.delete(cache.keys().next().value!);
    }
    value = create();
    cache.set(key, value);
  }
  return value;
}

function toDate(value: DateInput): Date {
  return value instanceof Date ? value : new Date(value);
}

function hasDateTimeFields(options: Intl.DateTimeFormatOptions): boolean {
  return (
    options.dateStyle !== undefined ||
    options.timeStyle !== undefined ||
    options.weekday !== undefined ||
    options.era !== undefined ||
    options.year !== undefined ||
    options.month !== undefined ||
    options.day !== undefined ||
    options.dayPeriod !== undefined ||
    options.hour !== undefined ||
    options.minute !== undefined ||
    options.second !== undefined ||
    options.fractionalSecondDigits !== undefined ||
    options.timeZoneName !== undefined
  );
}

export function createFormatter(init: FormatterInit): Formatter {
  const { locale, timeZone } = init;
  const dir = init.dir ?? textDirection(locale);

  const dateTimeFormat = (options: Intl.DateTimeFormatOptions = {}) => {
    // `??`, not a spread: `{ timeZone: undefined }` would otherwise drop the
    // pinned zone and fall back to the runtime's, which is the bug this exists
    // to prevent.
    const resolved = { ...options, timeZone: options.timeZone ?? timeZone };
    return cached(`dt|${locale}|${JSON.stringify(resolved)}`, () => {
      return new Intl.DateTimeFormat(locale, resolved);
    });
  };

  const withDefaults = (
    options: Intl.DateTimeFormatOptions | undefined,
    defaults: Intl.DateTimeFormatOptions,
  ) => {
    if (options && hasDateTimeFields(options)) {
      return options;
    }
    // Options that only tweak (a `timeZone`, `hour12`) still get the default
    // fields; otherwise `{ timeZone }` alone would print a bare numeric date.
    return { ...defaults, ...options };
  };

  return {
    locale,
    timeZone,
    dir,
    date(value, options) {
      return dateTimeFormat(withDefaults(options, { dateStyle: "medium" })).format(
        toDate(value),
      );
    },
    time(value, options) {
      return dateTimeFormat(withDefaults(options, { timeStyle: "short" })).format(
        toDate(value),
      );
    },
    dateTime(value, options) {
      return dateTimeFormat(
        withDefaults(options, { dateStyle: "medium", timeStyle: "short" }),
      ).format(toDate(value));
    },
    number(value, options = {}) {
      return cached(
        `n|${locale}|${JSON.stringify(options)}`,
        () => new Intl.NumberFormat(locale, options),
      ).format(value);
    },
    relative(value, unit, options = {}) {
      return cached(
        `r|${locale}|${JSON.stringify(options)}`,
        () => new Intl.RelativeTimeFormat(locale, options),
      ).format(value, unit);
    },
    list(values, options = {}) {
      const items = Array.from(values);
      // The items are put back from `formatToParts` rather than formatted
      // pre-isolated: newer ICU (Bun's) isolates right-to-left items itself and
      // older ICU (most browsers today) does not, so the same list would print
      // differently on the server and in the hydrating browser — or isolated
      // twice. Taking only the separators from `Intl` gives one answer.
      let index = 0;
      return cached(
        `l|${locale}|${JSON.stringify(options)}`,
        () => new Intl.ListFormat(locale, options),
      )
        .formatToParts(items)
        .map((part) => {
          if (part.type !== "element") return part.value;
          const item = items[index++] ?? part.value;
          return needsIsolation(item, dir) ? isolate(item) : item;
        })
        .join("");
    },
    isolate,
    plural(count, options = {}) {
      return cached(
        `p|${locale}|${JSON.stringify(options)}`,
        () => new Intl.PluralRules(locale, options),
      ).select(count);
    },
    dateTimeFormat,
  };
}
