# Views and Layouts

A **view** is a plain React component that gemi renders for a URL. Views live under
`app/views/`, are the **default export** of their file, and are wired to a URL in a
`ViewRouter` — the file name has no relation to the route. Layouts wrap views (and
other layouts) to share chrome like navigation, sidebars, and the HTML shell.

Views render on the server first (SSR) and then hydrate on the client, so a view is
just React — no special base class, no framework component to extend. A content page
that needs no React in the browser can be declared `.static()` instead; see
[Static Views & Islands](./static-views-and-islands.md).

## Registering a view

View routes are declared in a `ViewRouter` subclass (typically
`app/http/routes/view.ts`). Each entry maps a path to `this.view("ComponentName")`,
where `"ComponentName"` is the path of the module under `app/views/` (without the
extension).

```typescript
import { ViewRouter } from "gemi/http";

export default class extends ViewRouter {
  routes = {
    "/": this.view("Home"),
    "/about": this.view("About"),
    "/pricing": this.view("Pricing"),
  };
}
```

`this.view("About")` resolves to `app/views/About.tsx`. The key (`"/about"`) is the
URL; the component name is independent of it. Nested folders work too —
`this.view("auth/SignIn")` maps to `app/views/auth/SignIn.tsx`.

> **Note:** Route paths support dynamic segments (`/:id`), optional segments
> (`/:id?`), catch-all segments (`/:path*`), and prefix-less group segments
> (`(group)/`). See [Routing](./routing.md) for the full path grammar.

## Server data binding

A view often needs data computed on the server before it renders. Pass a **second
argument** to `this.view(...)` — either an inline handler or a
`[Controller, "method"]` tuple — and whatever it returns becomes the view's props.

```typescript
// Inline handler
"/about": this.view("About", () => {
  return { title: "About us" };
}),

// Controller method
"/dashboard": this.view("Dashboard", [DashboardController, "index"]),
```

The handler receives the `HttpRequest` and may be async. Its return value is
serialized and handed to the component as props during SSR (and re-used on client
navigation). Read them in the component with the `ViewProps` type, keyed by the
**route path**:

```tsx
import type { ViewProps } from "gemi/client";

export default function About(props: ViewProps<"/about">) {
  return <h1>{props.title}</h1>;
}
```

`ViewProps<"/about">` infers the exact shape returned by the handler bound to
`"/about"`, so props stay type-safe end to end. If the route takes params, they are
available on the request inside the handler; the returned object is still what
reaches the component.

> **Note:** The handler here provides the view's **props**, computed once per
> request. It is not the same as client-side data fetching. For data the component
> fetches (and can refetch/mutate) over the API, use `useQuery`, and for priming
> that cache during SSR use the `Query` prefetch facade — both covered in
> [Data Fetching](./data-fetching.md).

### A page's status and headers

A page answers 200. A handler or middleware that knows the page is a "too many
requests" or a "temporarily unavailable" one names its status, and headers to
send with it, with `req.ctx().setStatus`. The route's own view still renders,
with the data the handler returns, in the app's layout:

```typescript
"/search": this.view("Search", async (req) => {
  const results = await searchIndex.query(req.search.get("q"));
  if (results.rebuilding) {
    req.ctx().setStatus(503, { "Retry-After": "120", "X-Robots-Tag": "noindex" });
    return { results: [], unavailable: true };
  }
  return { results: results.items, unavailable: false };
}),
```

The status reaches a page load and a client-side navigation's `.json` request
alike; the client router renders the view either way. The last call wins.

- The status is a 2xx, 4xx or 5xx. A 1xx, a redirect (use `Redirect`), 204 and
  205 throw a `TypeError`.
- A status that is not a 2xx is sent `Cache-Control: no-store`, on a static
  view too, unless the handler set a `Cache-Control` itself. The client
  router does not keep a prefetched 429 or 5xx page: the navigation asks again.
- The headers are set as `req.ctx().setHeaders` sets them, so one the app names
  replaces gemi's (a `Content-Security-Policy` replaces `route.view.csp`'s, a
  `Cache-Control` the default): only what is passed changes. The connection's
  and the body's framing (`Connection`, `Keep-Alive`, `Proxy-Connection`,
  `Transfer-Encoding`, `TE`, `Trailer`, `Upgrade`, `Content-Length`,
  `Content-Encoding`, `Content-Range`, `Content-Type`), `Set-Cookie` (use
  `req.ctx().setCookie`) and `Location` throw a `TypeError`, and nothing is set.
- A request that becomes the app's `404` view (a missing record, a 403 or 404
  refusal) answers that, whatever status the handler named.
- It is for view routes: an api route answers its status with its own
  `Response`, and `setStatus` there throws.

### SSR flow at a glance

1. A request hits a view route. gemi runs the matched layout/view handlers
   top-down, collecting each one's returned object.
2. The React tree (RootLayout → layouts → view) is rendered to HTML on the server
   with those objects as props.
3. The HTML — plus the serialized server data and any prefetched query data — is
   sent to the browser.
4. The client hydrates the same tree. Subsequent in-app navigations fetch just the
   new view's data as JSON instead of a full page load — and only for the segments
   that changed, see [layout handlers do not re-run on every
   navigation](#layout-handlers-do-not-re-run-on-every-navigation).

## Layouts

A layout is also a default-export React component, but it renders `children` and can
also carry its own server data. Declare one with `this.layout(viewPath, routes)` (or
`this.layout(viewPath, handler, routes)` to attach a data handler), and nest the
child routes inside it:

```typescript
export default class extends ViewRouter {
  routes = {
    "/": this.layout("PublicLayout", {
      "/": this.view("Home"),
      "/about": this.view("About"),
      "/pricing": this.view("Pricing"),
    }),
    "(app)/": this.layout("AppLayout", {
      "/dashboard": this.view("Dashboard"),
      "/inbox": this.view("Inbox"),
    }),
  };
}
```

Layouts nest arbitrarily — a `layout` can contain other `layout`s, and a nested
`ViewRouter` class can be mounted as a value to compose routers. At render time
gemi builds the tree from the outermost layout inward, so the active view ends up
wrapped by every layout on its branch.

The layout component receives `children` (the nested layout/view) plus any props
from its handler. Type them with `LayoutProps`, which is `PropsWithChildren` of the
handler's return shape:

```tsx
import type { ReactNode } from "react";

export default function PublicLayout(props: { children: ReactNode }) {
  return (
    <>
      <Header />
      <main>{props.children}</main>
      <Footer />
    </>
  );
}
```

A layout with a data handler reads its own props like a view:

```typescript
"/": this.layout("PublicLayout", () => {
  Meta.title("GEMI here");
  return { plan: "free" };
}, {
  "/": this.view("Home"),
}),
```

```tsx
import type { LayoutProps } from "gemi/client";

export default function PublicLayout(props: LayoutProps<"/">) {
  return <div data-plan={props.plan}>{props.children}</div>;
}
```

### Layout handlers do not re-run on every navigation

A layout handler runs when the client *enters* the layout, not on every navigation
underneath it. Moving between two routes inside the same layout sends only the
segments that actually changed, and the layout keeps the props it already has:

| Navigation | `PublicLayout` handler |
| --- | --- |
| `/about` → `/pricing` | skipped — same layout, same path |
| `/app/A/chat` → `/app/A/lists` | skipped |
| `/app/A/chat` → `/app/B/chat` | re-runs — `:orgId` changed |
| `/pricing` → `/auth/sign-in` → back | re-runs — the layout was left |
| any navigation that changes the query string | re-runs |

A full page load always runs every handler, so a refresh re-runs the layout too.

### Refresh a layout's data on navigation

A sidebar's unread count is out of date once the visitor has read something on
the page inside it. There are two ways to bring it up to date, and the layout stays
mounted with both.

**Read it with a query**, and ask for it again when the path changes. Only the
count is fetched, and the page does not wait for it. This is the one to reach for:

```tsx
import { useEffect, useRef, type ReactNode } from "react";
import { useInvalidate, useLocation, useQuery } from "gemi/client";

export default function Sidebar({ children }: { children: ReactNode }) {
  const { data: counts } = useQuery("/counts");
  const { pathname } = useLocation();
  const invalidate = useInvalidate();
  const last = useRef(pathname);

  useEffect(() => {
    if (last.current === pathname) return; // the first page has fresh counts
    last.current = pathname;
    invalidate("/counts");
  }, [pathname, invalidate]);

  return (
    <div>
      <nav>Inbox ({counts.unread})</nav>
      {children}
    </div>
  );
}
```

```typescript
"/app": this.layout("Sidebar", async () => {
  await Query.instant("/counts"); // in the first HTML
  return {};
}, { /* ... */ }),
```

If the count only changes when the visitor changes something, leave the effect
out: name the query in that mutation's
[`invalidates`](./data-fetching.md#saying-what-a-mutation-changes-invalidates).

**Run the handler every time** with `alwaysRun()`, when the layout takes the data
as props. Every navigation then waits for it:

```typescript
"/app/:orgId": this.layout("AppLayout", [AppController, "layout"], {
  "/chat": this.view("Chat"),
}).alwaysRun(),
```

Segments are skipped as a prefix, so `alwaysRun()` on a layout also re-runs every
layout and view nested inside it. To turn the whole mechanism off for an app, set
`view.partialRendering` to `false` in `app/config/route.ts`:

```typescript
export default defineRouteConfig({
  view: {
    rootRouter: RootViewRouter,
    root: createRoot(RootLayout),
    partialRendering: false,
  },
});
```

This makes layout handlers the wrong place for an access check. A handler that
redirects when there is no session stops running once the client is inside the
layout, and the header the client sends to say where it is is client-controlled.
**Guard with middleware** — middleware runs on every request, whole chain, before
any handler:

```typescript
"/app": this.layout("AppLayout", [AppController, "layout"], {
  "/chat": this.view("Chat"),
}).middleware(["auth"]),
```

Metadata follows the same rule. If a partially rendered navigation sets no
metadata at all, the response carries none and the page keeps the title and
description the skipped layout set.

### RootLayout

`RootLayout` is the single top-level layout that renders the `<html>` document. It
is passed to `init()` in your client entry (`app/client.tsx`) and wraps everything.
It is where you render the `<Head />` and `<body>`:

```tsx
import { Head } from "gemi/client";
import "./main.css";

export default function RootLayout(props: {
  children: React.ReactNode;
  locale: string;
}) {
  return (
    <html lang={props.locale} translate="no" suppressHydrationWarning>
      <Head />
      <body>{props.children}</body>
    </html>
  );
}
```

```tsx
// app/client.tsx
import { init } from "gemi/client";
import RootLayout from "./views/RootLayout";

init(RootLayout);
```

> **Gotcha:** `RootLayout` receives `locale` (the active locale, see [i18n](./i18n.md)),
> `htmlAttributes` (`{ lang, dir }`, see [below](#html-lang-dir-canonical-and-alternates))
> and `children`; type it with `RootLayoutProps` from `gemi/client`. Keep `translate="no"` on `<html>` — gemi does its own i18n, and a
> browser translator that rewrites text before hydration causes a React hydration
> mismatch that drops the server-injected styles.

### Theme: `useTheme` and the theme cookie

gemi renders a small inline script before the body that puts the visitor's
theme on `<html>` (the `light` or `dark` class, and `color-scheme`) before
first paint. `useTheme()` reads and changes it:

```tsx
import { useTheme } from "gemi/client";

function ThemeSwitch() {
  const { theme, resolved, setTheme } = useTheme();
  // theme: "light" | "dark" | "system" — the visitor's choice
  // resolved: "light" | "dark", or null while "system" is not known yet
  // (on the server, and in the first client render)
  return <button onClick={() => setTheme(resolved === "dark" ? "light" : "dark")}>{theme}</button>;
}
```

`setTheme` stores the choice in a cookie (`theme` by default, one year,
`SameSite=Lax`). The server reads it, so `useTheme()` renders the same theme on
the server as in the browser, and a middleware or handler can set the cookie
(say, from the account's setting) to choose for the visitor. A choice an older
gemi stored in `localStorage` is still honoured.

gemi only touches the `light`/`dark` classes when it has a theme to apply: a
stored choice or the configured default. With neither, `<html>` keeps whatever
class the app rendered. Configure it on the view router in `app/config/route.ts`:

```typescript
export default defineRouteConfig({
  view: {
    rootRouter: RootViewRouter,
    root: createRoot(RootLayout),
    theme: {
      default: "system", // for visitors who have not chosen; unset = leave <html> alone
      cookie: "theme", // the cookie the choice lives in
    },
  },
});
```

`theme: false` drops the script (an app that runs its own theme, or a
`route.domains` group whose pages keep their own look), and the `"no-theme"`
middleware directive drops it from one router or route, such as a preview
framed inside the app. Static views never carry it.

To render the class on the server too, read `resolved` in `RootLayout` (it is
inside the theme provider) and keep `suppressHydrationWarning` on `<html>`,
since the script may change the class before hydration:

```tsx
const { resolved } = useTheme();
return <html className={resolved ?? undefined} suppressHydrationWarning>…</html>;
```

## Page metadata: `Head` and the `Meta` facade

Render `<Head />` once, inside `RootLayout`. It emits `<title>`, the description
meta tag, viewport, and Open Graph tags from the request's metadata. You set that
metadata **on the server** with the `Meta` facade from `gemi/facades`, usually
inside a view or layout handler:

```typescript
import { Meta } from "gemi/facades";

"/": this.view("Home", () => {
  Meta.title("GEMI — Home");
  Meta.description("The in-house full-stack TypeScript framework.");
  Meta.openGraph({
    title: "GEMI",
    image: "/.og",
    type: "image/svg+xml",
    url: "https://gemiapp.com",
    imageWidth: 600,
    imageHeight: 400,
  });
}),
```

`Meta.openGraph` renders `og:title`, `og:type`, `og:url`, `og:description` and
`twitter:card`. `image` is optional: `og:image` (and `twitter:image`, unless you pass
`twitterImage`) is rendered only when it is set, and a path is prefixed with the app
origin. `twitter:card` is `summary_large_image` when the page has an image
(`twitterImage ?? image`) and `summary` otherwise; pass `twitterCard` to choose it.

A few tags are rendered only when you pass them: `siteName` (`og:site_name`),
`twitterTitle` (`twitter:title`) and `twitterDescription` (`twitter:description`).
The Twitter ones don't follow `title` and `description`; pass them when you want
them. `twitter:image:alt`, `twitter:image:width` and `twitter:image:height` follow
`imageAlt`, `imageWidth` and `imageHeight` unless you pass `twitterImageAlt`,
`twitterImageWidth` or `twitterImageHeight`; pass `null` to leave one out:

```typescript
Meta.openGraph({
  title: product.name,
  description: product.summary,
  type: "website",
  url: `https://shop.example.com/p/${product.slug}`,
  siteName: shop.name,
  twitterTitle: product.name,
  twitterDescription: product.summary,
  image: product.imageUrl,
  imageAlt: product.name,
  twitterImageAlt: null, // only twitter:image, no twitter:image:alt
});
```

`Meta.title`, `Meta.description`, and `Meta.openGraph` populate what `<Head />`
renders on the server; the client keeps `document.title` and the description tag in
sync on navigation. You can also pass extra elements as `children` to `<Head>` if a
page needs custom tags.

> **Note:** `Meta` is a server-side facade (like `Auth`, `Cookie`, `Redirect`). Call
> it from route/controller handlers, not from React components. See the facades
> reference for the full list.

### The app's default title and metadata

A view whose handlers set no title (a view with no handler, a redirect page, a
handler that never calls `Meta.title`) is titled "Gemi App". Set the app's own
default with `meta` in the `view` config of `app/config/route.ts`:

```typescript
// app/config/route.ts
export default defineRouteConfig({
  // ...
  view: {
    rootRouter: RootViewRouter,
    root: createRoot(RootLayout),
    meta: {
      title: "Acme",
      description: "Acme makes things.",
      openGraph: { image: "/og-cover.jpg" }, // optional
    },
  },
});
```

It fills each of `title`, `description` and `openGraph` that no handler set,
field by field: a handler that calls only `Meta.title` keeps its title and gets
the default description and Open Graph tags. A handler's `Meta.openGraph`
replaces the default's Open Graph tags as a whole. Every `openGraph` field is
optional here: `title` and `description` follow the page's own, `type` is
`"website"`, and `og:url` is only rendered when you pass `url`.

`meta` can also be a function of the request, which runs after the handlers
(only when one of the three fields is still unset), so it can read the locale
or the path:

```typescript
meta: (req: HttpRequest) => ({
  title: Lang.locale().startsWith("tr") ? "Acme Türkiye" : "Acme",
}),
```

It applies to [the 404 view](./routing.md#the-404-view) too, for whatever
`onNotFound` leaves unset. A [`route.domains`](./domains.md) group's `view`
inherits the root `meta` or sets its own, which replaces it. Without `meta`,
nothing changes.

### `<html lang>`, `dir`, canonical and alternates

A layout (the root one, or a static view's `layout`) receives `htmlAttributes`:
by default the request's locale as `lang`, and the direction that language is
written in as `dir`. Spread it onto `<html>`:

```tsx
import { Head, type RootLayoutProps } from "gemi/client";

export default function RootLayout(props: RootLayoutProps) {
  return (
    <html {...props.htmlAttributes} translate="no" suppressHydrationWarning>
      <Head />
      <body>{props.children}</body>
    </html>
  );
}
```

When a page's language is its content's rather than the visitor's (a user's
published site, an article in another language), set it from the handler.
`Meta.canonical` and `Meta.alternates` add the matching `<link>`s, which
`<Head />` renders:

```typescript
Meta.htmlAttributes({ lang: site.language }); // dir follows lang unless given
Meta.canonical("https://acme.example.com/about");
Meta.alternates([
  { hrefLang: "tr", href: "https://acme.example.com/tr/hakkinda" },
  { hrefLang: "x-default", href: "https://acme.example.com/about" },
]);
```

An alternate with a `type` and no `hrefLang` links the page in another format,
rendered without `hreflang`:

```typescript
Meta.alternates([
  { hrefLang: "tr", href: "https://acme.example.com/tr/hakkinda" },
  { type: "text/markdown", href: "https://acme.example.com/about.md" },
]);
// <link rel="alternate" href="https://acme.example.com/about.md" type="text/markdown">
```

On a client-side navigation the `<html>` attributes and these links follow the
new page. For right-to-left locales, the `useDirection()` hook and logical CSS,
see [Right-to-left languages](./i18n.md#right-to-left-languages).

### Robots

`Meta.robots` sets the response's `<meta name="robots">`, which `<Head />`
renders, for a page that is reached by a link but must not be indexed (a
share link, a preview). Crawlers that read headers only need the
`X-Robots-Tag` header as well:

```typescript
Meta.robots("noindex, nofollow");
req.ctx().setHeaders("X-Robots-Tag", "noindex, nofollow");
```

The last call wins. On a client-side navigation the tag follows the new page:
a page that sets none gets none. A `<meta name="robots">` your layout renders
itself is not touched.

### Other meta tags

`Meta.tags` adds `<meta name content>` or `<meta property content>` tags to the
response, which `<Head />` renders. Use it for tags whose value depends on the
request, such as a per-site verification token that a static layout can't know:

```typescript
Meta.tags([
  { name: "google-site-verification", content: site.googleVerification },
  { name: "msvalidate.01", content: site.bingVerification },
  { property: "fb:app_id", content: "1234567890" },
]);
```

Calls add up, so a layout handler and its page handler can both add tags. Each
tag has either `name` or `property`, and a string `content` (a `TypeError` otherwise). On a client-side
navigation the tags follow the new page: a page that adds none gets none. A tag
your layout renders itself is not touched. A partially rendered response whose
handlers set no metadata at all leaves the tags as they are, but one that sets
any metadata replaces them with its own, so a tag a skipped layout added is
dropped in the browser (crawlers read the full server render, which has it).
Tags already rendered from other APIs (`description`, `robots`, Open Graph) have
their own calls; don't add them here too.

### Translation

`<Head />` renders `<meta name="google" content="notranslate">` on every page,
so Chrome doesn't offer to translate it and Google Search doesn't offer
"Translate this page". gemi apps do their own i18n, and a translator that
rewrites the page before React hydrates causes a hydration mismatch (see the
`RootLayout` gotcha above).

Public content that visitors may want to read in their own language (a
storefront, a published site) can allow it. For every view of a
[`route.domains`](./domains.md) group, set `translate` on its `view`:

```typescript
// app/config/route.ts
domains: {
  root: "example.com",
  groups: [
    {
      subdomain: ":shop",
      view: { rootRouter: ShopViewRouter, translate: true },
    },
  ],
},
```

or per response, from a handler:

```typescript
import { Meta } from "gemi/facades";

"/p/:slug": this.view("site/Page", async (req) => {
  Meta.translate(); // or Meta.translate(false) to keep the tag where `translate: true` dropped it
  return { page: await loadPage(req) };
}).static({ layout: "site/SiteLayout" }),
```

`<Head />` then leaves the tag out. A group inherits the root's `translate`
or sets its own, and a handler's `Meta.translate(allow)` wins over both.
Without either, nothing changes.

- The tag is not the only switch: a `translate="no"` on `<html>` (as in the
  `RootLayout` above) still blocks translation. Leave it off the layout of
  pages that allow it, e.g. a static view's own `layout`.
- Prefer it on [static views](./static-views-and-islands.md), which never
  hydrate as a whole (an island still can). On a hydrated page, a translated
  page can fail to hydrate.
- On a client-side navigation the tag follows the new page.

### Fonts

`Meta.fonts` declares the response's `@font-face` rules and preloads, which
`<Head />` renders. See [Fonts](./static-views-and-islands.md#fonts).

```typescript
Meta.fonts([{ family: "Acme Sans", src: "/fonts/acme.woff2", weight: "100 900", preload: true }]);
```

### Viewport and theme colour

`<Head />` renders one `<meta name="viewport" content="width=device-width, initial-scale=1">`.
Its `viewport` prop adds keys to it, and `themeColor` renders
`<meta name="theme-color">` tags, one per entry:

```tsx
<Head
  viewport={{ fit: "cover", interactiveWidget: "resizes-content" }}
  themeColor={[
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0a0a0a" },
  ]}
/>
// <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
// <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
// <meta name="theme-color" content="#0a0a0a" media="(prefers-color-scheme: dark)">
```

- `viewport.fit` is `viewport-fit`. Without `"cover"`, every
  `env(safe-area-inset-*)` is `0px` on a phone with a notch, so a fixed header
  or bottom bar can't pad itself away from it.
- `viewport.interactiveWidget` is `interactive-widget`: what the on-screen
  keyboard resizes.
- `themeColor` takes one colour (`themeColor="#ffffff"`, no `media`) or a list.
- There is no way to set `maximum-scale` or `user-scalable`, so pinch zoom
  stays allowed. Use these props rather than a second viewport meta in
  `children`: with two, browsers differ in which one wins.

## Content Security Policy: nonces

A hydrated page carries inline scripts: the page data (`window.__GEMI_DATA__`),
the theme script, query results and dictionaries streamed in as they resolve,
and React's own streaming scripts. gemi puts a per-request nonce on every one
of them, and on the inline `<style>`s it renders, so a strict policy works
without `'unsafe-inline'`.

The quickest way is to let gemi send one. In `app/config/route.ts`:

```typescript
export default defineRouteConfig({
  view: {
    rootRouter: RootViewRouter,
    root: createRoot(RootLayout),
    csp: true, // or { reportOnly: true, reportUri: "/csp-reports" }
  },
});
```

Every document of these views then gets:

```
Content-Security-Policy: script-src 'nonce-…' 'strict-dynamic' 'self' https: 'unsafe-inline'; object-src 'none'; base-uri 'self'
```

`'self' https: 'unsafe-inline'` are fallbacks for browsers without CSP level 3.
A browser that supports `'strict-dynamic'` ignores `'self'` and `https:`, and
one that supports nonces ignores `'unsafe-inline'`, so a current browser
enforces only the nonce while an older one gets a looser policy instead of a
broken page.

`'strict-dynamic'` hands the nonce's trust to what the trusted scripts load,
so the client entry, route chunks and islands need no allowlist, even from a
CDN asset base. The policy leaves styles, images, fonts and connections alone.
`reportOnly: true` sends it as `Content-Security-Policy-Report-Only`, for
trying it on a live app first; `reportUri` adds a `report-uri`. A
`route.domains` group's `view` inherits `csp` or sets its own.

To send a policy of your own, build it from `cspNonce()` (from `gemi/http`, or
`req.cspNonce()`) in a middleware. A policy the app set wins over `csp`:

```typescript
import { cspNonce, Middleware } from "gemi/http";

export class CspMiddleware extends Middleware {
  run() {
    this.req.ctx().setHeaders(
      "Content-Security-Policy",
      `script-src 'nonce-${cspNonce()}' 'strict-dynamic'; object-src 'none'; base-uri 'self'; connect-src 'self'`,
    );
  }
}
```

The nonce is fresh for every request and the same everywhere in one request,
`global` middleware included. `cspNonce()` throws outside a request.

An inline script of your own needs the nonce too. `useCspNonce()` (from
`gemi/client`) gives it to a component:

```tsx
import { useCspNonce } from "gemi/client";

function Analytics() {
  const nonce = useCspNonce();
  return (
    <script
      nonce={nonce}
      // The browser hides the attribute's value once the page loads.
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: "window.dataLayer = window.dataLayer || [];" }}
    />
  );
}
```

**Caching.** A nonce is only worth something while nobody else has seen it, so
a response that carries one is never handed to a shared cache: gemi lowers a
`public` or `s-maxage` `Cache-Control` to `private`, as it does for a page that
sets cookies. A hydrated page already sets `session_id` and `csrf_token`, so
this changes nothing there.

**Static views** (`.static()`) are one body for every visitor, meant for a CDN,
so they carry no nonce. With `csp`, their policy allows gemi's own inline
scripts (the island loader or navigation runtime, and the document `script`)
by hash instead, and the page stays cacheable. Inline scripts of your own on a
static page need a policy of your own that allows them by hash. A static
view's request that calls `cspNonce()` (a `global` middleware that builds a
header for every request, say) is sent `private`; development logs a warning.

gemi's chunk-reload stub (the module answered for a chunk that is gone after a
deploy) is a script file, not an inline one, so it needs nothing. The
development error page and the production `500` page are sent without a
policy.

## Breadcrumbs: `useBreadcrumbs`

Every view/layout handler can return a `breadcrumb` string; gemi records it against
the current path. The `useBreadcrumbs` hook returns the trail for the active route as
an array of `{ label, href }`, ordered from the outermost matched segment inward:

```tsx
import { useBreadcrumbs, Link } from "gemi/client";

function Breadcrumbs() {
  const breadcrumbs = useBreadcrumbs();
  return (
    <nav aria-label="Breadcrumb">
      {breadcrumbs.map((crumb) => (
        <Link key={crumb.href} href={crumb.href as never}>
          {crumb.label}
        </Link>
      ))}
    </nav>
  );
}
```

Set the label from a handler by returning it as `breadcrumb`:

```typescript
"/settings": this.view("Settings", () => {
  return { breadcrumb: "Settings" };
}),
```

Entries with an empty label are filtered out, so a route contributes a crumb only
when its handler supplies one.

## Related

- [Routing](./routing.md) — path grammar, route groups, middleware.
- [Data Fetching](./data-fetching.md) — `useQuery`, prefetching, mutations.
- [Navigation](./navigation.md) — `Link`, `useNavigate`, redirects.
- [Controllers](./controllers.md) — binding controller methods to routes.
- [i18n](./i18n.md) — locales and translation.
- [Static Views & Islands](./static-views-and-islands.md) — views sent without the client runtime, and React islands for their interactive parts.
