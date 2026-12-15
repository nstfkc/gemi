# Facades

A facade is a static proxy to a service resolved from the container. Instead of resolving a binding by hand, you import a class from `gemi/facades` and call its static methods:

```typescript
import { Auth, Redirect, Url, Log } from "gemi/facades";
```

Each facade names one container binding and resolves it **per call**, so it always reads the instance registered for the current application — never one captured at module load. Facades are **server-side** — use them in controllers, service providers, jobs, middleware, and any other server code. Most read from the current request through gemi's request context, so they only make sense while a request is being handled.

> **Note:** One facade name (`Redirect`) also exists as a client-side React component with the same name but a different API. The facade is the server-side one from `gemi/facades`; the client one comes from `gemi/client`. They are covered separately below and in [Navigation](./navigation.md).

All exports live in `gemi/facades`:

```typescript
import {
  Facade,
  Auth,
  Redirect,
  Lang,
  Storage,
  Query,
  Url,
  Log,
  Meta,
  Cookie,
  Redis,
  RateLimiter,
  Crypt,
  Connections,
  Broadcast,
} from "gemi/facades";
```

## How a facade resolves

Three pieces are involved, and it is worth keeping them straight:

- **The Container** (`gemi/container`) holds the bindings. Every service class carries a `static token` string — `MailManager.token === "mail"` — and the container keys off that string, so `app(FilesystemManager)` is typed `FilesystemManager` with no cast.
- **A ServiceProvider** (`gemi/support`) registers bindings *into* the container. Its `register()` binds; its `boot()` runs after every provider has registered, so resolving is only safe there.
- **`app/config/*.ts`** holds the settings a provider reads. One file per slice; the file's basename is the config key (`app/config/redis.ts` → `redis.*`), and providers read it with `this.app.config.get("redis", {})`.

A facade is a thin fourth layer over all of that. It declares the binding it fronts with `getFacadeAccessor()` and reaches the live instance with `this.getFacadeRoot()`:

```typescript
import { Facade } from "gemi/facades";
import { FilesystemManager } from "gemi/services";

export class Storage extends Facade {
  static getFacadeAccessor() {
    return FilesystemManager;
  }

  static put(params: PutFileParams | Blob) {
    return this.getFacadeRoot().driver.put(params);
  }
}
```

Two deliberate divergences from Laravel's `Facade`:

1. **No `__callStatic`.** TypeScript has no typed equivalent, and a Proxy would erase the signatures that make these facades worth having. Subclasses declare explicit statics that forward to `getFacadeRoot()`.
2. **`getFacadeAccessor()` is public.** `getFacadeRoot()` types its `this` structurally in order to infer the service type from the accessor's return, and a protected static is not structurally assignable to that.

Facades that resolve nothing from the container — `Cookie`, `Redirect`, `Url`, `Meta` — do not extend `Facade`. They read the request context or the environment directly.

You can resolve any service without a facade at all:

```typescript
import { app } from "gemi/foundation";
import { MailManager } from "gemi/services";

const mail = app(MailManager); // typed MailManager
```

## Auth

`Auth` reads and authorizes the current user. It fronts `AuthManager` (token `auth`), configured by `app/config/auth.ts`.

- `Auth.user()` — `Promise<User>`. Resolves the authenticated user, or throws `AuthenticationError` if there is none; it never resolves to `null`. The same rule as the `auth` middleware: a user middleware already put on the request context, else the session named by the `access_token` cookie or, failing that, the `access_token` header. See [Who counts as signed in](./middleware.md#who-counts-as-signed-in).
- `Auth.userOrNull()` — `Promise<User | null>`. The same lookup as `Auth.user()`, but `null` when nobody is signed in, for a route that serves signed-out visitors too. Use it instead of catching `AuthenticationError`. An error from the lookup itself still throws.
- `Auth.guard(fn)` — `Promise<void>`. Runs `fn(user)`; throws `InsufficientPermissionsError` (403) if it returns falsy. With no user it throws `AuthenticationError` (401); an error `fn` throws propagates unchanged.
- `Auth.guardSafe(fn)` — `Promise<boolean>`. Same check, but returns `true`/`false` instead of refusing; an error `fn` throws counts as `false`. With no user it still throws `AuthenticationError` (401), like `guard`.
- `Auth.authenticate(email)` — creates a session for the given email.
- `Auth.createMagicLink(email)` — issues a magic-link token.

```typescript
import { Auth } from "gemi/facades";

const user = await Auth.user();
await Auth.guard((u) => u.globalRole === 0); // admin only
```

See [Authentication](./authentication.md) for the full auth flow, sessions, and adapters.

## Redirect

`Redirect` performs a server-side redirect from a controller, view data loader, provider, or middleware.

- `Redirect.to(path, options?)` — redirect to an internal route. `path` is a typed view path; `options` accepts `params`, `search`, `status`, and `permanent`. Routes with URL params require `params`. Defaults to a `307`, or a `308` when `permanent: true`. Both keep the request method; pass `status: 301` for a permanent redirect that may turn a POST into a GET. An explicit `status` always wins over `permanent`.
- `Redirect.external(url, status?)` — redirect to an absolute external URL. Defaults to `307`.

```typescript
import { Redirect } from "gemi/facades";

// Named route with params + query string
Redirect.to("/orgs/:orgId/settings", {
  params: { orgId },
  search: { tab: "billing" },
});

// External URL
Redirect.external("https://stripe.com/checkout/...");
```

> **Note (critical):** The `Redirect` facade works by **throwing**. `Redirect.to(...)` and `Redirect.external(...)` never return — they throw a special error that the framework catches to emit the redirect response (similar to Next.js's `notFound()`). **Never wrap a `Redirect` call in `try/catch`.** A surrounding `try/catch` swallows the throw and silently breaks the redirect. If you must run cleanup around code that might redirect, call `Redirect` outside the `try` block, or re-throw anything that isn't your own error.

> **Note:** This is distinct from the client `<Redirect />` component and `useNavigate` from `gemi/client`, which perform client-side navigation. See [Navigation](./navigation.md).

## Lang

`Lang` exposes the server-side locale for the current request. It fronts `Translator` (token `translator`), configured by `app/config/translation.ts`.

- `Lang.locale()` — the active locale for this request (falls back to the default locale outside a request).
- `Lang.getDefaultLocale()` — the configured default locale.
- `Lang.getSupportedLocales()` — the configured list of supported locales.
- `Lang.direction(locale?)` — `"ltr"` or `"rtl"` for the request's locale (or the one given), honouring `translation.directions`.
- `Lang.setLocale(locale?)` — persists the locale in the `i18n-locale` cookie (validated against supported locales) and returns the resolved locale.

```typescript
import { Lang } from "gemi/facades";

const locale = Lang.locale(); // e.g. "en-US"
```

See [Internationalization](./i18n.md) for dictionaries, translation, and client hooks.

## Storage

`Storage` is the object-storage facade. It fronts `FilesystemManager` (token `filesystem`); the driver — local disk, S3, or your own — comes from `app/config/filesystem.ts`.

- `Storage.put(params | Blob, { signal }?)` — store a file; returns the driver's put result. Pass an `AbortSignal` to cancel the upload.
- `Storage.fetch(params | string)` — read a stored file.
- `Storage.objects(prefix)` — iterate every object under a prefix (`{ name, size, lastModified }`), paginated, on every driver.
- `Storage.deletePrefix(prefix)` — delete every object under a prefix; refuses an empty or root prefix.
- `Storage.list(folder)` — deprecated, driver-specific result; use `objects()`.
- `Storage.delete(params | string)` — remove a stored file. A missing file is not an error.
- `Storage.metadata(blobOrFile)` — extract image metadata (width, height, format, …) via `sharp`; returns `{}` for non-images. This one runs locally and does not touch the driver.

```typescript
import { Storage } from "gemi/facades";

const result = await Storage.put(file);
```

```typescript
// app/config/filesystem.ts
import { defineFilesystemConfig, S3Driver } from "gemi/services";

export default defineFilesystemConfig({
  // S3Driver takes the S3Client options; the bucket comes from BUCKET_NAME.
  driver: new S3Driver(),
});
```

See [File Storage](./file-storage.md) for drivers, upload handling, and configuration.

## Query

`Query` (exported from `Prefetch.ts`) runs a **`GET` API route on the server** so its data is available to a view without a client round-trip. It fronts `ApiRouteDispatcher` (token `router.api`) and is fully typed against your API router.

- `Query.instant(path, options?)` — run the route handler immediately and return its data. `options` accepts `params` and `search`.
- `Query.prefetch(path, options?)` — queue the route to run during server rendering so the client hydrates with the data already present (no loading flash).

```typescript
import { Query } from "gemi/facades";

// In a view data loader
Query.prefetch("/orders/:orderId", { params: { orderId } });
const stats = await Query.instant("/dashboard/stats");
```

> **Note:** `Query` cannot be called from an API request context (it throws) — it is meant for view rendering. See [Data Fetching](./data-fetching.md) for the client `useQuery` hook that consumes the same routes.

## Url

`Url` generates URLs for your typed view and api routes, applying route params, and gives you the app's public origin.

- `Url.origin(fallback?)` — the app's public origin, e.g. `https://example.com`: `HOST_NAME`, else `APP_URL`, trimmed and without a trailing `/`. Use it for links that leave the app and are not view routes (payment return URLs, webhook URLs you register, links in emails). Throws when neither variable is set and no `fallback` is given, or when the value is not an absolute `http(s)` URL.
- `Url.relative(path, params?)` — a path-only URL (`/orgs/123/settings`). Params are required only when the route has them.
- `Url.absolute(path, params?)` — a fully-qualified URL, prefixed with the app origin (`HOST_NAME`, else `APP_URL`).
- `Url.forDomain(target, path, params?)` — a fully-qualified URL on another `route.domains` host (`{ subdomain: "acme" }` or `{ host }`). See [Subdomains & Custom Domains](./domains.md#linking-across-hosts).
- `Url.originFor(host, request?)` — the origin a link to `host` (a bare hostname, optionally with a port) should have. A loopback host (`localhost`, `*.localhost`, `127.x.x.x`, `::1`) is always `http`. Any other host gets the scheme of `request` (by default the current one), where `X-Forwarded-Proto` counts only from a trusted proxy: `route.domains.trustProxyScheme`, or `trustProxy` with its secret matching. Outside a request the scheme is `Url.origin()`'s. The port is kept. See [Subdomains & Custom Domains](./domains.md#the-scheme-of-a-link-to-another-host).
- `Url.isLoopback(host)` — whether `host` is this machine (`localhost`, `*.localhost`, `127.x.x.x`, `::1`), with or without a port.

```typescript
import { Url } from "gemi/facades";

Url.relative("/orgs/:orgId", { orgId }); // "/orgs/123"
Url.absolute("/orgs/:orgId", { orgId }); // "https://app.example.com/orgs/123"

Url.origin(); // "https://app.example.com"
`${Url.origin()}/billing/return`; // a path that is not a view route
Url.origin("http://localhost:5173"); // with a default for when nothing is configured

Url.originFor("acme.example.com", req); // "https://acme.example.com" when req came in over https
Url.originFor("acme.localhost:5173"); // "http://acme.localhost:5173", whatever the request
```

### API route URLs

`Url.api`, `Url.apiAbsolute` and `Url.matchApi` do the same for **api** routes. They take a route's path as written in the app's `ApiRouter` (nested routers' prefixes included, `/api` left out), typed from the app's routes (`ApiPaths` from `gemi/client`), so a renamed route is a type error at every call site.

- `Url.api(path, params?)` — `/api` plus the path, with each param `encodeURIComponent`-ed (a `/` or `?` in a value stays in its segment). A wildcard (`:path*`) keeps the `/`s of its value and encodes each segment. An optional param (`:id?`) left out drops its segment. A required param that is left out or empty throws.
- `Url.apiAbsolute(path, params?)` — the same on `Url.origin()`. Throws when neither `HOST_NAME` nor `APP_URL` is set.
- `Url.matchApi(path, url)` — the inverse: the params of `url` (decoded) when it is that route's URL, else `null`. `url` may be a path or an absolute URL on any host; its query and hash are ignored.

```typescript
import { Url } from "gemi/facades";

Url.api("/pages/:pageId/files/:fileId", { pageId, fileId }); // "/api/pages/p1/files/f1"
Url.api("/form/:formId", { formId: "a b" });                 // "/api/form/a%20b"
Url.apiAbsolute("/designer-files/:fileId", { fileId });      // "https://app.example.com/api/designer-files/f1"

Url.matchApi("/pages/:pageId/files/:fileId", "/api/pages/p1/files/f1"); // { pageId: "p1", fileId: "f1" }
Url.matchApi("/pages/:pageId/files/:fileId", "https://cdn.example.com/x.png"); // null
```

> **Note:** the api router hands a controller its params as they appear in the URL, without decoding them. A value that `Url.api` had to encode (a space, a `/`, a non-ASCII character) therefore reaches `req.params` still encoded. Ids made of letters, digits, `-` and `_` are unaffected.

> **Note:** `Url.origin` and `Url.absolute` resolve nothing from the container. They read `HOST_NAME` (or `APP_URL`) from the environment on every call, so a test sets the origin with `vi.stubEnv("HOST_NAME", "https://example.test")` and no other setup. See [Configuration](./configuration.md#the-apps-public-origin). `Url.forDomain` reads `route.domains`.

## Log

`Log` writes structured log entries through `LogManager` (token `log`), configured by `app/config/log.ts`. Every method takes a `message` and an optional `metadata` object, and maps to a standard syslog severity:

- `Log.debug(message, metadata?)`
- `Log.info(message, metadata?)`
- `Log.notice(message, metadata?)`
- `Log.warning(message, metadata?)`
- `Log.error(message, metadata?)`
- `Log.critical(message, metadata?)`
- `Log.alert(message, metadata?)`
- `Log.emergency(message, metadata?)`

```typescript
import { Log } from "gemi/facades";

Log.info("Order created", { orderId, total });
Log.error("Payment failed", { orderId, reason });
```

Every entry is appended as a JSON line to `storage/logs/*.log` and handed to `onLogCreated`. It can also be written to the process's output, which is what platform log viewers (Railway, Fly, Docker, the `gemi dev` terminal) collect.

### Console output

`console` in `app/config/log.ts` turns on the console sink: `debug`, `info` and `notice` go to stdout, `warning` and above to stderr, one line per entry.

```typescript
// app/config/log.ts
import { defineLogConfig } from "gemi/services";

export default defineLogConfig({
  // true: every level. A level: that level and above. false: off.
  console: process.env.NODE_ENV === "production" ? "info" : true,
  // "json" (one JSON object per line) or "text" (a readable line).
  consoleFormat: "json",
});
```

- **Defaults:** on with `"text"` lines when `NODE_ENV` is `"development"` (`gemi dev`); off with `"json"` lines otherwise. Set `console` explicitly to log to stdout in production.
- **`"json"`** writes `{"orderId":7,"timestamp":"…","level":"error","message":"Payment failed"}`: the metadata keys at the top level, then `timestamp`, `level` and `message`, which win over metadata keys of the same name. Railway and most log platforms parse such lines into structured, filterable fields.
- **`"text"`** writes `2026-10-11T09:00:00.000Z ERROR Payment failed {"orderId":7}`.
- An `Error` in the metadata is written with its `name`, `message`, `stack` and `cause`, so `Log.error("Payment failed", { err })` keeps the stack.
- Inside a request, a console line carries the request's `method` and `path`, never its headers, query string or body.

### Request metadata

An entry logged inside a request carries an allow-list of request fields, in the log file and in the entry `onLogCreated` gets: `method`, `path`, `userAgent`, and `requestId` when the request has an `x-request-id` header. The query string, headers and body are left out.

`requestFields` opts into more, and `redactHeaders` names more headers to hide:

```typescript
// app/config/log.ts
import { defineLogConfig } from "gemi/services";

export default defineLogConfig({
  // "url": the full URL, query string included. "headers": the headers as a plain object.
  requestFields: ["url", "headers"],
  // Redacted on top of the defaults below. Any case.
  redactHeaders: ["x-tenant-token"],
});
```

- `cookie`, `set-cookie`, `authorization`, `proxy-authorization` and `x-api-key` are always written as `"[redacted]"`; `redactHeaders` adds to that list and cannot shorten it.
- The request body is never logged.
- `requestFields` does not change the console sink, which only ever carries `method` and `path`.

## Meta

`Meta` sets page metadata for the current request — used during SSR to populate `<head>` tags and Open Graph data. It writes to the request context, not to a container binding.

- `Meta.title(title)` — set the page title.
- `Meta.description(description)` — set the meta description.
- `Meta.openGraph(params)` — set Open Graph tags and `twitter:card`. `image` is optional; without one the card is `summary`. `siteName`, `twitterTitle` and `twitterDescription` are rendered only when set; `null` leaves out `twitterImageAlt|Width|Height`.
- `Meta.htmlAttributes({ lang, dir })` — the `<html>` attributes the layout receives as `htmlAttributes` (default: the request's locale and its direction).
- `Meta.canonical(url)` — a `<link rel="canonical">`.
- `Meta.robots(content)` — a `<meta name="robots">`, e.g. `"noindex, nofollow"`.
- `Meta.alternates([{ hrefLang, href } | { type, href }])` — `<link rel="alternate" hreflang>` for each language the page exists in, or `<link rel="alternate" type>` (no `hreflang`) for the page in another format, e.g. `text/markdown`.
- `Meta.tags([{ name | property, content }])` — extra `<meta>` tags, e.g. a per-site verification token. Calls add up; a client-side navigation replaces them.
- `Meta.fonts([{ family, src, weight?, style?, stretch?, display?, unicodeRange?, preload? }])` — `@font-face` rules, and `<link rel="preload" as="font">` for the fonts marked `preload` (see [Fonts](./static-views-and-islands.md#fonts)).

```typescript
import { Meta } from "gemi/facades";

Meta.title("Order #1234");
Meta.description("Your order summary");
Meta.openGraph({ title: "Order #1234", image: "https://..." });
```

See [Views & Layouts](./views-and-layouts.md) for rendering and the client `<Head />`/`OpenGraphImage` helpers.

## Cookie

`Cookie` reads and writes cookies on the current request/response. (It is a plain object, not a class, but is used the same way.)

- `Cookie.set(name, value, options)` — set a cookie. `options` is the standard cookie option set (`expires`, `secure`, `httpOnly`, …).
- `Cookie.setIfAbsent(name, value, options)` — set only if the request doesn't already have that cookie; returns `false` if it was already present, `true` otherwise.
- `Cookie.delete(name)` — remove a cookie.

```typescript
import { Cookie } from "gemi/facades";

Cookie.set("theme", "dark", {
  expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
  httpOnly: false,
  secure: true,
});
```

> **Note:** To read incoming cookies inside a controller, use the request object (`req.cookies.get("...")`). `Cookie` is primarily for writing the response cookies.

## Redis

`Redis` gives ergonomic access to the app's Redis client (Bun's built-in `RedisClient`). It fronts `RedisManager` (token `redis`).

- `Redis.client` — the full Bun `RedisClient` (hashes, sets, sorted sets, pub/sub, pipelining, …).
- `Redis.get(key)`, `Redis.set(key, value)`, `Redis.del(...keys)`, `Redis.exists(key)`, `Redis.incr(key)`, `Redis.expire(key, seconds)`, `Redis.ttl(key)` — shortcuts for the most common string commands.

```typescript
import { Redis } from "gemi/facades";

await Redis.set("visits", "0");
await Redis.incr("visits");
await Redis.expire("visits", 3600);

// Reach for the full client for anything beyond the shortcuts:
await Redis.client.hset("user:1", { name: "Ada" });
```

### Configuration

The connection is configured in `app/config/redis.ts`:

```typescript
import { defineRedisConfig } from "gemi/services";

export default defineRedisConfig({
  // Defaults to process.env.REDIS_URL (Bun falls back to
  // redis://localhost:6379 when unset).
  url: process.env.REDIS_URL,

  // Optional Bun RedisOptions: TLS, timeouts, auto-reconnect, ...
  options: {},
});
```

Then list the slice on your kernel so it reaches the container:

```typescript
// app/kernel/Kernel.ts
import { Kernel } from "gemi/kernel";
import redis from "../config/redis";

export default class extends Kernel {
  config = { redis /* , ...the other slices */ };
}
```

### Outages

The client starts connecting when it is first asked for. When Redis goes away, Bun's client retries on its own, and gives up for good after a connect timeout or `maxRetries` failed reconnects: from then on its commands fail at once, even after Redis is back. `RedisManager` covers that: an access to `Redis.client` that finds the client down (not connected, and not still making its first connection) closes it and builds a new one. It waits 0.5 s first, so a blip Bun's own reconnect covers costs nothing, and the wait doubles up to 10 s with each new client that fails to connect, so a Redis that stays down is tried at most every 10 s. Everything gemi runs on this connection (`RedisRateLimiter`, the `"redis"` cache store, `RedisNonceStore` and `RedisReceiptStore`, the `Redis` facade) recovers the same way. Read `Redis.client` each time instead of keeping it: a kept reference may be a client that was replaced and closed. A client you build yourself is not covered.

See [Configuration](./configuration.md) and [Project Structure](./project-structure.md).

## Cache

`Cache` fronts `CacheManager` (token `cache`): values kept for a while, in memory or in Redis (`app/config/cache.ts`).

- `Cache.get(key)`, `Cache.set(key, value, ttl?)`, `Cache.has(key)`, `Cache.delete(key)`, `Cache.pull(key)`, `Cache.flush()`.
- `Cache.remember(key, ttl, compute)` — the cached value, or `compute`'s, stored.
- `Cache.tags(...tags)` — the same methods on values that `Cache.tags(...).flush()` drops together.

```typescript
import { Cache } from "gemi/facades";

const plan = await Cache.remember(`plan:${hash}`, "24h", () => planner.plan(input));
```

See [Cache](./cache.md).

## Runs

`Runs` fronts `RunManager` (token `runs`): tracked background runs with a status, progress, a deadline, and waiting over the change feed (`app/config/runs.ts`).

- `Runs.create(options)`, `Runs.get(id)`, `Runs.list(filter)`.
- `Runs.start(id)`, `Runs.progress(id, progress)`, `Runs.complete(id, result)`, `Runs.fail(id, error)`, `Runs.cancel(id)`: compare-and-set, `null` once the run has ended.
- `Runs.execute(id, fn)`: runs `fn` as the run's work and settles the run from its outcome.
- `Runs.wait(id, { timeout })`, `Runs.subscribe(id)`, `Runs.stream(req, id)`, `Runs.cursor(id)`, `Runs.channel(id)`.
- `Runs.sweep()`, `Runs.prune(olderThan)`.

```typescript
import { Runs } from "gemi/facades";

const run = await Runs.create({ kind: "page-build", deadline: "10m" });
const done = await Runs.wait(run.id, { timeout: "2m" });
```

See [Runs](./runs.md).

## Hooks are config, not provider methods

Laravel puts a lot of per-subsystem customization in a provider's `boot()`. gemi deliberately does not: subsystem hooks are **callbacks on the config slice**, so they sit next to the settings they modify and require no provider at all.

```typescript
// app/config/mail.ts
import { defineMailConfig } from "gemi/services";

export default defineMailConfig({
  // Rewrite or drop recipients before every send — staging safety net.
  filterRecipients: (emails) =>
    process.env.NODE_ENV === "production" ? emails : ["dev@example.com"],
});
```

```typescript
// app/config/log.ts
import { defineLogConfig } from "gemi/services";

export default defineLogConfig({
  maxFileSize: 1024 * 1024 * 10,
  console: "info", // also write to stdout/stderr, see Log above
  onLogCreated: async (entry) => {
    if (entry.level === "error") await notifySlack(entry);
  },
  onLogFileClosed: async (file) => {
    await archive(file);
  },
});
```

The same applies to `extendSession` and the `onSignIn`/`onSignUp`/`onForgotPassword` hooks in `app/config/auth.ts`, `detectLocale`/`onLocaleChange` in `app/config/translation.ts`, and `onRequestStart`/`onRequestEnd`/`onRequestFail` in `app/config/route.ts`.

Providers are for **bindings**. Write one when you want your own service in the container — and give it a facade if you want static access to it:

```typescript
// app/providers/AppServiceProvider.ts
import { ServiceProvider } from "gemi/support";
import { Billing } from "../services/Billing";

export default class AppServiceProvider extends ServiceProvider {
  register() {
    this.app.singleton(Billing, () => new Billing(this.app.config.get("billing", {})));
  }

  async boot() {
    // Every provider has registered by now, so resolving is safe here.
  }
}
```

```typescript
// app/kernel/Kernel.ts
import AppServiceProvider from "../providers/AppServiceProvider";

export default class extends Kernel {
  config = { /* ... */ };
  providers = [AppServiceProvider];
}
```

App providers run after the framework's, so a binding here overrides a framework binding of the same token.

```typescript
// app/facades/BillingFacade.ts
import { Facade } from "gemi/facades";
import { Billing } from "../services/Billing";

export class BillingFacade extends Facade {
  static getFacadeAccessor() {
    return Billing; // requires `static token = "billing"` on the class
  }

  static charge(amount: number) {
    return this.getFacadeRoot().charge(amount);
  }
}
```

## RateLimiter

`RateLimiter` is the rate limiter behind the `rate-limit` middleware, callable directly — for budgets that do not belong to a route.

- `RateLimiter.consume(key, { limit, window, cost })` — records one hit against `key` and reports whether it fits. `window` is in **seconds**; `limit` and `window` default to the values in your `ratelimiter` config slice, and `cost` defaults to `1`.
- `RateLimiter.enforce(key, { limit, window, cost }, message?)` — the same, but over budget it throws `RateLimitExceededError`, the `rate-limit` middleware's 429 (`Retry-After`, `{ error: { kind: "rate_limit", message, status: 429, retryAfter } }`). `message` is a string or a function of the result; it defaults to "Rate limit exceeded". Within budget it returns the result.

```typescript
import { RateLimiter } from "gemi/facades";

const result = await RateLimiter.consume(`reset-password:${email}`, {
  limit: 3,
  window: 3600,
});

if (!result.allowed) {
  return { error: `Try again in ${Math.ceil(result.retryAfter / 1000)}s` };
}
```

The result carries `allowed`, `limit`, `remaining`, `resetAt` (epoch ms) and `retryAfter` (ms) — enough to build `X-RateLimit-*` headers or a user-facing message. Counting happens in whichever driver the provider is configured with (in-memory by default, Redis when you run more than one instance), so the same call is process-local in development and shared in production.

```typescript
await RateLimiter.enforce(`publish:${user.id}`, { limit: 10, window: 3600 }, "You can publish 10 times an hour.");
```

See [Rate limiting](./middleware.md#rate-limiting) for drivers and configuration.

## Crypt

`Crypt` encrypts and decrypts strings with the app's encryption keys (`app/config/encryption.ts`) — the same keys and envelope as [encrypted columns](./orm.md#encrypted-columns), for a secret that is not a column.

- `Crypt.encrypt(plaintext)` — encrypts under the current key and returns a `v1:<keyId>:…` string.
- `Crypt.decrypt(value)` — decrypts under whichever configured key the value names. Throws `DecryptionError` for anything it cannot authenticate; it never returns its input.
- `Crypt.needsReencryption(value)` — whether a value is under an older key (or not encrypted at all).

```typescript
import { Crypt } from "gemi/facades";

const sealed = Crypt.encrypt(webhookSecret);
const webhookSecret = Crypt.decrypt(sealed);
```

Without a configured key, both throw `EncryptionKeyError`.

## Connections

`Connections` reaches the OAuth connections users have made to providers in `auth.connections`, to call those providers' APIs on their behalf. See [OAuth connections](./authentication.md#oauth-connections).

- `Connections.for(user, provider)` — the user's connection, or `null`. `connection.fetch(path)` sends the bearer token to the provider's `apiBaseUrl`, refreshing it when it is about to expire and retrying once after a 401.
- `Connections.list(user)` — every connection the user has.
- `Connections.save(user, provider, tokens)` — stores tokens obtained some other way.
- `Connections.fake(handlers)` / `Connections.restore()` — for tests: connections in memory, each provider's API answered by its handler.

```typescript
import { Connections } from "gemi/facades";

const figma = await Connections.for(user, "figma");
const res = await figma?.fetch(`/v1/files/${fileKey}`);
```

## Broadcast

`Broadcast` pushes change hints to the WebSocket clients on a channel. See [Broadcasting](./broadcasting.md).

- `Broadcast.to(pattern, params).emit(event, data)`: to a channel a `ChannelRouter` declares. Inside a transaction it waits for the commit.
- `Broadcast.toUser(user).emit(...)`: to the user's own channel, `user.<id>`.
- `Broadcast.toOthers(req).to(...)`: skips the sender's socket.
- `Broadcast.revoke({ user } | { channel, params })`: `{ user }` closes the user's sockets, which reconnect as whoever they are now; `{ channel, params }` authorizes every subscription to the channel again and denies only the ones now refused.
- `Broadcast.fake()`: for tests, records emits; call `restore()` after.

```typescript
import { Broadcast } from "gemi/facades";

Broadcast.to("site.:siteId", { siteId: site.publicId }).emit("changed", { pages: ["/about"] });
```

## Related

- [Authentication](./authentication.md)
- [Navigation](./navigation.md)
- [File Storage](./file-storage.md)
- [Data Fetching](./data-fetching.md)
- [Internationalization](./i18n.md)
- [Views & Layouts](./views-and-layouts.md)
- [Configuration](./configuration.md)
- [Broadcasting](./broadcasting.md)
