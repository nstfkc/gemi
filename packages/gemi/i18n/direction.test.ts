import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import {
  FSI,
  PDI,
  hasRtlCharacters,
  isolate,
  needsIsolation,
  textDirection,
} from "./direction";
import { createFormatter } from "./formatter";
import { parseTranslation } from "../utils/parseTranslation";
import { Translator } from "./Translator";
import { translationConfigDefaults } from "./config";

describe("textDirection", () => {
  test("right-to-left languages", () => {
    for (const tag of ["ar", "ar-EG", "he", "he-IL", "iw", "fa-IR", "ur-PK", "ps", "ckb", "dv", "yi", "syr", "ug"]) {
      expect(textDirection(tag), tag).toBe("rtl");
    }
  });

  test("left-to-right languages", () => {
    for (const tag of ["en", "en-US", "tr-TR", "de", "zh-Hant-TW", "ja", "hi-IN", "ku"]) {
      expect(textDirection(tag), tag).toBe("ltr");
    }
  });

  test("the script decides, explicit or likely", () => {
    expect(textDirection("pa-Arab")).toBe("rtl");
    expect(textDirection("az-Arab-IR")).toBe("rtl");
    expect(textDirection("uz-AF")).toBe("rtl");
    expect(textDirection("ar-Latn")).toBe("ltr");
    expect(textDirection("sd_Deva")).toBe("ltr");
  });

  test("empty and malformed tags are left to right", () => {
    expect(textDirection(undefined)).toBe("ltr");
    expect(textDirection(null)).toBe("ltr");
    expect(textDirection("")).toBe("ltr");
    expect(textDirection("not a tag")).toBe("ltr");
  });

  test("overrides win, by full tag or primary language", () => {
    expect(textDirection("ku-IQ", { "ku-IQ": "rtl" })).toBe("rtl");
    expect(textDirection("ku", { "ku-IQ": "rtl" })).toBe("ltr");
    expect(textDirection("en-XA", { en: "rtl" })).toBe("rtl");
    expect(textDirection("ar", { ar: "ltr" })).toBe("ltr");
  });

  test("Translator.direction applies translation.directions and the default locale", () => {
    const translator = new Translator({
      ...translationConfigDefaults(),
      defaultLocale: "he-IL",
      directions: { "en-XA": "rtl" },
    });
    expect(translator.direction("en-XA")).toBe("rtl");
    expect(translator.direction("en-US")).toBe("ltr");
    expect(translator.direction()).toBe("rtl");
    expect(translator.formatter("en-XA").dir).toBe("rtl");
  });
});

describe("isolation", () => {
  test("isolate wraps once in FSI…PDI", () => {
    expect(isolate("أحمد")).toBe(`${FSI}أحمد${PDI}`);
    expect(isolate(42)).toBe(`${FSI}42${PDI}`);
    expect(isolate(isolate("x"))).toBe(`${FSI}x${PDI}`);
    expect(isolate("")).toBe("");
  });

  test("hasRtlCharacters and needsIsolation", () => {
    expect(hasRtlCharacters("שלום")).toBe(true);
    expect(hasRtlCharacters("سلام")).toBe(true);
    expect(hasRtlCharacters("Ali 42")).toBe(false);
    expect(needsIsolation("Ali", "ltr")).toBe(false);
    expect(needsIsolation("Ali", "rtl")).toBe(true);
    expect(needsIsolation("דוד", "ltr")).toBe(true);
    expect(needsIsolation("", "rtl")).toBe(false);
  });
});

describe("parseTranslation", () => {
  test("left-to-right text with left-to-right values is unchanged", () => {
    expect(parseTranslation("Hello {{name}}, {{count:number}} items", { name: "Ali", count: "3" }, { dir: "ltr" })).toBe(
      "Hello Ali, 3 items",
    );
    expect(parseTranslation("Hello {{name}}", { name: "Ali" })).toBe("Hello Ali");
  });

  test("a right-to-left value in left-to-right text is isolated", () => {
    expect(parseTranslation("{{name}} ordered 3 items", { name: "דוד" }, { dir: "ltr" })).toBe(
      `${FSI}דוד${PDI} ordered 3 items`,
    );
  });

  test("every value in right-to-left text is isolated", () => {
    expect(parseTranslation("مرحبا {{name}}، المجموع {{total}}", { name: "Ali", total: "$1,199.88" }, { dir: "rtl" })).toBe(
      `مرحبا ${FSI}Ali${PDI}، المجموع ${FSI}$1,199.88${PDI}`,
    );
  });

  test("JSX output isolates with <bdi>, and leaves rich content alone", () => {
    const element = parseTranslation(
      "שלום {{name}}, {{link:[לחץ כאן]}}",
      { name: "Ali", link: (text: unknown) => createElement("a", { href: "/x" }, String(text)) },
      { dir: "rtl" },
    );
    expect(renderToStaticMarkup(element)).toBe('שלום <bdi>Ali</bdi>, <a href="/x">לחץ כאן</a>');
  });
});

describe("formatter", () => {
  test("dir follows the locale unless given", () => {
    expect(createFormatter({ locale: "ar-EG", timeZone: "UTC" }).dir).toBe("rtl");
    expect(createFormatter({ locale: "en-US", timeZone: "UTC" }).dir).toBe("ltr");
    expect(createFormatter({ locale: "en-US", timeZone: "UTC", dir: "rtl" }).dir).toBe("rtl");
  });

  test("list isolates items in right-to-left locales and right-to-left items anywhere", () => {
    const en = createFormatter({ locale: "en-US", timeZone: "UTC" });
    expect(en.list(["Ali", "Bob"])).toBe("Ali and Bob");
    expect(en.list(["Ali", "דוד"])).toBe(`Ali and ${FSI}דוד${PDI}`);

    const he = createFormatter({ locale: "he-IL", timeZone: "UTC" });
    expect(he.list(["Ali", "Bob"])).toContain(`${FSI}Ali${PDI}`);
    expect(he.list(["Ali", "Bob"])).toContain(`${FSI}Bob${PDI}`);
  });

  test("isolate is there for hand-built strings", () => {
    const format = createFormatter({ locale: "ar", timeZone: "UTC" });
    expect(format.isolate(format.number(5, { style: "currency", currency: "USD" }))).toMatch(
      new RegExp(`^${FSI}.+${PDI}$`),
    );
  });
});
