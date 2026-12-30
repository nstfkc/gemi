# Routing

Routing in gemi is **class-based**, not file-based. You declare routes in a `routes` object on an `ApiRouter` or `ViewRouter` subclass. The file name of a view component or a controller has **no relation** to its URL — every mapping is explicit in a router. Routers nest, so you compose a large app out of small, focused router classes.

There are two kinds of router:

- **`ApiRouter`** — JSON/API endpoints, one per HTTP method (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`), plus file responses and proxies.
- **`ViewRouter`** — server-rendered React pages, layouts, and redirects.

Both are imported from `gemi/http`:

```typescript
import { ApiRouter, ViewRouter, HttpRequest } from "gemi/http";
```

A project wires a root `ApiRouter` (`app/http/routes/api.ts`) and a root `ViewRouter` (`app/http/routes/view.ts`) into the kernel. Everything else hangs off those two via nesting.

Path parameters are decoded once after route matching, for API and view routes
alike. API handlers (including those called through MCP) read them from
`req.params`; view loaders read `req.params` too, and view components read
`useParams()`. For `/notes/:id`, the request `/api/notes/a%2Fb` and the page
`/notes/a%2Fb` each match one segment and give the ID `a/b`. A page receives
the same value on a direct visit, after hydration, on an in-app navigation and
on a back/forward navigation. For a splat such as `/assets/:src*`, both
`a%2Fb/c` and `a/b/c` give `src === "a/b/c"`. A malformed escape in a matched
parameter is no match: an API request gets HTTP 404, a page load gets the app's
`404` view with status 404, and an in-app navigation shows the same `404` view.

| URL | `params.id` |
| --- | --- |
| `/notes/42` | `42` |
| `/notes/a%2Fb` | `a/b` |
| `/notes/%252F` | the literal three-character ID `%2F` |
| `/notes/100%25` | `100%` |
| `/notes/%E0%A4%A` | no match: 404 |

```tsx
// app/http/routes/view.ts
"/notes/:id": this.view("NoteView", [NoteController, "show"]),

// NoteController.show — no decodeURIComponent
const note = await findNote(req.params.id);

// NoteView.tsx — the same ID the loader saw
const { id } = useParams();
```

The inverse holds wherever Gemi builds a URL from a route and its params:
`Link`, `useNavigate`, `usePrefetch`, `Redirect`, the `Url` facade, `useQuery`,
`useMutation` and `Query.prefetch`/`Query.prefill` encode each value into its
segment, as `apiUrl` does. `<Link href="/notes/:id/edit">` on `/notes/a%2Fb`
points at `/notes/a%2Fb/edit`. A wildcard keeps its `/`s and encodes each
segment: `{ src: "a/b c" }` fills `/files/:src*` as `/files/a/b%20c`.

Do not call `decodeURIComponent` on route parameters, and do not encode values
before passing them as `params`. A second decode changes
the literal ID `%2F` to `/`, and throws a `URIError` for `100%`. A decoded value
can contain `/` and `..`. When building a filesystem path or an S3 key, validate
the result against the directory or key prefix the caller may access.

## The `routes` object

A router is a class with a `routes` field. Keys are URL path segments; values describe what happens at that path — a route handler, a group of handlers, a nested router, a layout, or a resource.

```typescript
export default class extends ApiRouter {
  routes = {
    "/health": this.get(() => ({ status: "ok" })),
    "/org": OrgRouter, // nested router
  };
}
```

Router-level middleware is declared with the `middlewares` array (note the plural — see [Middleware](./middleware.md)):

```typescript
export default class extends ApiRouter {
  middlewares = ["cache:private"];
  routes = { /* ... */ };
}
```

## ApiRouter

### HTTP method handlers

`this.get`, `this.post`, `this.put`, `this.patch`, and `this.delete` register a handler for one HTTP method at a path. Each accepts **two forms**.

**Inline callback** — receives the [`HttpRequest`](./controllers.md) and returns data (serialized to JSON):

```typescript
export default class extends ApiRouter {
  routes = {
    "/health": this.get(() => {
      return { status: "ok" };
    }),
    "/dict/:id": this.get(async (req: HttpRequest<{}, { id: string }>) => {
      const { id } = req.params;
      return { id };
    }),
    "/upload": this.post(async (req: HttpRequest<{ file: File | File[] }>) => {
      const input = await req.input();
      const file = input.get("file");
      return { name: (file as File).name };
    }),
  };
}
```

A callback can also be a function declared elsewhere and passed by name. It receives the request the same way:

```typescript
async function showDict(req: HttpRequest<{}, { id: string }>) {
  return { id: req.params.id };
}

export default class extends ApiRouter {
  routes = {
    "/dict/:id": this.get(showDict),
  };
}
```

The same goes for `this.stream(...)`, `this.file(...)` and view routes. A function passed by name is handed a plain `HttpRequest`, whatever its parameter's type says. To validate against a custom request class's `schema` there, build it inside the function: `const input = await new CreateCustomerRequest().input()`.

**Controller reference** — pass a `Controller` class and the method name to invoke ([Controllers](./controllers.md)):

```typescript
import { HomeController } from "../controllers/HomeController";

export default class extends ApiRouter {
  routes = {
    "/test": this.get(HomeController, "index"),
    "/home": this.post(HomeController, "post"),
  };
}
```

> **Note:** The generic parameters of `HttpRequest<Body, Params>` flow through the router types, so the client network layer (`useQuery`/`Form`) is typed end to end from the handler you write here. Type the request body and params on the handler and you get client-side type safety for free.

To answer with a status or headers of your own, return `HttpResponse.json(data, { status, headers })` instead of `data`. The route stays typed as `data`, and the response keeps the cookies and headers the request set. See [Controllers → Status and headers](./controllers.md#status-and-headers-httpresponsejson).

```typescript
import { ApiRouter, HttpResponse } from "gemi/http";

export default class extends ApiRouter {
  routes = {
    "/posts": this.post(async () => HttpResponse.json({ id: 1 }, { status: 201 })),
  };
}
```

### Grouping methods at one path

To serve several methods from the **same** path, use an object whose keys are lowercase method names:

```typescript
routes = {
  "/conversations/:conversationId/v2": {
    get: this.get(CustomerMiniAgentController, "restoreV2"),
    delete: this.delete(CustomerMiniAgentController, "deleteConversationV2"),
  },
};
```

### Resource routes

`this.resource(Controller)` maps a single [`ResourceController`](./controllers.md) to the standard REST set. The controller must implement `list`, `store`, `show`, `update`, and `delete`.

```typescript
class ProductsController extends ResourceController {
  async list() {}
  async show() {}
  async store() {}
  async update() {}
  async delete() {}
}

class OrgRouter extends ApiRouter {
  routes = {
    "/:orgId/products/:productId": this.resource(ProductsController),
  };
}
```

The route key **must end in the item id param** (here `:productId`). gemi splits the resource into two paths:

| Controller method | HTTP | Path |
| --- | --- | --- |
| `list`   | `GET`    | collection path — item id stripped (`/:orgId/products`) |
| `store`  | `POST`   | collection path (`/:orgId/products`) |
| `show`   | `GET`    | item path (`/:orgId/products/:productId`) |
| `update` | `PUT`    | item path (`/:orgId/products/:productId`) |
| `delete` | `DELETE` | item path (`/:orgId/products/:productId`) |

Per-action middleware is attached with `.middleware(...)`, keyed by method name:

```typescript
this.resource(ProductsController).middleware({
  store: ["auth"],
  update: ["auth"],
  delete: ["auth"],
});
```

### File responses and proxies

`this.file(...)` registers a `GET` handler for serving files (same two forms as `this.get` — callback or `Controller`/method). `this.proxy(url, headers?)` forwards the incoming request to another URL:

```typescript
routes = {
  "/download/:id": this.file(FileController, "download"),
  "/proxy": this.proxy("http://localhost:3000/api/test"),
};
```

A proxy route runs behind the same middleware as any other route: the `global` list, the enclosing routers' `middlewares`, and its own `.middleware()`. Without any it is public, and it forwards the client's headers (cookies and `Authorization` included) to the target, plus the `headers` you pass. Guard it like any other route:

```typescript
"/billing": this.proxy("http://billing.internal/api", { "x-service-key": key }).middleware(["auth"]),
```

### Streaming and range requests

`this.stream(...)` registers a `GET` (and `HEAD`) handler that understands the `Range` header, so browsers can seek within audio and video. Return a `FileStorage.read()` result and the byte window is pushed down to the storage backend, so a seek transfers one window rather than the whole object:

```typescript
routes = {
  "/assets/:src*": this.stream(async (req) => FileStorage.read(req.params.src)),
};
```

The route handles the HTTP side for you:

- a request with no `Range` gets the complete object with `200` and `Accept-Ranges: bytes`
- `bytes=S-E`, `bytes=S-` and `bytes=-N` get a `206` with `Content-Range: bytes S-E/TOTAL`
- a range that starts past the end of the object gets a `416` with `Content-Range: bytes */TOTAL`
- a malformed or multi-range header is ignored and the complete object is served, as RFC 7233 requires

A handler can also return a `Blob` or a `Bun.file()` directly, and the framework will slice it — no storage driver involved:

```typescript
"/clip": this.stream(() => Bun.file("/videos/clip.mp4")),
```

Every response from a stream route (200, 206, 416, 404 and `HEAD`) carries `X-Content-Type-Options: nosniff`, so a browser never sniffs a stored upload into HTML or script on your origin.

To name the file, force a download, or add headers, spread the read and set what you need. Don't unpack it field by field: `partial` and the offsets must survive, or `Range` requests break.

```typescript
"/documents/:id": this.stream(async (req) => {
  const doc = await Document.find(req.params.id);
  const read = await FileStorage.read(doc.storageKey);
  return {
    ...read,
    name: doc.originalName, // Content-Disposition file name (defaults to the storage key)
    download: true, // `attachment` rather than `inline`
    headers: { "Cache-Control": "private, max-age=300" },
  };
}),
```

`type` and `status` can be overridden the same way. Headers in `headers` win over the computed ones, `X-Content-Type-Options` included.

Returning a `Response` yourself opts out of all of the above and is passed through untouched.

For a branch that serves no bytes, return an [`HttpResponse`](./controllers.md#status-and-headers-httpresponsejson) (`HttpResponse.error`, `HttpResponse.text`, `HttpResponse.redirect`). It is answered as on any API route: the request's cookies and headers are kept, and a status of 400 or more is `Cache-Control: no-store`. A `this.file(...)` route takes one the same way.

```typescript
"/fonts/:path*": this.stream(async (req) => {
  const file = await fonts.fetch(req.params.path).catch(() => undefined);
  if (file === undefined) return HttpResponse.error(502, { kind: "upstream", message: "Fonts unreachable" });
  return { file, type: "font/woff2" };
}),
```

Stream and file routes are left out of the generated RPC types that `useQuery` and the mutation hooks read, since those hooks parse JSON. Download them on the client with [`fetchBlob` or `fetchText`](./data-fetching.md#downloading-files-fetchblob-and-fetchtext), whose paths are typed from these routes.

A stream (or `this.file(...)`) route can share its path with other methods: put it under `get` in a method map. The `GET` and `HEAD` behave as above, and the other methods are typed as usual:

```typescript
"/assets/files/:fileId": {
  get: this.stream(AssetController, "file"),
  delete: this.delete(AssetController, "deleteFile"),
},
```

### Per-route middleware

Every handler returned by `this.get`/`this.post`/… (and `this.resource`) has a fluent `.middleware([...])` that adds middleware to that route only:

```typescript
routes = {
  "/agents/v2": this.get(CustomerMiniAgentController, "listOrgV2").middleware(["org"]),
};
```

### CORS for API routes

An api route answers browsers on other origins only when it says so. Declare a CORS policy on the route with `.cors()`, or on a router with `cors`, which covers every route in it and in the routers it mounts. gemi has no app-wide CORS default.

```typescript
class WidgetApiRouter extends ApiRouter {
  cors = { origins: "*", headers: ["content-type", "x-widget-token"] };
  middlewares = ["widget-token"]; // checks the signed token, see below
  routes = {
    "/messages": this.post(WidgetController, "send"),
    "/chat": this.agent(WidgetChatController),
    "/admin": this.post(WidgetController, "admin").cors(false), // no CORS here
  };
}

export default class extends ApiRouter {
  routes = {
    "/widget": WidgetApiRouter,
    "/account": this.post(AccountController, "update").cors({
      origins: ["https://shop.example"],
      credentials: true,
    }),
  };
}
```

With a policy:

- gemi answers the route's preflight (`OPTIONS` with `Access-Control-Request-Method`) itself, before any middleware runs, since a preflight carries no credentials. It allows the methods the path answers under the policy (or `methods`), the request headers in `headers` (default `["content-type"]`), and caches for `maxAge` seconds (default 600). A preflight asking for an origin, method or header the policy does not allow gets a `204` without CORS headers, so the browser never sends the request.
- Every response from the route carries the headers: the handler's, a middleware's refusal (`401`, `413`, `429`), a policy denial and a `404` for a missing record, so the page can read the status. A `500` from an uncaught error is rendered by the server without them.
- `origins: "*"` answers `Access-Control-Allow-Origin: *`. An exact origin or a list of them (`"https://shop.example"`, scheme, host and port only) echoes the matching one with `Vary: Origin`. `exposeHeaders` lists the response headers the page may read.
- `credentials: true` sends `Access-Control-Allow-Credentials: true`, so the browser sends cookies and the page may read the answer. It is accepted only with a list of exact origins.
- A route's `.cors()` replaces its router's policy, a nested router's `cors` replaces its parent's, and `false` turns it off (`.cors(false)`, `cors = false`). Setting it on the root router covers every app route, so prefer the router that groups the routes you mean. A policy that cannot be answered safely (credentials with `"*"` or `"null"`, a URL with a path in `origins`) throws when the routes are built.
- The route's policy decides its CORS headers: a [`cors` middleware](./middleware.md#cors--corsmiddleware) on the same route cannot add credentials it does not allow.
- A [global middleware](./middleware.md#global-middleware) runs before the router, preflights included, so one that refuses requests without a credential has to let `OPTIONS` through.

#### `Origin: null` and sandboxed frames

A page in a sandboxed frame (`<iframe sandbox="allow-scripts">` without `allow-same-origin`, or a document sent with `Content-Security-Policy: sandbox`), a `file:` page and some cross-origin redirects send `Origin: null`. `origins: "*"` admits it, and so does `"null"` in a list, which is echoed back as `null`.

Credentials are never allowed for `null`. Any site can put its own page in a sandboxed frame and send `Origin: null`, so a cookie-bearing answer to `null` is an answer to every site. A policy with `credentials: true` cannot list `"null"`, and a request from `null` never gets `Access-Control-Allow-Credentials`. A sandboxed frame usually has no cookies to send anyway: its origin is opaque, so it is third-party to every site.

A widget in such a frame authenticates with a token instead: a short-lived value your server signed (an HMAC of a visitor id and an expiry, or a JWT) and handed to the frame in its URL or by `postMessage`, sent in a header the policy lists (`x-widget-token`, `authorization`) or in the body, and checked by a middleware on the routes. Treat the route as reachable from any site: the token, not the origin, is the access check.

### Nesting API routers

A route value can be **another `ApiRouter` class**. The key becomes a path prefix for every route inside the nested router:

```typescript
class OrgRouter extends ApiRouter {
  middlewares = ["auth"];
  routes = {
    "/:orgId/products/:productId": this.resource(ProductsController),
  };
}

export default class extends ApiRouter {
  routes = {
    "/org": OrgRouter, // e.g. /org/:orgId/products
  };
}
```

A nested router's routes run the `middlewares` of **every router that encloses it**, outermost first, then the nested router's own, then the route's `.middleware()`. Here `GET /api/org/:orgId/products/:productId` runs `["cache:private", "auth"]` and `GET /api/org/:orgId/billing` runs `["cache:private", "auth", "rate-limit:10"]`:

```typescript
class OrgRouter extends ApiRouter {
  middlewares = ["auth"];
  routes = {
    "/:orgId/products/:productId": this.resource(ProductsController),
    "/:orgId/billing": this.get(BillingController, "show").middleware(["rate-limit:10"]),
  };
}

export default class extends ApiRouter {
  middlewares = ["cache:private"];
  routes = {
    "/org": OrgRouter,
  };
}
```

A nested router or route that should not run an inherited middleware cancels it with `-name` (`middlewares = ["-auth"]`, `.middleware(["-cache"])`); see [Middleware → Negation](./middleware.md#negation-with--). Before #1022, an api router nested in another ran only its own `middlewares`; see [UPGRADE.md](../UPGRADE.md).

### Groups in API routers

A `(group)` segment adds no path segment to an api router either, as in [view routers](#prefix-less-groups--group). It lets you split one router into areas that share a prefix and give each its own middleware:

```typescript
class BuildsRouter extends ApiRouter {
  middlewares = ["rate-limit:30"];
  routes = {
    "/:pageId/builds": this.post(BuildController, "start"),        // POST /api/pages/:pageId/builds
    "/:pageId/builds/:buildId": this.get(BuildController, "show"), // GET  /api/pages/:pageId/builds/:buildId
  };
}

class PagesRouter extends ApiRouter {
  middlewares = ["page-owner"];
  routes = {
    "/:pageId": this.get(PageController, "show"),
    "/(builds)": BuildsRouter, // no "/(builds)" in the URL
  };
}
```

Both spellings work, `"/(builds)"` and `"(builds)/"`, and groups at several levels are all stripped. Two groups may answer different methods on the same path. Parentheses right after a `:param` are its URLPattern regex (`"/:id(\\d+)"`), not a group. The client's types (`CreateRPC`) already left groups out of the path; the server now serves the same path.

### API routes outside `/api`

Every route of `rootRouter` is served under `/api`. A route that must answer at its own path, such as an MCP endpoint at `POST /mcp` or a public `GET /search` an outside client calls, goes in a second api router, `unprefixedRouter`, next to `rootRouter` in `route.api` or in a [`route.domains` group's](./domains.md#api-routes-at-the-root-of-a-group) `api`:

```typescript
class PublicApiRouter extends ApiRouter {
  routes = {
    "/mcp": this.mcp(StoreMcp),                                      // POST /mcp; GET and DELETE 405
    "/search": this.get(SearchController, "index").middleware(["rate-limit:60"]), // GET /search
  };
}

// app/config/route.ts
api: { rootRouter: AppApiRouter, unprefixedRouter: PublicApiRouter },
```

- They are api routes in every way but the prefix: per-method handlers, per-route and router middleware, `.cors()`, `onRequestStart`/`onRequestEnd`/`onRequestFail`, `req.routePath` (`"/search"`, which a `rate-limit` key reads), and an `McpEndpoint` tool's `rateLimit: "GET /search"` twin.
- A path one of them declares is the api's for every method, ahead of the views: a method it does not declare answers `405` with `Allow`. A `HEAD` to a `GET` route runs that route (its middleware included) and answers its status and headers without the body. The routes under `/api` answer the same way. Every other path still goes to the views. A view at the same path is never reached, so keep the two apart.
- They are not served under `/api` too (`/api/search` stays a 404 unless `rootRouter` has it), and `CreateRPC`/`useQuery`, which call `/api`, do not see them.
- A path under `/api`, `/assets` or `/__gemi__` fails the boot: it would never be reached, or would take a path gemi serves.
- Global middleware and the server's last-resort 500 treat them as api paths too: a global middleware's break answers its `api` payload, and an uncaught error (a controller's throw, a throw in an `McpEndpoint`'s `context(req)`) answers the same JSON 500 as under `/api`. A path no `unprefixedRouter` of the host's group declares is still a page.

## ViewRouter

A `ViewRouter` maps URLs to server-rendered React views. The string you pass to `this.view(...)` is the **view component name** (resolved against `app/views`), which is independent of the URL — you decide the mapping.

### Rendering a view

`this.view("ComponentName")` renders a component with no server data:

```typescript
class AuthViewRouter extends ViewRouter {
  routes = {
    "/sign-in": this.view("auth/SignIn"),
    "/sign-up": this.view("auth/SignUp"),
  };
}
```

### Views with server data

Pass a second argument to load data on the server before rendering. It can be an **inline callback** or a `[Controller, "method"]` tuple. Whatever object the handler returns becomes the view's props (see [Data Fetching](./data-fetching.md)):

```typescript
routes = {
  // inline callback — can set metadata and return props
  "/pricing": this.view("Pricing", (req: HttpRequest) => {
    return { title: "Pricing" };
  }),
  // controller-bound
  "/dashboard": this.view("admin/Dashboard", [DashboardController, "index"]),
};
```

The callback also receives the `HttpRequest`, so you can read query params (`req.search.get(...)`) and route params (`req.params`):

```typescript
"/users": this.view("admin/UserList", (req: HttpRequest) => {
  const { take, skip } = paginate({
    page: req.search.get("page"),
    perPage: req.search.get("perPage"),
  });
  return { take, skip };
}),
```

Query values are strings, and `paginate` (from `gemi/orm`) is the one to reach for when they
are page arguments: it truncates and clamps, so `?page=2.5` or a cleared `?perPage=` produces a
usable page instead of a value the ORM refuses. See [ORM](./orm.md#querying).

### Layouts

`this.layout("LayoutName", children)` wraps a set of nested routes in a shared layout component. The nested routes render inside the layout's outlet.

```typescript
export default class extends ViewRouter {
  routes = {
    "/": this.layout("PublicLayout", {
      "/": this.view("Home"),
      "/about": this.view("About"),
    }),
  };
}
```

A layout can also load its own data, via an inline callback or a controller tuple, as the **second** argument, with the child routes moved to the **third**:

```typescript
"/": this.layout(
  "PublicLayout",
  () => {
    Meta.title("gemi");
  },
  {
    "/": this.view("Home"),
    "/about": this.view("About"),
  },
),
```

Layouts nest arbitrarily deep — a child route inside a layout can itself be another `this.layout(...)`.

### Redirects

`this.redirect(...)` declares a route that resolves to a redirect. The handler returns `{ destination, permanent?, status? }`.

```typescript
routes = {
  "/pricing-old": this.redirect(() => ({ destination: "/pricing", permanent: true })),
};
```

The redirect answers `307` by default and `308` with `permanent: true`; both keep the request method. An explicit `status` (for example `301`) wins over `permanent`.

> **Gotcha:** The [`Redirect`](./facades.md) facade works by throwing, which the framework catches to perform the redirect. Never wrap a `Redirect` call in `try/catch` — it swallows the throw and breaks the redirect.

### Files

`this.file(...)` serves bytes at a page's address: a favicon, a sitemap, an image. The handler returns a `Blob` (a `Bun.file()` included), a `Response`, or `{ file, name?, type?, download?, status?, headers? }`:

```typescript
routes = {
  "/favicon.ico": this.file(() => ({
    file: Bun.file("public/favicon.ico"),
    type: "image/x-icon",
  })).middleware(["cache:public"]),
  "/image/:src": this.file(MediaController, "image").middleware(["cache:public"]),
};
```

- **Headers.** The headers middleware and the handler set on the request context (`cache:public`'s `Cache-Control`, `req.ctx().setHeaders("Vary", "Range")`) are sent whatever the handler returns. A returned `Response` keeps its own headers; the context only fills the ones it doesn't set.
- **Cookies.** A file route is an asset, so gemi sets none of its own cookies on it (`session_id`, `csrf_token`, `i18n-locale`), as for a [static view](./static-views-and-islands.md#cookies-and-caching). The cookies your middleware and handler set are sent, **unless the response's `Cache-Control` lets a shared cache store it** (`public` or `s-maxage`): then no `Set-Cookie` is sent at all, because a CDN would hand that cookie to every visitor who gets the cached copy. Development logs a warning when this drops one of your cookies; make the route's caching `private` if it needs the cookie.
- **File name.** `Content-Disposition` names the file by `name`, else by the blob's name. Only the last path segment is used, so `Bun.file("/srv/app/public/favicon.ico")` is sent as `favicon.ico` (stream routes too).

### Trailing slashes

A page's address has no trailing slash. A document request for `/about/` (or `/about//`) that no route matches as it stands is answered with a `301` to `/about`, keeping the query (`/about/?x=1` → `/about?x=1`). Catch-all routes (`/:path*`) included: their pattern never matches a trailing slash. The root `/` and a locale's root (`/de-DE/`) are served as they are; `.json` route-data requests and paths starting with `//` are never redirected.

### The 404 view

`app/views/404.tsx` renders whenever a request has no page to show: a path no route matches, a missing record (`findUniqueOrThrow`, `FileNotFoundError`), a refusal (see [Authorization](./authorization.md)) or a gated [feature](./feature-flags.md). It gets the app stylesheet and its own CSS, like any view. The page's `.json` navigation data (`/<path>.json`, what the client router fetches) answers the same status as the page, `404` or `403`, with `is404` in it, so nothing probing a `.json` address reads a missing page as a `200`.

It has no handler, so it reads what it needs from the request. `useLocation()` gives the path that was requested (without its locale segment) and its query, in the server render and after hydration:

```tsx
export default function NotFound() {
  const { pathname } = useLocation();
  return <p>Nothing at {pathname}.</p>;
}
```

Its title and other metadata come from the `onNotFound` hook in `app/config/route.ts`. It runs where a route's handler would, for the document and for a client navigation, with the status the page answers with (`404`, or `403` for a permission refusal). A `route.domains` group's `view` can set its own. Whatever it leaves unset comes from the app's default `view.meta` ([The app's default title and metadata](./views-and-layouts.md#the-apps-default-title-and-metadata)); without either, the page keeps gemi's default title, "Gemi App".

```typescript
// app/config/route.ts
export default defineRouteConfig({
  // ...
  view: {
    rootRouter: RootViewRouter,
    root: createRoot(RootLayout),
    onNotFound(req: HttpRequest, { status }) {
      Meta.title("Page not found");
    },
  },
});
```

#### A static not-found page of its own

A `route.domains` group whose pages are [`.static()`](./static-views-and-islands.md) with their own `layout` (a storefront, a published site) can answer a missing page in the same spirit: `view.notFound` names a view rendered as a static document, with the `layout` it gives, instead of the app's hydrated `404` in the app's `RootLayout`. It answers everything the `404` view would on a document request: a path no route matches, a handler or middleware that throws `NotFoundError`, `FileNotFoundError` or `RecordNotFoundError`, a refusal (under its `403`) and a gated feature. The status stays `404` (or `403`), and the page ships no app bundle, like any static view.

The view's props are what `onNotFound` returns, so the page can be branded from the host:

```typescript
// app/config/route.ts
domains: {
  root: "example.shop",
  groups: [
    {
      subdomain: ":shop",
      view: {
        rootRouter: ShopViewRouter,
        notFound: {
          view: "shop/NotFound",
          static: { layout: "shop/ShopLayout" },
        },
        async onNotFound(req: HttpRequest, { status }) {
          const store = await Store.findFirst({ where: { slug: req.domain?.params.shop } });
          Meta.title(store ? `${store.name}: page not found` : "Store unavailable");
          return { store: store && { name: store.name, logoUrl: store.logoUrl } };
        },
      },
    },
  ],
},
```

```tsx
// app/views/shop/NotFound.tsx
export default function NotFound(props: { store: { name: string; logoUrl: string } | null }) {
  return <main>{props.store ? `${props.store.name} has no such page.` : "This store is unavailable."}</main>;
}
```

`static` takes the [`.static()` options](./static-views-and-islands.md): islands, `script` and `navigation` work as on any static page. `cacheControl` applies to an unmatched path only, since a route that became a 404 depends on who asked: a refusal or a missing record is sent `Cache-Control: no-store`, and a gated route no `Cache-Control` at all. A client-side navigation from a hydrated page of the group still lands on the app's `404` view, as the client router has only that one. Left out, the group renders the app's `404` view as before. Set on the root `view`, it applies to the root (and to every group that does not set its own, as groups inherit the root's hooks).

On a group with `localeRouting: "off"`, no route middleware runs for a path no route matches, so a locale middleware cannot reach the not-found page. Pick the locale with the group's [`view.detectLocale`](./i18n.md#picking-the-locale-of-a-group-out-of-locale-routing) instead: it runs for matched and unmatched paths alike, before `onNotFound`, and the not-found view's `useDictionary` renders in it. When the not-found page needs a rule of its own (`Accept-Language` on the 404 only, say), `onNotFound` can call `Lang.setLocale(locale, { cookie: false })`: the not-found view, its `<html lang>` and the default `meta` render in that locale, and matched pages keep theirs ([A different rule for the not-found page](./i18n.md#a-different-rule-for-the-not-found-page)).

### Nesting view routers

Just like `ApiRouter`, a route value can be another `ViewRouter` class, prefixed by its key:

```typescript
export default class extends ViewRouter {
  routes = {
    "/auth": AuthViewRouter,     // /auth/sign-in, /auth/sign-up, ...
    "(app)/": AppRouter,         // no URL prefix — see groups below
  };
}
```

### Routes that are data — `this.dynamic`

`this.dynamic(loadConfig, { views })` mounts routes that are not written in the code: an async function chooses them for each request. It is for an app whose pages its customers make, such as a site builder, where every site has its own paths, layouts and redirects.

```typescript
import { ViewRouter, type LoadConfig } from "gemi/http";

const loadConfig: LoadConfig = async (req, r) => {
  const site = await Site.ofHost(req.domain?.host);
  if (!site) return null;
  return {
    version: `${site.id}:${site.revision}`,
    routes: async () => {
      const pages = await site.pages();
      return {
        "/": r.layout("site/Header", [SiteController, "layout"], {
          "/": r.view("site/Page", [SiteController, "page"]),
          "/clients/:id": r.layout("site/Tabs", {
            "/": r.view("site/Record", [SiteController, "record"]),
            "/invoices": r.view("site/List", [SiteController, "list"]),
          }),
        }),
        "/old-address": r.redirect(() => ({ destination: "/" })),
        // ...or built from `pages`.
      };
    },
  };
};

export default class extends ViewRouter {
  routes = {
    "/sign-in": this.view("SignIn"),
    "(site)/": this.dynamic(loadConfig, {
      views: ["site/Header", "site/Tabs", "site/Page", "site/Record", "site/List"],
    }),
  };
}
```

`r` declares routes as `this` does in a router: `r.view`, `r.layout`, `r.redirect` and `r.file`, with `.middleware()`, `.feature()`, `.static()` and `.alwaysRun()`. They work as if they were written in the router: layouts nest and stay mounted between pages, handlers of a kept layout are skipped, links prefetch. The mount takes `.middleware()` and `.feature()` too, for every route of every config.

- **`version` is what the routes are kept by.** `loadConfig` runs once per request, so keep it to finding out which site and which revision. `routes()` runs only for a version the process has not got; the 200 used last are kept. So the version must change whenever the routes do, and no two sites may share one.
- **Do not read `loadConfig`'s `req` from the routes.** They serve every visitor who gets the same version. A handler reads the request it is called with; reading the other one throws.
- **`views` names every view a config may use**, layouts included. The app loads its views when it starts, and `gemi build` cannot see into a config. One that names another view fails with the missing name.
- **The app's own routes win.** A config is only asked for on a path no other route has, however unspecific that route is: with `/:slug` beside the mount, no config sees `/about`. Two mounts at one path are an error at boot, and a config cannot hold a `this.dynamic` of its own.
- **`null` is no routes.** The request gets the `404` view.
- **When `loadConfig` or `routes()` throws**, the request fails as if the page's handler had thrown: `onRequestFail`, then a `500`. The next request tries again. The app's own routes are not affected.

When a new version is published while a page is open, the visitor's next navigation is answered with the new site: its layouts and data are rendered, and the browser forgets the old routes. The page is not reloaded. Anything outside the mount, such as a layout around it, stays mounted.

A site's routes are sent to its own visitors only, and only the part [a page needs](./navigation.md#what-a-page-knows-of-your-routes). Routes behind middleware or a feature flag the page is not behind are left out, so guard an admin's pages with middleware, on each route or on a layout around them:

```typescript
routes: () => ({
  "/": r.view("site/Page", [SiteController, "page"]),
  "/app/orders": r.view("site/Page", [SiteController, "page"]).middleware("site-role:member"),
  "/app/subscribers": r.view("site/Page", [SiteController, "page"]).middleware("site-role:admin"),
}),
```

A page that is only refused in its handler can't be opened either, but its path is in the source of the pages beside it.

A site's layout stays mounted between its pages, and so does its data. See [Refresh a layout's data on navigation](./views-and-layouts.md#refresh-a-layouts-data-on-navigation) for counts in a sidebar.

Paths of a config are not known to TypeScript, so a typed `Link` or `push` to one needs a cast. `gemi stats` and `gemi build --stats` list the app's own routes, not a config's.

## Path parameters

Path segments support three special forms, usable in both routers.

### Dynamic — `:param`

A `:name` segment matches any value and is exposed on `req.params.name`:

```typescript
"/organizations/:orgId": this.view("admin/OrganizationShow", [OrgController, "show"]),
// req.params.orgId
```

### Optional — `:param?`

A trailing `?` makes the segment optional, so the route matches with or without it:

```typescript
"/:catalogId/:productId?": this.view("Catalog", [CatalogController, "show"]),
```

### Prefix-less groups — `(group)/`

A segment wrapped in parentheses is **stripped from the URL**. It exists only to group routes so they can share middleware or a layout without adding a path segment. These are equivalent in URL terms but differ in the middleware/layout they inherit:

```typescript
routes = {
  "(auth)/": AdminAuthViewRouter,   // routes mount at "/", not "/(auth)"
  "(store)/": this.layout("StoreLayout", { /* ... */ }),
  "(customer)/auth": CustomerAuthRouter, // mounts at "/auth"
};
```

A common pattern is one group for authenticated routes (`middlewares = ["auth"]`) and another for public routes, both mounting at the same URL root:

```typescript
export default class extends ViewRouter {
  routes = {
    "/": this.layout("PublicLayout", { "/": this.view("Home") }),
    "(app)/": AppRouter, // AppRouter has middlewares = ["auth", "cache:private"]
  };
}
```

## See also

- [Subdomains & Custom Domains](./domains.md) — routing by host: `admin.example.com`, `:tenant` subdomains, and custom domains.
- [Controllers](./controllers.md) — writing `Controller` / `ResourceController` classes and using `HttpRequest`.
- [Middleware](./middleware.md) — the middleware DSL and built-in middleware.
- [Views & Layouts](./views-and-layouts.md) — authoring the React components that routes render.
- [Data Fetching](./data-fetching.md) — consuming these routes from the client.
