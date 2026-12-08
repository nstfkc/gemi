import { describe, expect, test } from "vitest";

import { App } from "../../app/App";
import { createRoot } from "../../client/createRoot";
import { Head } from "../../client/Head";
import type { RootLayoutProps } from "../../client/htmlAttributes";
import { useDirection } from "../../client/useDirection";
import { useDictionary } from "../../client/useDictionary";
import { defineDictionary } from "../../i18n/defineDictionary";
import { Lang } from "../../facades/Lang";
import { Meta } from "../../facades/Meta";
import { ApiRouter } from "../../http/ApiRouter";
import { ViewRouter } from "../../http/ViewRouter";
import { Kernel } from "../../kernel";

/**
 * RTL (#1436): `<html dir>` is rendered with `lang` on the server, the page's
 * payload carries the direction, `useDirection()` reads it during the server
 * render, and interpolated values are bidi-isolated in right-to-left strings.
 */

process.env.SECRET ??= "rtl-test-secret";

const FSI = "⁨";
const PDI = "⁩";

const AppLayout = (props: RootLayoutProps) => (
  <html {...props.htmlAttributes}>
    <Head />
    <body>{props.children}</body>
  </html>
);

const greeting = defineDictionary({
  hello: {
    "en-US": "Hello {{name}}",
    "ar-EG": "مرحبا {{name}}",
    "en-XA": "Hello {{name}}",
  },
});

const Page = (props: { server: string }) => {
  const dir = useDirection();
  const t = useDictionary(greeting);
  return (
    <main data-dir={dir} data-server={props.server}>
      <output>{t("hello", { name: "Ali" })}</output>
    </main>
  );
};

const views: Record<string, any> = {
  "404": () => <p>not found</p>,
  Page,
};

class RootApiRouter extends ApiRouter {
  routes = {};
}

class RootViewRouter extends ViewRouter {
  routes = {
    "/": this.view("Page", () => ({ server: Lang.direction() })),
    "/forced": this.view("Page", () => {
      Meta.htmlAttributes({ lang: "he" });
      return { server: Lang.direction() };
    }),
  };
}

class TestKernel extends Kernel {
  config = {
    translation: {
      supportedLocales: ["en-US", "ar-EG", "en-XA"],
      defaultLocale: "en-US",
      directions: { "en-XA": "rtl" as const },
    },
    route: {
      api: { rootRouter: RootApiRouter },
      view: { root: createRoot(AppLayout), rootRouter: RootViewRouter },
    },
  };
}

const app = new App({ kernel: TestKernel });

const params = {
  getStyles: async () => [],
  viewImportMap: views,
  viewModules: Object.fromEntries(Object.entries(views).map(([k, v]) => [k, { default: v }])),
  loaders: "{}",
  cssManifest: {},
  ogMap: {},
  clientEntry: { module: "/assets/client.js", preload: ["/assets/client.js"] },
  modulePreloadManifest: {},
};

async function visit(url: string) {
  const answer = await app.fetch(new Request(url));
  const res =
    typeof answer === "function" ? ((await (answer as any)(params)) as Response) : (answer as Response);
  const body = await res.text();
  return {
    status: res.status,
    body,
    html: body.match(/<html[^>]*>/)?.[0] ?? "",
    main: body.match(/<main[^>]*>/)?.[0] ?? "",
    output: body.match(/<output>([\s\S]*?)<\/output>/)?.[1] ?? "",
  };
}

describe("right-to-left locales", () => {
  test("an Arabic page renders <html dir=rtl>, the hook and the facade agree", async () => {
    const page = await visit("http://example.test/ar-EG");
    expect(page.status).toBe(200);
    expect(page.html).toBe('<html lang="ar-EG" dir="rtl">');
    expect(page.main).toContain('data-dir="rtl"');
    expect(page.main).toContain('data-server="rtl"');
    expect(page.body).toContain('"dir":"rtl"');
    expect(page.output).toBe(`مرحبا ${FSI}Ali${PDI}`);
  });

  test("an English page is unchanged", async () => {
    const page = await visit("http://example.test/");
    expect(page.html).toBe('<html lang="en-US" dir="ltr">');
    expect(page.main).toContain('data-dir="ltr"');
    expect(page.output).toBe("Hello Ali");
  });

  test("translation.directions opts a locale into right to left", async () => {
    const page = await visit("http://example.test/en-XA");
    expect(page.html).toBe('<html lang="en-XA" dir="rtl">');
    expect(page.main).toContain('data-dir="rtl"');
    expect(page.main).toContain('data-server="rtl"');
    expect(page.output).toBe(`Hello ${FSI}Ali${PDI}`);
  });

  test("Meta.htmlAttributes({ lang }) brings its own direction, and the hook follows it", async () => {
    const page = await visit("http://example.test/forced");
    expect(page.html).toBe('<html lang="he" dir="rtl">');
    expect(page.main).toContain('data-dir="rtl"');
    // The locale is still English: its strings are not isolated.
    expect(page.output).toBe("Hello Ali");
  });
});
