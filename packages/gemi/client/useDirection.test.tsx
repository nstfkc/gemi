/** @vitest-environment jsdom */
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { rememberDocumentLocale, updateMeta } from "./Head";
import { IslandI18nContext } from "./IslandI18nContext";
import { RouteStateContext } from "./RouteStateContext";
import { DocumentDirectionContext, setDocumentDirection, useDirection } from "./useDirection";
import { useFormatter } from "./useFormatter";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Probe() {
  const dir = useDirection();
  const format = useFormatter();
  return <p data-dir={dir} data-format-dir={format.dir} />;
}

function withRoute(i18n: Record<string, unknown>, children: ReactNode) {
  return (
    <RouteStateContext.Provider value={{ i18n } as any}>{children}</RouteStateContext.Provider>
  );
}

afterEach(() => {
  setDocumentDirection("ltr");
  document.documentElement.removeAttribute("lang");
  document.documentElement.removeAttribute("dir");
});

test("server render: the router's document direction wins", () => {
  const html = renderToString(
    withRoute(
      { currentLocale: "en-US", dir: "ltr" },
      <DocumentDirectionContext.Provider value="rtl">
        <Probe />
      </DocumentDirectionContext.Provider>,
    ),
  );
  expect(html).toContain('data-dir="rtl"');
  expect(html).toContain('data-format-dir="ltr"');
});

test("without the router, the page's resolved direction, else the locale's", () => {
  // `dir` as the server resolved it, `translation.directions` included.
  expect(renderToString(withRoute({ currentLocale: "en-XA", dir: "rtl" }, <Probe />))).toContain(
    'data-dir="rtl"',
  );
  // A hand-built payload (an older server) without one.
  expect(renderToString(withRoute({ currentLocale: "he-IL" }, <Probe />))).toContain('data-dir="rtl"');
  // An island on a static page reads its own copy.
  expect(
    renderToString(
      <IslandI18nContext.Provider value={{ currentLocale: "fa-IR", dir: "rtl" }}>
        <Probe />
      </IslandI18nContext.Provider>,
    ),
  ).toContain('data-dir="rtl"');
  expect(renderToString(withRoute({}, <Probe />))).toContain('data-dir="ltr"');
});

test("a locale switch moves <html lang dir> when the layout spread htmlAttributes", async () => {
  // The first page rendered in en-US with `<html {...htmlAttributes}>`.
  rememberDocumentLocale("en-US");
  document.documentElement.setAttribute("lang", "en-US");
  document.documentElement.setAttribute("dir", "ltr");

  updateMeta({ title: "مرحبا" }, "ar-EG", "rtl");
  expect(document.documentElement.getAttribute("lang")).toBe("ar-EG");
  expect(document.documentElement.getAttribute("dir")).toBe("rtl");
});

test("follows client navigations: Meta.htmlAttributes, then the locale", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      withRoute(
        { currentLocale: "en-US", dir: "ltr" },
        <DocumentDirectionContext.Provider value="ltr">
          <Probe />
        </DocumentDirectionContext.Provider>,
      ),
    );
  });
  const dir = () => container.querySelector("p")!.getAttribute("data-dir");
  expect(dir()).toBe("ltr");

  await act(async () => updateMeta({ htmlAttributes: { lang: "ar" } }, "en-US", "ltr"));
  expect(dir()).toBe("rtl");
  expect(document.documentElement.getAttribute("dir")).toBe("rtl");

  await act(async () => updateMeta({ htmlAttributes: { dir: "auto" } }, "he-IL", "rtl"));
  expect(dir()).toBe("rtl");

  await act(async () => updateMeta({ title: "plain" }, "en-US", "ltr"));
  expect(dir()).toBe("ltr");
  expect(document.documentElement.getAttribute("dir")).toBe("ltr");

  await act(async () => root.unmount());
});
