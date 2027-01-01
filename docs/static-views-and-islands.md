# Static Views & Islands

A gemi view renders on the server and then hydrates: the browser downloads React, the
client router and the view's code, and takes the page over. That's what an
application page needs. A content page (a landing page, a published site, a
help article) mostly doesn't: everything on it is already in the HTML.

A **static view** is rendered on the server exactly like any other view and sent
**without the client runtime**: no router, no view code, no hydration of the page.
Its interactive parts, such as a phone menu or a form that submits without a
reload, are **islands**: ordinary React components that hydrate on their own,
like Astro's. A static page with no islands ships **no JavaScript at all**.

## Declaring a static view

Call `.static()` on the route:

```typescript
import { ViewRouter } from "gemi/http";

export default class extends ViewRouter {
  routes = {
    "/": this.view("Home"),
    "/p/:slug": this.view("site/Page", async (req) => {
      const page = await Page.findUniqueOrThrow({ where: { slug: req.params.slug } });
      return { page };
    }).static({ layout: "site/SiteLayout" }),
  };
}
```

Everything on the server works as it does for any view:

- the handler, middleware, redirects, feature gates and status codes;
- `Query.prefetch`, `useQuery` reads, `useDictionary` and `useRouteData`;
- `Head` and the `Meta` facade (title, description, Open Graph, canonical and
  alternates, [fonts](#fonts), [translation](./views-and-layouts.md#translation));
- the app's `404` view: a missing record (`findUniqueOrThrow`) or a closed
  feature gate renders the normal, hydrated 404 page, unless the views set a
  static `notFound` page of their own ([A static not-found page of its
  own](./routing.md#a-static-not-found-page-of-its-own)).

What changes is the document. gemi waits for the whole tree to settle (no
streaming, every `Suspense` boundary resolved) and sends it without:

- the client entry module and its `modulepreload`s;
- the `__GEMI_DATA__` hydration payload and `window.loaders`;
- the theme script, and the query and dictionary payload scripts;
- React's streaming scripts (`$RC` and the hidden segments).

The response is one body for every visitor, so it doesn't vary on `User-Agent`.

The handler's output reaches the browser only as the markup the view renders. A
static route doesn't answer the `.json` navigation request (it returns `404`), so
a handler can return a whole record and the page can show only part of it.

### What doesn't run

The page itself never hydrates, so event handlers, effects, state updates and
refs in the view never run in the browser (islands are the exception, below).
Hooks that only act in the browser (`useNavigate`, mutations) do nothing on a
static page. `Link` renders a plain `<a>`, and following it is a normal page
load. Forms work the way HTML forms do: a `<form method="post">` posts, and the
server answers (for example, a `303` back to the page). An island can enhance
that.

A client-side navigation from a hydrated page to a static route (a `Link` or
`useNavigate`) becomes a full page load. The client router can't render a page
that has no client code.

### Its own layout and stylesheet

`layout` is a view path, a file under `app/views` like any view, whose default
export renders the whole document in place of `RootLayout`:

```tsx
// app/views/site/SiteLayout.tsx
import { Head } from "gemi/client";
import "./site.css";

export default function SiteLayout(props: { children: React.ReactNode; locale: string }) {
  return (
    <html lang={props.locale || "en"}>
      <Head />
      <body>{props.children}</body>
    </html>
  );
}
```

With a `layout`, the page's CSS is what that layout and the route's views import
(their whole static import graph), and **none of the app's stylesheet**. A site
whose pages need a few kilobytes of CSS doesn't inline the application's whole
Tailwind build. Without `layout`, the page renders inside `RootLayout` with the
app's stylesheet, as a hydrated view does.

### Fonts

A page that uses its own fonts (self-hosted, or files uploaded to storage)
declares them from the handler with `Meta.fonts`. `<Head />` renders an
`@font-face` rule for each, and a `<link rel="preload" as="font" crossorigin>`
for each one marked `preload`, so every page preloads only the files it uses:

```typescript
import { Meta } from "gemi/facades";

"/p/:slug": this.view("site/Page", async (req) => {
  const page = await Page.findUniqueOrThrow({ where: { slug: req.params.slug } });
  Meta.fonts([
    // A variable font: one file for every weight. Used above the fold, so preloaded.
    { family: "Acme Sans", src: "/storage/fonts/acme.woff2", weight: "100 900", preload: true },
    { family: "Acme Sans", src: "/storage/fonts/acme-italic.woff2", weight: "100 900", style: "italic" },
    // Fallback formats, the preferred one first.
    { family: "Acme Serif", src: [{ url: "/storage/fonts/serif.woff2" }, { url: "/storage/fonts/serif.ttf" }] },
  ]);
  return { page };
}).static({ layout: "site/SiteLayout" }),
```

Then use the family in CSS (`font-family: "Acme Sans", sans-serif`).

- `src` is a url, or a list of `{ url, format? }` with the preferred file first.
  The format comes from the extension (`.woff2`, `.woff`, `.ttf`, `.otf`) when
  left out; a url without one (a signed storage url) can name it.
- `weight`, `style`, `stretch`, `unicodeRange` and `display` are the
  `@font-face` descriptors. `display` defaults to `"swap"`.
- `preload` preloads the first file, with the matching `type` (`font/woff2`)
  and `crossorigin`, which fonts always need. Preload only what the page shows
  before scrolling: a preloaded file nobody uses is a wasted download.
- Family names and urls are CSS-escaped, so a user-supplied name can't break
  out of the rule or the `<style>`. The descriptors only accept CSS keywords,
  numbers and percentages; anything else throws a `TypeError` from
  `Meta.fonts`, so validate user-supplied values first.
- Calls add up: a layout's handler and the page's can both declare fonts. The
  same font declared twice is rendered once, and each file preloaded once.

`Meta.fonts` works the same on hydrated views. On a client-side navigation the
new page's `@font-face` rules are added (without preloads) and the earlier
ones are kept.

### Cookies and caching

A static page is one body for every visitor, so a CDN can cache it. For that,
gemi sets none of its own cookies on it: no `session_id`, no `csrf_token` and no
`i18n-locale` (a static page's locale comes from its url). A first-time visitor
gets a response with no `Set-Cookie` at all. Cookies the handler or a middleware
sets (`Cookie.set`, `req.ctx().setCookie`) are still sent.

`cacheControl` sets the page's `Cache-Control`:

```typescript
"/p/:slug": this.view("site/Page", loadPage).static({
  layout: "site/SiteLayout",
  cacheControl: "public, max-age=60, s-maxage=600, stale-while-revalidate=86400",
}),
```

Without it gemi sends no `Cache-Control`, and the cache in front decides. Only
the rendered page gets the header, not a redirect, an error or the 404 a missing
record turns the request into. A `Cache-Control` the handler sets itself wins.
A page that sets a cookie is sent `private, no-store` instead, whatever
`cacheControl` says, so a shared cache never stores one visitor's cookie and
hands it to the next. A cookie a `global` middleware sets is left off a page
whose `Cache-Control` is `public` (or has `s-maxage`).

A hydrated view (not `.static()`) always sets `session_id` and `csrf_token`, so
`cache:public` on one is sent as `private` with its `max-age` kept and
`s-maxage` dropped (see [`cache`](./middleware.md#cache--cachemiddleware)).
Static views are the pages a shared cache can store.

The data of the queries islands read is part of the page too (see
[Data the handler prefetched](#data-the-handler-prefetched)). A page whose
islands read a query that differs per visitor must not be cached publicly.

Two options bring a hydrated view's cookies back, for pages that are not meant
to be cached:

- `session: true` mints `session_id` for a visitor who has none. Feature flags
  that roll out by percentage to anonymous visitors bucket on it; without it a
  first-time visitor has no bucketing subject on a static page.
- `csrf: true` sets `csrf_token`. You need it only when a form on the page posts
  to a same-origin route behind `CSRFMiddleware`.

A form that posts to an api route with its own protection (a honeypot, a token
in the body, an `Origin` check), often on another origin, needs neither. For a
cross-origin form, configure CORS on the api route.

## Islands

An island is a React component, written like any other, that you mark as an
island where you use it:

```tsx
// app/views/site/components/NavMenu.tsx: an ordinary component
import { useState } from "react";

export default function NavMenu(props: { links: { href: string; label: string }[] }) {
  const [open, setOpen] = useState(false);
  return (
    <nav>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        Menu
      </button>
      <ul hidden={!open}>
        {props.links.map((link) => (
          <li key={link.href}>
            <a href={link.href}>{link.label}</a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
```

```tsx
// app/views/site/components/islands.ts
import { island } from "gemi/client";

export const NavMenu = island(() => import("./NavMenu"));
export const ContactForm = island(() => import("./ContactForm"), {
  export: "ContactForm",
  load: "visible",
});
```

Use `NavMenu` like the component it wraps (it has the same props). What it does
depends on the page:

- **In a static view**, gemi server-renders the component inside a marker,
  `<gemi-island data-island="0" data-props="…" style="display:contents">…</gemi-island>`,
  with its props serialised into `data-props`. The document then gets a small
  inline loader that, on the island's `load` trigger, imports the island's chunk
  (the component, React and `react-dom/client`) and calls `hydrateRoot` on the
  marker. **Only islands that rendered are loaded**, so a page without islands
  gets no script at all. React is one chunk that every island on the page
  shares, fetched once.
- **In a hydrated view**, it is the component itself, rendered in place with the
  page's context. Nothing extra is loaded. The same component library works in
  both kinds of page, with one implementation per component.

### The loader argument

Write it exactly as `() => import("./path")`, as the first argument of an
`island(` call. gemi's Vite plugin finds that call, imports the module
statically for the server (and for hydrated views), and builds it as a client
entry of its own (`path?gemi-island`) for static pages. Any file can be an
island: there's no naming convention. One module can back several islands, for
example through `export`.

### Props

Props cross from the server to the browser as JSON, so they must be **plain
data**: strings, finite numbers, booleans, `null`, arrays and plain objects. In
dev, a function, a class instance (a `Date`, a `Map`), a `Symbol`, a `BigInt`,
`NaN` or a React element in an island's props fails the render with an error
that names the prop. Everything in them is visible in the page source.

### Children

`children` are rendered on the server, as static HTML, and passed through:

```tsx
<ContactForm endpoint="/contact">
  <p>We answer within a day.</p>
</ContactForm>
```

They belong to the page: gemi renders them in the page's tree, **with the
page's context** (router, i18n, your own providers), and moves the HTML into
the island. The component receives them as a `<gemi-slot style="display:contents">`
element holding that HTML, on the server and in the browser alike, so hydration
leaves it alone. Children are static: they don't re-render, and their own event
handlers don't run. An island inside them is an island of its own and hydrates
separately.

Render `children` at most once. The island may move the slot (say, from a row
into a `<dialog>` when a menu opens); React recreates it from the same HTML.
Because the slot is an element of its own, child-combinator CSS such as
`nav > a` (or Tailwind's `[&>a]`) doesn't reach the children through it:
target them with a descendant selector or style them directly.

### Context

On a static page each island is its **own React root**. Context from the page
(a theme, gemi's router provider, your own) doesn't reach the island's
component, on the server or in the browser (its `children` do, see above), so
pass what it needs as props: data, URLs. An island that needs a
provider of its own renders it itself; make a small component that wraps the
real one in its providers and declare that as the island. In a hydrated view
the island is an ordinary component and sees the page's context as usual.

The page's **locale and time zone** are the exception: an island gets them, so
[`useDictionary`](./i18n.md#usedictionary) and
[`useFormatter`](./i18n.md#formatting-dates-and-numbers) work inside it, in
the page's locale. That covers strings whose params only exist in the browser:

```tsx
// app/views/shop/components/VatLines.tsx: an island
import { useDictionary } from "gemi/client";
import { cartDict } from "./cart.dict";

export default function VatLines() {
  const t = useDictionary(cartDict);
  const rates = useCartRates(); // read from localStorage
  return rates.map((rate) => <p key={rate}>{t("rate", { rate })}</p>);
}
```

- On the server, the island renders in the page's resolved locale: the URL's,
  or on a `localeRouting: "off"` group the one
  [`view.detectLocale`](./i18n.md#picking-the-locale-of-a-group-out-of-locale-routing)
  or middleware (`Lang.setLocale(locale, { cookie: false })`) picked.
- The dictionaries islands read, in that locale only, go in the document next
  to the island table:
  `<script type="application/json" id="gemi-island-i18n">{"currentLocale":"tr-TR","defaultLocale":"en-US","timeZone":"Europe/Istanbul","dictionaries":[["<dictionary id>","tr-TR",{"rate":"KDV (%{{rate}})"}]]}</script>`.
  The island hydrates from it synchronously, with **no request for the
  strings**, and `t("rate", { rate })` re-renders with new params as its state
  changes. Only dictionaries an island read during the server render are in
  it (with all their keys, in the page's locale). In an app with a locale
  configured, every page with islands carries the locale and zone even when
  no island read them, so an island that first calls `useDictionary` after a
  click still renders in the page's locale (its dictionary is then loaded in
  that locale). In an app without one, a page whose islands read no zone or
  dictionary gets no such script.
- It is a JSON block, not a script, so a Content Security Policy needs nothing
  new for it. Its strings are visible in the page source, like the island's
  props.
- An island inside a [`data-gemi-persist`](#opting-a-link-or-an-element-out)
  element keeps its root across a navigation, and so the locale it hydrated
  with, even when the next page is in another locale.
- `useLocale` and gemi's other providers still don't reach an island:
  changing the locale is the page's job (a link to the other locale's URL).

An island rendered inside another island's own render is just a component of
that root.

### Data the handler prefetched

An island's `useQuery` reads the queries the view handler prefetched with
[`Query.prefetch` or `Query.instant`](./data-fetching.md). The island renders
the data on the server, the document carries it, and the island hydrates with
it, with **no request** for it:

```tsx
// app/http/routes/web.ts
"/blog": this.view("site/Blog", () => {
  Query.prefetch("/posts", { search: { limit: 5 } });
  return {};
}).static({ layout: "site/SiteLayout" }),

// app/views/site/components/LatestPosts.tsx: an island
import { useQuery } from "gemi/client";

export default function LatestPosts() {
  const { data } = useQuery("/posts", { search: { limit: 5 } });
  return data.map((post) => <PostCard key={post.id} post={post} />);
}
```

- The island joins the handler's request for the query, finished or still in
  flight. It never starts one of its own on the server.
- Only the prefetched queries an island read during the server render go in
  the document, next to the island table:
  `<script type="application/json" id="gemi-island-queries">{"/posts":{"limit=5":[…]}}</script>`.
  It is keyed by path and search, as a hydrated view's payload is. A query
  the handler prefetched but no island read is not in it, and a page whose
  islands read no prefetched query (or a page without islands) gets no such
  block.
- In the browser the islands of a page share one query cache, seeded from that
  block before they hydrate. After hydration the usual rules apply:
  `staleTime`, `refetch`, `mutate` and invalidations by `useMutation` within
  the islands.
- A query the handler did not prefetch (another path, or the same path with
  other `search` or `params`) is not fetched on the server: the island
  renders it without data and fetches it after hydration, and in development
  gemi logs a hint to prefetch it. With `suspense` (the default) that makes
  React re-render the island in the browser; prefetch the query, or read it
  with `suspense: false` to render a loading state on both sides.
- A prefetch that failed is not shipped; the island fetches the query in the
  browser and handles the error there.
- `useParams` inside an island does not see the page's route params; pass
  `params` to `useQuery` explicitly.
- The data is in the page source, like the island's props. A static page is
  one body for every visitor: when a prefetched query depends on the visitor
  (a cart, a signed-in user), don't let a shared cache store the page (no
  public `cacheControl`, see [Cookies and caching](#cookies-and-caching)).

### Options

| Option | Default | |
|---|---|---|
| `load` | `"eager"` | When the island hydrates. `"eager"`: as soon as the page has parsed, with `modulepreload`s for its chunks in the head. `"idle"`: on `requestIdleCallback`. `"visible"`: when the island's content first scrolls into view (the marker has no box of its own, so its child elements are observed). Lazy islands aren't preloaded. |
| `export` | `"default"` | Which export of the module is the component. |
| `preloadDynamic` | `false` | Also `modulepreload` the chunks the island's code loads with `import()`, so a lazy piece it needs right after hydrating arrives with it instead of one round trip later. See below. |

#### Preloading an island's lazy chunks

An island can keep a heavy piece out of its own chunk with a dynamic
`import()` and load it after hydrating. That keeps the piece out of every
hydrated view that renders the island inline, but on a static page the browser
only discovers the chunk once the island's code has run: one more round trip
before the island is fully working. `preloadDynamic: true` announces those
chunks up front, on the static pages that render the island:

```tsx
export const Motion = island(() => import("./MotionRuntime"), { preloadDynamic: true });

// MotionRuntime.tsx
useEffect(() => {
  import("./motionPlayback").then(({ play }) => play(ref.current));
}, []);
```

The head then gets a `modulepreload` for each chunk the island's static code
(the module and what it imports) loads with `import()`, along with each
chunk's own static imports. It goes one level deep: what those chunks import
lazily stays lazy. Dynamic imports inside `node_modules` (a library's own lazy
pieces) are left out. It applies to `"eager"` islands only, since a lazy
island announces nothing up front, and changes nothing in hydrated views or in
dev.

### Embedding in a sandboxed frame

A static view can run inside a sandboxed frame on another site, as a widget: an `<iframe sandbox="allow-scripts">` without `allow-same-origin`, or a frame inside a document sent with `Content-Security-Policy: sandbox`. The sandbox carries down to nested frames, so the view's own frame has an opaque origin too. The browser then loads the view's islands, their chunks and its fonts as cross-origin CORS requests with `Origin: null`, and without `Access-Control-Allow-Origin` on them the page stays server-rendered only.

Set `assetCors: true` on the views that are embedded, the root `view` or a [`route.domains` group's](./domains.md#static-files-on-a-groups-hosts) `view`:

```typescript
// app/config/route.ts
domains: {
  root: "example.com",
  groups: [
    { subdomain: "widgets", view: { rootRouter: WidgetViewRouter, assetCors: true } },
  ],
},
```

- On those hosts, `gemi start` sends `Access-Control-Allow-Origin: *` with the build's files under `/assets` (and with files from `GEMI_ASSET_FALLBACK_URL`). Never with a route, a document, view data or a `public/` file, and never with `Access-Control-Allow-Credentials`.
- It is off by default. The files are public, immutable and carry no credentials, so `*` is safe for a public app, but it lets script on any website read the client bundle, which matters for an app on a private network. Turn it on only for the hosts that are embedded.
- In `gemi dev`, the scripts gemi serves itself (`/refresh.js`, the dev entry) always allow any origin: they are fixed snippets with nothing of the app in them. Vite serves the rest; allow them with `vite: { server: { cors: true } }` in `gemi.config.ts`.
- With an [`assetBase`](./configuration.md) on a CDN, the CDN has to send the header.
- The widget's api calls come from `Origin: null` as well. Give those routes a [CORS policy](./routing.md#cors-for-api-routes) and authenticate them with a signed token, not cookies: see [`Origin: null` and sandboxed frames](./routing.md#origin-null-and-sandboxed-frames).

### Content Security Policy

The loader is an inline module script whose text is the same on every page. The
page's island table travels separately, in a `<script type="application/json">`,
which CSP doesn't treat as script. A strict policy can therefore allow the
loader by hash:

```typescript
import { ISLAND_LOADER_CSP_HASH } from "gemi/services";

// e.g. in a middleware
headers.set("Content-Security-Policy", `script-src 'self' ${ISLAND_LOADER_CSP_HASH}`);
```

Island chunks are then ordinary `import()`s of your own assets (`'self'`, or the
asset base's origin). In dev, the loader first installs the React Refresh
preamble and Vite's client, so its hash differs; use a looser dev policy, as
Vite itself needs. In dev, Vite serves islands from source.

A page with [`navigation`](#client-side-navigation) inlines the navigation
runtime instead of the loader. Allow it with `STATIC_NAVIGATION_CSP_HASH`,
also from `gemi/services`; the runtime fetches pages from your own origin, so
`connect-src` needs `'self'`.

A [document script](#document-script) is allowed by its own hash,
`await documentScriptCspHash(name)`.

Or let gemi send the policy: with `csp: true` on the view config, a static
page gets `script-src` with the hashes of exactly the scripts gemi inlined
into it, and no nonce, so it stays cacheable. See
[Content Security Policy](./views-and-layouts.md#content-security-policy-nonces).

### Testing

Add the island transform to `vitest.config.ts`, next to the request plugin, so
a test that renders a static view through `App.fetch` sees islands as the build
does:

```typescript
import { defineConfig } from "vitest/config";
import { gemiIslandPlugin, gemiRequestPlugin } from "gemi/vitest";

export default defineConfig({ plugins: [gemiRequestPlugin(), gemiIslandPlugin()] });
```

Without it islands still render: the component is loaded through the `import()`.
The render params a test passes need no `resolveIsland`; without one, the page
is its markup and no loader is added.

To test that a site's links navigate client-side, `renderStaticDocument` (from
`gemi/testing`) puts a page's HTML into a DOM (`// @vitest-environment jsdom`
or `happy-dom`) and runs the navigation runtime against pages you stub. `navigate(href)`
clicks the page's link to `href` and says how it ended: `"swap"`,
`"full-load"`, or `"native"` when the runtime left the click to the browser.

```typescript
// @vitest-environment jsdom
import { expect, test } from "vitest";
import { renderStaticDocument } from "gemi/testing";

test("the menu's links stay on the page", async () => {
  const page = renderStaticDocument(homeHtml, { url: "/", pages: { "/about": aboutHtml } });

  expect((await page.navigate("/about")).kind).toBe("swap");
  expect(document.title).toBe("About");
  expect(page.requests).toEqual(["http://localhost:3000/about"]);
  page.dispose();
});
```

`back()` goes back a history entry, `requests` lists every fetch (prefetches
included) and `fullLoads` every full load the runtime asked for. Pass the
island modules by their entry URL in `islands` to hydrate them too; they
hydrate asynchronously, so wrap what follows in `act`. `dispose()` unmounts
them, so an interval or a listener an island's effect started is gone before
the next test. Pass
`documentScript: true` to run the page's [document script](#document-script)
once before the runtime starts, as a browser does.

## Client-side navigation

By default a link between two static pages is a full page load, as on any
website. Opt a static view into client-side navigation with `navigation`:

```typescript
import { ViewRouter } from "gemi/http";

export default class extends ViewRouter {
  routes = {
    "/p/:slug": this.view("site/Page", [PageController, "show"]).static({
      layout: "site/SiteLayout",
      navigation: true,
    }),
  };
}
```

The page then ships a small inline runtime (about 2.5 KB gzip, with the island
loader it replaces) even when it has no islands. React isn't part of it; it's
only loaded for islands, as before. Without `navigation` the document is exactly
what it was.

When a visitor clicks a link, the runtime fetches the next page and swaps it
in instead of loading it:

- **Which links.** A primary-button click with no modifier keys on an `<a href>`
  to the same origin, with no `target` (or `_self`), no `download`, no
  `rel="external"` and no `data-gemi-reload` on it or an ancestor, and that no
  other handler has already handled (`preventDefault`). A link to a `#hash` on
  the current page stays a native anchor. Forms are untouched.
- **The request.** `GET` with `Accept: text/html` and `X-Gemi-Navigate: 1`, so a
  CDN or a log can tell the two apart. Redirects are followed; the address bar
  shows where they end.
- **When it's a full load instead.** Each navigable page carries
  `<meta name="gemi-static" content="<layout>|<build>|<script>|<version>">`. The next page
  is swapped in only when its marker and its document-level stylesheets are the
  same as the current page's: the `<style>`s and `<link rel="stylesheet">`s in
  the head and directly in `<body>`, and every `<link rel="stylesheet">`
  anywhere (a new one would load after the swap, so the page would show
  unstyled meanwhile). Another layout (a hydrated app page, the app's 404), a
  new deploy, another `version` (see below), a different stylesheet, a response
  that isn't a 2xx HTML page, a redirect to another origin, a network error or
  a 10-second timeout all become an ordinary page load of the link. The
  comparison is with the stylesheets the server sent, so a `<style>` that
  client code injects at runtime (vaul, sonner, emotion and other libraries do)
  doesn't count, and it stays where the library put it.
- **A page's own `<style>`.** A `<style>` nested in the body's content (a
  component rendering its CSS next to its markup) is part of the content, not
  compared: the old page's leave with the old content and the next page's
  arrive with the new one, parsed in the same swap, so pages with different
  component CSS still swap. One inside a `data-gemi-persist` element stays
  with that element.
- **The swap.** `document.title`, `<html lang dir>`, the head tags `Head` and
  `Meta` own (`meta` by name or property, `canonical`, `alternate`, icons, font
  preloads and `@font-face` rules, JSON-LD), and the body's attributes and
  content. The document-level stylesheets stay in place. Islands of the old page are
  unmounted, so their effects clean up (a menu's scroll lock, say); the new
  page's islands hydrate on their own `load` schedule, with eager islands'
  `modulepreload`s added to the head. Inline `<script>`s in the new body don't
  run; use the events below, or a [document script](#document-script).
- **History and scroll.** Each navigation is a history entry. Back and forward
  swap the entry's page back in (from the cache below when it's fresh) and
  restore its scroll position. A new page starts at the top, or at the link's
  `#hash` target. Scrolling is instant, never smooth.
- **Focus.** After a navigation, focus moves to the `#hash` target, else the
  first `h1`, else `main`, else `body` (with a temporary `tabindex="-1"`), and a
  polite live region announces the new title to screen readers.
- **Without JavaScript**, links are plain links and every page is a full load.

### Options

```typescript
this.view("site/PublishedSite", [PublishedSiteController, "show"]).static({
  layout: "site/SiteLayout",
  navigation: {
    // A page with another version is loaded in full, not swapped in.
    version: (req) => publicationIdFor(req),
    prefetch: "intent",
  },
});
```

| Option | Default | |
|---|---|---|
| `version` | `""` | `(req) => string`, called per request after the handler. Use it when pages of one layout and build can still differ in what they need, such as a site's publication with its own theme. |
| `prefetch` | `"intent"` | `"intent"`: fetch a link's page ahead when the pointer rests on it for 65 ms, when it gets focus or when a touch starts. The last 10 pages are kept for 30 s and a click uses them (or the fetch in flight). Off when the browser asks to save data. `"none"`: fetch on click only. |

`navigation: true` is `navigation: {}`.

### Opting a link or an element out

- `data-gemi-reload` on a link (or any ancestor) makes it a full page load.
- `data-gemi-persist="<key>"` on an element keeps that element, and the islands
  in it, across navigations when the next page has an element with the same
  key; the next page's copy is dropped. A header with an island, or a media
  player, survives navigation with its state.

### Events

The runtime dispatches two events on `document`:

- `gemi:before-navigate`, cancelable, with `detail.url`, before it takes a
  click. Cancel it to let the browser follow that link normally (a full load).
- `gemi:page-load`, with `detail.url`, `detail.title` and `detail.initial`:
  once for the page the browser loaded (`initial: true`) and after every
  client-side navigation.

From an island, `onStaticNavigate` (from `gemi/client`) is the same notice. It's
called right away for the current page, then after every navigation, and
returns a function that stops it. Without the runtime it does nothing.

```tsx
import { useEffect } from "react";
import { onStaticNavigate } from "gemi/client";

export default function Analytics() {
  useEffect(() => onStaticNavigate(({ url }) => track(url)), []);
  return null;
}
```

## Document script

Some code belongs to the document rather than to a component: a delegated
listener on `document` that counts link clicks, say. It should run once when
the browser loads the page, keep working when `navigation` swaps the next page
in, never run a second time, and be allowed by a strict CSP. A static view's
`script` is that:

```typescript
// app/views/site/clicks.script.ts — plain browser TypeScript, imports allowed
import { send } from "./beacon";

document.addEventListener(
  "click",
  (event) => {
    const link = (event.target as Element).closest("a[href]");
    if (link) send((link as HTMLAnchorElement).href);
  },
  { capture: true },
);
```

```typescript
this.view("site/PublishedSite", [PublishedSiteController, "show"]).static({
  layout: "site/SiteLayout",
  navigation: { version: (req) => publicationIdFor(req) },
  script: "site/clicks",
});
```

- **The file.** `script: "site/clicks"` is `app/views/site/clicks.script.ts`
  (or `.js`), a path under `app/views` as `layout` is. The `.script` suffix
  keeps the file out of the views, which are `.tsx`.
- **Bundled.** `gemi build` bundles every `app/views/**/*.script.{ts,js}` for the
  browser, with its imports inlined, minified and wrapped in a function so
  nothing leaks into the page's scope. The result goes into
  `dist/server/document-scripts.json`, which `gemi start` reads. In dev, and in
  tests through `app.fetch`, the file is bundled from source on each render, so
  an edit shows on the next load. A file that doesn't bundle fails the build. So
  does output containing `</script` or `<!--`, which would end the inline
  element: write `"<\/script>"`.
- **In the document.** It's inlined once, as
  `<script type="module" data-gemi-script="site/clicks">`, at the end of the
  `<head>`. A module script runs once, after the page has been parsed and
  before the navigation runtime, so it sees the first `gemi:page-load`.
- **Across navigation.** The script's name is part of the page's
  `gemi-static` marker. A page is swapped in only when it needs the script
  that is already running, and the swap never touches the head's scripts, so
  the script doesn't run again. A link to a page with another script, or with
  none, is a full page load. To act on each page, listen for `gemi:page-load`.
- **Per request.** `script` can be a function, `(req) => name | null` (or a
  promise of one), called after the handler, as `version` is. `null` or
  `undefined` means no script.

  ```typescript
  script: (req) => (siteFor(req).analytics ? "site/clicks" : null),
  ```

- **CSP.** `documentScriptCspHash(name)` from `gemi/services` resolves to
  `'sha256-…'` of exactly the inlined text, for `script-src`:

  ```typescript
  import { STATIC_NAVIGATION_CSP_HASH, documentScriptCspHash } from "gemi/services";

  const policy = `script-src 'self' ${STATIC_NAVIGATION_CSP_HASH} ${await documentScriptCspHash("site/clicks")}`;
  ```

  The page is one cacheable body for every visitor, so the script is allowed by
  hash, not by a per-request nonce. In dev the hash follows the source.
- A name with no file fails the render with an error that names the file it
  looked for. The option has no effect on hydrated views, which have
  `useEffect`.

## How much it ships

A sample page (a header, four content sections and a footer), built with `gemi build`
and served by `gemi start`, as sent over the wire with brotli. The islands are a
nav menu and a contact form with static children; the app uses the React
Compiler, whose runtime is one of the files.

| Page | HTML (br) | JavaScript (br) |
|---|---:|---:|
| Static, no islands | 0.4 KB | **none** |
| Static, one island (the menu) | 1.0 KB, loader included | 6 files, 54.0 KB |
| Static, two islands (menu and form) | 1.1 KB, loader included | 8 files, 55.1 KB |
| The same views, hydrated | 9.7 KB | 10 files, 83.2 KB |

React DOM is 49 KB of that. Each further island adds its own code, about 1 KB
here.

## Related

- [Views & Layouts](./views-and-layouts.md): views, layouts, `Head`.
- [Navigation](./navigation.md): `Link` and `useNavigate`.
- [Forms](./forms.md): the `Form` component for hydrated pages.
- [Testing](./testing.md): `gemi/vitest`.
