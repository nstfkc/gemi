# Subdomains & Custom Domains

By default, gemi routes on the path only: every host reaching the server is served by the same root routers. Declaring `route.domains` makes the host part of routing too. It gives an app:

- **Fixed subdomains** with their own routers. For example, `admin.example.com` can run a different api and different views from `example.com`.
- **A param subdomain**, such as `acme.example.com`. It runs the same app on every tenant's host, and the handler reads the tenant from `req.domain.params`.
- **Custom domains.** A resolver maps a host the app does not own, such as `app.acme.com`, onto a tenant. That host is then served exactly as `acme.example.com` would be, or by a group with routers of its own. A catch-all group can serve the hosts the resolver does not know.
- **An endpoint for on-demand TLS.** A proxy such as Caddy asks it before issuing a certificate for a new custom domain.

Route keys stay path-only, and routers do not change. Each host group simply has its own root routers.

## Declaring domains

`domains` sits next to `api` and `view` in `app/config/route.ts`:

```typescript
import { createRoot } from "gemi/client";
import { defineRouteConfig } from "gemi/services";

import RootApiRouter from "@/app/http/routes/api";
import RootViewRouter from "@/app/http/routes/view";
import AdminApiRouter from "@/app/http/routes/admin/api";
import AdminViewRouter from "@/app/http/routes/admin/view";
import RootLayout from "@/app/views/RootLayout";
import { Organization } from "@/app/models";

export default defineRouteConfig({
  api: { rootRouter: RootApiRouter },
  view: { rootRouter: RootViewRouter, root: createRoot(RootLayout) },
  domains: {
    root: process.env.ROOT_DOMAIN ?? "localhost",
    groups: [
      // A site of its own: its own api and its own views.
      { subdomain: "admin", api: { rootRouter: AdminApiRouter }, view: { rootRouter: AdminViewRouter } },
      // The app itself, once per tenant. No routers given, so it runs the root ones.
      {
        subdomain: ":tenant",
        exists: async ({ tenant }) => (await Organization.count({ where: { slug: tenant } })) > 0,
      },
    ],
    custom: {
      group: ":tenant",
      resolve: async (host) => {
        const org = await Organization.findFirst({ where: { customDomain: host } });
        return org ? { tenant: org.slug } : null;
      },
    },
  },
});
```

| Field | Type | Purpose |
| --- | --- | --- |
| `root` | `string` | The apex the subdomains hang off. Compared against the request's hostname, so the port does not matter. |
| `trustProxy` | `boolean \| { hostHeader?, clientIpHeader?, secret? } \| Array<{ hostHeader?, clientIpHeader?, secret }>` (default `false`) | Read the host from a header the proxy in front sets. `true` reads `X-Forwarded-Host`. Only set it behind a proxy that overwrites that header, or a client picks its own host. `clientIpHeader` also reads the client's IP address from the proxy. A list trusts [several proxies](#several-proxies), each with its own secret. See [Behind a proxy](#behind-a-proxy). |
| `trustProxyScheme` | `boolean` (default `false`) | Trust `X-Forwarded-Proto` for security origins too (an MCP endpoint's OAuth issuer), without `trustProxy`. Never moves the host or the client's address. See [Trusting only the scheme](#trusting-only-the-scheme). |
| `groups[].subdomain` | `string` | A fixed subdomain (`"admin"`, `"eu.admin"`), or one `:param` label (`":tenant"`). |
| `groups[].name` | `string` | Instead of `subdomain`: a group no host under `root` matches, reached only through `custom.resolve`. One identifier, e.g. `"shop-home"`. See [A custom host with routers of its own](#a-custom-host-with-routers-of-its-own). |
| `groups[].api` / `groups[].view` | route config | The group's own `rootRouter`, plus hooks if needed. Hooks default to the root's. Leave either out and the group serves the root one for that side. |
| `groups[].view.notFound` | `{ view, static }` | The group's own not-found page, a static document with its own layout, instead of the app's hydrated `404` view. See [A static not-found page of its own](./routing.md#a-static-not-found-page-of-its-own). |
| `groups[].view.detectLocale` | `(req, { supportedLocales, defaultLocale }) => string \| null` | With `localeRouting: "off"`: the locale of each request of the group, matched or not, e.g. from `?locale=`, so its not-found page reads `useDictionary` in it too. No cookie. See [Picking the locale of a group out of locale routing](./i18n.md#picking-the-locale-of-a-group-out-of-locale-routing). |
| `groups[].view.publicFiles` | `boolean` (default `true`) | `false`: the files copied out of `public/` are not served on the group's hosts, and their paths reach the group's routes. See [Static files on a group's hosts](#static-files-on-a-groups-hosts). |
| `groups[].view.assetRoutes` | `boolean` (default `false`) | `true`: the group's routes may answer under `/assets` where the build has no file. See [Static files on a group's hosts](#static-files-on-a-groups-hosts). |
| `groups[].view.assetCors` | `boolean` (default `false`) | `true`: the build's files under `/assets` are sent with `Access-Control-Allow-Origin: *` on the group's hosts, so the group's views can hydrate in a sandboxed frame. See [Embedding in a sandboxed frame](./static-views-and-islands.md#embedding-in-a-sandboxed-frame). |
| `groups[].view.translate` | `boolean` | `true` lets browsers and Google Search translate the group's pages: `<Head />` leaves out `<meta name="google" content="notranslate">`. See [Translation](./views-and-layouts.md#translation). |
| `groups[].exists` | `(params, req) => boolean \| Promise<boolean>` | For the param group only. A `false` answers `404` before any route runs. |
| `custom.group` | `string` | The `subdomain` (or `name`) of the group a resolved custom host is served as, unless `resolve` names another. |
| `custom.resolve` | `(host) => params \| { group, params } \| null` | Maps a host outside `root` to that group's params, or returns `null` for a host the app does not know. Return `{ group, params }` to serve the host as another declared group. |
| `custom.cacheTtlMs` | `number` (default `60000`) | How long a `resolve` answer is reused. Both hits and misses are cached. `0` disables the cache. |
| `custom.fallback` | `{ api?, view? }` | Serves every host `resolve` returned `null` for, instead of a `404`. |
| `ask` | `{ secret: string }` | Turns on the on-demand TLS endpoint below. Left out, that path is not served at all. |
| `devHosts` | `string[] \| true` (default `[]`) | Extra hosts `gemi dev` answers, besides `root` and its subdomains, e.g. the custom domains you point at `127.0.0.1` locally. A leading `.` admits the domain and its subdomains. `gemi start` ignores it. See [Development](#development). |

A malformed config fails the boot. That covers a `root` that is not a bare hostname — a scheme, a port or a
path in it would match no request at all — a subdomain or group name declared twice, a group with both or
neither of `subdomain` and `name`, a `name` that is not one identifier, `exists` on a named group, two param
subdomains, a `custom.group` that names no group, a negative `cacheTtlMs`, an `ask.secret` under 16 characters, `ask` on an app whose
param group has no `exists`, a `trustProxy` header that is not a header name, a `trustProxy.secret.value`
under 16 characters or unset, and a `trustProxy.clientIpHeader` without a `secret`. In the list form it
also covers an empty list, an entry without a `secret`, an entry with neither `hostHeader` nor
`clientIpHeader`, and two entries with the same secret value. The error names the entry, e.g.
`route.domains.trustProxy[1].secret.value`. A `devHosts` entry that is not a bare hostname (with an
optional leading `.`) fails the boot too: no scheme, port, path or `*`.

## How a host is matched

1. `root` itself is served by the root routers.
2. A subdomain of `root` is tried against the fixed subdomains first, as an exact match that may span several labels. After that it is tried against the param subdomain, which matches exactly **one** label and must pass `exists`.
3. Any other host goes to `custom.resolve`. A hit is served as `custom.group` with the params it returned, or as the group it named with `{ group, params }`. A miss goes to `custom.fallback` if there is one.
4. Whatever is left gets a `404` with the body `Unknown host`. The same happens to a subdomain of `root` that nothing matches: `a.b.example.com`, or an `exists` that said no.

> **Note:** with `route.domains` declared, **every** request needs a known host, including a load
> balancer's health check sent to the server's IP address. gemi's [built-in health
> route](./configuration.md#health-checks), `/__gemi__/health`, is answered before host matching,
> so point probes at it. For your own health route, use the root host or answer it from a global
> middleware, which also runs before host matching.

### A custom host with routers of its own

`custom.group` serves every resolved custom host with the same routers. Sometimes one host outside `root` needs routes of its own. A typical case is a second zone for your tenants, such as `*.shop.example`, whose apex `shop.example` is your own landing page and a shared catalog. Its `/search` and `/mcp` are not a store called "search", and adding them to the tenants' group would change what every tenant host answers.

Declare a group with a `name` instead of a `subdomain`, and have `custom.resolve` return `{ group, params }` for that host:

```typescript
domains: {
  root: "example.com",
  groups: [
    { subdomain: ":shop", exists: async ({ shop }) => /* … */ true },
    // No subdomain: `shop-home.example.com` does not reach it, only `custom.resolve` does.
    {
      name: "shop-home",
      api: { rootRouter: ShopHomeApiRouter },
      view: { rootRouter: ShopHomeViewRouter },
    },
  ],
  custom: {
    group: ":shop",
    resolve: async (host) => {
      if (host === "shop.example") return { group: "shop-home", params: {} };
      if (host.endsWith(".shop.example")) return { shop: host.slice(0, -".shop.example".length) };
      const org = await Organization.findFirst({ where: { customDomain: host } });
      return org ? { shop: org.slug } : null;
    },
  },
},
```

- A plain params object is still served as `custom.group`, so existing resolvers keep working. The long form is recognised by `params` being an object, so a param that happens to be called `group` is never mistaken for it.
- `req.domain.group` and `useDomain().group` read the group's `name` (`"shop-home"`). `custom` is `true`, as for any host outside `root`.
- Everything a group brings applies per group: its routes, hooks, not-found page and static-file settings.
- The answer is cached for `cacheTtlMs` with its group, and `forget(host)` drops both.
- Naming a group no one declared, or the root's (`""`) or the fallback's (`"*"`), throws on that request, and the error is not cached. The boot cannot check what a function will return, so test your resolver's hosts.
- The [TLS ask endpoint](#on-demand-tls-for-custom-domains) approves a host whichever group it resolves to.

A named group can also be `custom.group` itself, which gives an app a domain family that only `custom.resolve` reaches. Without one, a `:param` group with `exists: () => false` was the workaround.

### Api routes at the root of a group

A group's api lives under `/api`, and every other path goes to its views. When a host must answer a method-scoped address at its root, say `POST /mcp` for an MCP client and `GET /search` for a catalog search, give the group's `api` an `unprefixedRouter` ([API routes outside `/api`](./routing.md#api-routes-outside-api)):

```typescript
class ShopHomeRootApi extends ApiRouter {
  routes = {
    "/mcp": this.mcp(ShopHomeMcp).middleware(["rate-limit:120"]), // POST /mcp; GET and DELETE 405
    "/search": this.get(SearchController, "index").middleware(["rate-limit:60"]), // GET /search
  };
}

{
  name: "shop-home",
  api: { rootRouter: ShopHomeApiRouter, unprefixedRouter: ShopHomeRootApi },
  view: { rootRouter: ShopHomeViewRouter },
}
```

The group's `/api` routes, its views at every other path and the tenant hosts of `:shop` are unchanged. A group that brings its own `api` does not inherit the root `route.api`'s `unprefixedRouter`; a group that shares the root's api serves it too.

## Reading the domain in a handler

`req.domain` holds what the host said. `domain.params` is kept apart from `req.params`, which only ever holds the path's params:

```typescript
export class ProjectController extends Controller {
  async index(req = new HttpRequest()) {
    const tenant = req.domain?.params.tenant; // "acme" on acme.example.com and on app.acme.com
    return Project.findMany({ where: { organization: { slug: tenant } } });
  }
}
```

| Field | Value |
| --- | --- |
| `host` | The hostname, lowercased and without the port. |
| `group` | `""` for the root, the group's `subdomain` (`"admin"`, `":tenant"`) otherwise, and `"*"` for the fallback. |
| `params` | The param subdomain's value, or what `custom.resolve` returned. |
| `custom` | `true` for a host outside `root`. |

`req.domain` is `null` when the app declares no `route.domains`. A server-side query from a view runs against the api of the page's own group. A tool call an agent makes during a request carries the same domain as that request.

In a view, `useDomain()` returns the same fields:

```tsx
import { useDomain } from "gemi/client";

export default function Header() {
  const { params, custom } = useDomain();
  return <h1>{params.tenant}</h1>;
}
```

## Linking across hosts

The client router handles paths on the current host only. To link to another host, build an absolute URL. `Link` and `useNavigate` treat an absolute URL as a full page load, not a client-side navigation:

```tsx
import { Link, useDomain } from "gemi/client";

export default function AdminLink() {
  const { url } = useDomain();
  return <Link href={url({ subdomain: "admin" }, "/users")}>Admin</Link>;
}
```

`url(target, path)` keeps the protocol and port of the current page. `target` is `{ subdomain }`, or `{ host }` for a custom domain. On the server, `Url.forDomain` does the same, with typed params:

```typescript
import { Url } from "gemi/facades";

Url.forDomain({ subdomain: "acme" }, "/projects/:id", { id: project.id });
// "https://acme.example.com/projects/42"
```

Outside a request, in a job or an email, `Url.forDomain` takes the protocol from the app origin, `Url.origin()` (`HOST_NAME`, else `APP_URL`).

### The scheme of a link to another host

When you only have a host, a tenant's custom domain or a published app's subdomain, `Url.originFor` gives the origin to link to:

```typescript
Url.originFor("shop.acme.com", req);       // "https://shop.acme.com" when req came in over https
Url.originFor("acme.localhost:5173", req); // "http://acme.localhost:5173"
```

A loopback host (`localhost`, `*.localhost`, `127.x.x.x`, `::1`) is always `http`, since nothing in front of it serves TLS. Any other host gets the request's scheme, and `X-Forwarded-Proto` counts only from a trusted proxy: under [`trustProxyScheme`](#trusting-only-the-scheme), or `trustProxy` with its secret matching. A client therefore cannot turn the link, say one that carries a sign-in token, to `http://`. `request` defaults to the current request; outside one, the scheme is `Url.origin()`'s. A port in `host` is kept. `Url.isLoopback(host)` answers the loopback question on its own.

## Sessions across subdomains

By default, the session cookie belongs to the host that set it, so signing in on `acme.example.com` does not sign anyone in on `admin.example.com`. Set `cookieDomain` in `app/config/auth.ts` to share it:

```typescript
export default defineAuthConfig({
  cookieDomain: "root", // or a hostname, e.g. "example.com"
});
```

The cookie is scoped to the domain only on a request whose host is that domain or one of its subdomains. A browser refuses a cookie for another site's domain, so a **custom domain keeps its own session**, and users sign in on that host. Signing out clears both the shared cookie and any host-only cookie set before `cookieDomain` was turned on.

Worth knowing before turning it on: a browser sends a cookie scoped to `example.com` to **every** host under it, including ones the app does not serve. If `status.example.com`, `blog.example.com` or `docs.example.com` are hosted by someone else, they receive `access_token` on every request. Put third-party subdomains on a separate domain, or scope the cookie to a hostname rather than `"root"`.

The cookie is marked `Secure` when the request came in over `https` — through `X-Forwarded-Proto` if a proxy terminated TLS. Browsers drop a `Secure` cookie from a plain-http origin, so signing in over http works only on `localhost` and on the loopback roots below.

## Behind a proxy

Behind a proxy that rewrites `Host`, the request reaches the app addressed to the proxy's idea of it, not the client's. `trustProxy` tells gemi which header carries the host the client really addressed. That host then drives everything that reads the host: matching the group, `req.domain.host`, `useDomain()`, `Url.forDomain`, the session cookie's domain and the host the [remote MCP endpoint](./mcp.md) answers on.

```ts
domains: {
  root: "example.com",
  trustProxy: true, // read the host from X-Forwarded-Host
  // …
}
```

**Only set it behind a proxy that overwrites the header.** gemi cannot tell a header the proxy wrote from one the client sent, so if the client's copy gets through, the client picks the host it is served as. Anyone who can reach the app directly, around the proxy, can do the same.

The scheme is read from `X-Forwarded-Proto` whether or not `trustProxy` is set, so a cross-host link on a page served through a TLS-terminating proxy comes out `https://` without it. A forged scheme only spoils the forger's own links. Only `http` and `https` are accepted.

### Trusting only the scheme

An MCP endpoint's OAuth issuer and resource are security values, so gemi reads `X-Forwarded-Proto` for them only from a trusted proxy. Behind a platform that terminates TLS and always overwrites that header, such as Railway, with no proxy in front that could send a secret, set `trustProxyScheme`:

```ts
domains: {
  root: "example.com",
  trustProxyScheme: true, // X-Forwarded-Proto only; the host and client address are untouched
}
```

It trusts the scheme and nothing else: `X-Forwarded-Host` and `X-Forwarded-For` still follow `trustProxy` alone.

### A header of its own, and a shared secret

Some hosting platforms own `X-Forwarded-Host` themselves. Railway, Render, Fly and Heroku set it from the `Host` they were reached by. Put a CDN that terminates your customers' TLS in front of one, as with Cloudflare for SaaS, and the CDN has to rewrite `Host` to your app's own domain before the platform will route it. By the time the request reaches gemi, the customer's host is gone from both `Host` and `X-Forwarded-Host`.

The CDN can pass it on in a header of your choosing, and `hostHeader` names that header:

```ts
domains: {
  root: "example.com",
  trustProxy: {
    hostHeader: "x-original-host",
    secret: { header: "x-proxy-secret", value: process.env.PROXY_SECRET! },
  },
  groups: [{ subdomain: ":site", exists: async ({ site }) => … }],
  custom: { group: ":site", resolve: async (host) => … },
}
```

In Cloudflare that is a Request Header Transform Rule on the zone that sets `X-Original-Host` to the dynamic value `http.host` and `X-Proxy-Secret` to the secret, next to the Origin Rule that rewrites `Host` to the platform's domain. "Set" replaces whatever the client sent in either header.

| Field | Default | Purpose |
| --- | --- | --- |
| `hostHeader` | `"x-forwarded-host"` | The header the host is read from. It replaces `X-Forwarded-Host` rather than adding to it: with `hostHeader` set, `X-Forwarded-Host` is not read at all. Only its first comma-separated entry counts. |
| `secret.header` | — | The header the proxy sends the secret in. It must differ from `hostHeader`. |
| `secret.value` | — | At least 16 characters, compared in constant time. A missing or short value fails the boot, so an unset environment variable cannot quietly turn the check off. |

With `secret` set, `hostHeader` is trusted only on a request that carries the secret. **A request without it, or with a wrong one, is not refused: it is served by its own `Host`,** exactly as if `trustProxy` were left out. That is a host the client could have sent anyway, so it gains nothing, and the platform's health checks and its own domain for the app keep working. The platform's `*.up.railway.app` address, for instance, is outside `root` and no customer's, so it answers `404 Unknown host`, whatever `X-Original-Host` says.

Without `secret`, the platform's direct address is a way around the CDN: anyone who finds it can send `X-Original-Host: any-customer.com`. Set one whenever the app can be reached other than through the proxy.

The secret header is still visible to the app's own code. A `proxy()` route leaves it out of the headers it forwards upstream, but it forwards the client's other headers as before.

When the host header is absent or does not parse, the request's own `Host` is used. That lets one deploy be reached both through the CDN and directly on its own domains.

### The client's address

A proxy that makes a new request to the app, such as a Cloudflare Worker calling `fetch()`, does not pass the client's address on in `X-Forwarded-For`. The platform behind it appends the Worker's own address, so with [`GEMI_TRUST_PROXY`](./configuration.md#behind-a-proxy-gemi_trust_proxy) set, `clientIp(req)` returns one of a few Cloudflare addresses for every visitor. Every visitor then shares one rate-limit bucket.

The proxy knows the address (`CF-Connecting-IP` in a Worker) and can send it in a header of its own. `clientIpHeader` names that header:

```ts
domains: {
  root: "example.com",
  trustProxy: {
    hostHeader: "x-original-host",
    clientIpHeader: "x-client-ip",
    secret: { header: "x-proxy-secret", value: process.env.PROXY_SECRET! },
  },
  // …
}
```

```js
// The Worker
headers.set("X-Client-IP", request.headers.get("CF-Connecting-IP") ?? "");
headers.set("X-Proxy-Secret", env.PROXY_SECRET);
```

On a request that carries the secret, the first comma-separated entry of `clientIpHeader` becomes the client's address. gemi writes it into `X-Forwarded-For` as the only entry and drops `X-Real-IP`, as `gemi start` does. This happens before the global middleware, the broadcast socket upgrade and routing, so `clientIp(req)`, [rate limits](./middleware.md#rate-limiting), one-time-code limits, the MCP endpoints and `broadcast.maxConnectionsPerIp` see the visitor. Your code does not change.

- **It requires `secret`.** A host the client forges is one it could have sent anyway, but a forged address chooses its own rate-limit bucket. A `clientIpHeader` without a `secret` fails the boot.
- Without the secret, or with a wrong one, the header is ignored and the address is whatever `GEMI_TRUST_PROXY` settled on. The same applies when the header is missing or is not an IPv4 or IPv6 address. A value with a port (`203.0.113.9:443`, `[2001:db8::1]:443`) is read without it. Requests that reach the app directly keep working as before.
- An app that does not declare `route.domains` gets the same through the environment: see [`GEMI_CLIENT_IP_HEADER`](./configuration.md#a-trusted-client-ip-header-gemi_client_ip_header). With `route.domains`, that is the fallback for a request `trustProxy` names no client for. To trust two proxies, prefer a [list](#several-proxies), which keeps both in one place.
- It must be a header name, and it must differ from `hostHeader` and `secret.header`. The proxy has to **set** the header, not append to it, so a value the visitor sent cannot get through.

### Several proxies

`trustProxy` also takes a list, for an app that more than one proxy reaches. Each entry is a proxy that proves itself with a secret of its own. On each request, **the first entry whose secret header is present and matches wins**: its `hostHeader` and `clientIpHeader` are read, and the entries after it are not consulted.

A shop served through a Cloudflare Worker that calls Azure Front Door, next to a panel that Front Door serves directly:

```text
buyer -> Worker (X-Original-Host, X-Client-IP, X-Proxy-Secret) -> Front Door (X-Azure-ClientIP, X-Azure-FDID) -> app
user  -> Front Door (X-Azure-ClientIP, X-Azure-FDID) -> app
```

```ts
domains: {
  root: "example.com",
  trustProxy: [
    // The Worker. Listed first: its requests carry Front Door's FDID too, and
    // Front Door's X-Azure-ClientIP for them is the Worker's address.
    {
      hostHeader: "x-original-host",
      clientIpHeader: "x-client-ip",
      secret: { header: "x-proxy-secret", value: process.env.SHOP_PROXY_SECRET! },
    },
    // Front Door on its own. It reaches the app with the origin's own host in
    // `Host` and passes the client's host in X-Forwarded-Host.
    {
      hostHeader: "x-forwarded-host",
      clientIpHeader: "x-azure-clientip",
      secret: { header: "x-azure-fdid", value: process.env.FRONT_DOOR_ID! },
    },
  ],
  // …
}
```

- **Order matters.** Put the proxy furthest from the app first. A request that came through the Worker also carries Front Door's secret, so with Front Door listed first every buyer would get the Worker's address.
- **`secret` is required on every entry.** An entry without one would match every request and shadow the rest. Each entry needs a secret value of its own; two entries may share a secret header if their values differ.
- **Each entry names its own `hostHeader`.** An entry without one only proves the client's address and never moves the host, not even to `X-Forwarded-Host`: the request is routed by its own `Host`. (The single-object form keeps its `X-Forwarded-Host` default.) Behind a proxy that reaches the app on the origin's own host, as Front Door does, name the header that carries the client's host, or every request lands on the origin's hostname.
- **A later entry is not a fallback for an earlier one.** When the winning entry has no `clientIpHeader`, or its header is missing or not an address, the next entry's header is not read: for a request through the Worker, Front Door's header names the Worker. The address is then what [`GEMI_CLIENT_IP_HEADER`](./configuration.md#a-trusted-client-ip-header-gemi_client_ip_header) gives, if set, or else what `GEMI_TRUST_PROXY` settled on.
- **A request no secret matches** is routed by its own `Host`, and its address is what `GEMI_CLIENT_IP_HEADER` gives, if set, or else what `GEMI_TRUST_PROXY` settled on. A forged `X-Proxy-Secret` sent through Front Door therefore falls through to Front Door's entry.
- **Every entry's secret header is withheld** from what a `proxy()` route forwards upstream, on every request, whether or not it matched.

The single-object form behaves exactly as before. A one-entry list is the same as the object, except that the list entry requires `secret` and has no default `hostHeader`.

## On-demand TLS for custom domains

`GET /__gemi__/domains/ask?domain=<host>` answers `200` when the app serves that host in its own right, and `404` otherwise. "In its own right" means the host is the root, a declared subdomain, a param subdomain that passes `exists`, or a custom domain that `custom.resolve` accepts. A host only the fallback would serve gets a `404`, so the endpoint never approves certificates for arbitrary hosts.

**It is off until you configure it, and it needs a secret.** The question it answers is "is this host a tenant of yours", asked with no session, and each one costs your app an `exists` or `resolve` call. Served openly it enumerates your tenant slugs and tells anyone which companies are your customers.

```ts
domains: {
  root: "example.com",
  groups: [{ subdomain: ":tenant", exists: async ({ tenant }) => …  }],
  custom: { group: ":tenant", resolve: async (host) => … },
  ask: { secret: process.env.GEMI_DOMAIN_ASK_SECRET! },
}
```

The proxy passes the secret as `?secret=`. It is compared in constant time, and anything else — a wrong secret, no secret, or `ask` left out — falls through to ordinary routing, so the path answers exactly what any other unrouted path does and cannot be found by probing for it.

`ask` requires the param group to have an `exists`. Without one every label under the root matches, so the endpoint would approve a certificate for every name anyone connects with, and a scripted walk would spend the certificate authority's rate limit for your whole domain — after which no real tenant can get one either.

The endpoint is answered before host matching, so the proxy can call it on any host, `localhost` included. It does run after global middleware. With Caddy:

```
{
  on_demand_tls {
    ask http://localhost:5173/__gemi__/domains/ask?secret={env.GEMI_DOMAIN_ASK_SECRET}
  }
}

https:// {
  tls {
    on_demand
  }
  reverse_proxy localhost:5173
}
```

Caddy appends `&domain=<host>` to whatever URL you give it, so the secret goes in the configured URL. Caddy also keeps the original `Host` when it proxies, so `trustProxy` is not needed here — set it behind a proxy that rewrites `Host` (see [Behind a proxy](#behind-a-proxy)).

A host served only by `custom.fallback` is never approved, by design. Under on-demand TLS that means the fallback is reachable only over plaintext or with a certificate you already hold.

`custom.resolve` answers are cached for `cacheTtlMs`, and the cache evicts least-recently-used, so a burst of unknown hosts cannot flush your real customers out of it. Concurrent requests for the same cold host share one `resolve` call. `DomainResolver.forget(host)` drops one answer early — call it when a customer changes their domain, rather than waiting out the TTL.

## Static files on a group's hosts

Two kinds of path are answered before host matching, the same on every host:
the files the build copied out of `public/` (a `public/robots.txt` is
`/robots.txt` everywhere), and `/assets/*`, the client build's output, where
the router refuses routes at boot. A group whose hosts serve other content (a
storefront next to the app's panel) can take either over in its `view`:

```typescript
// app/config/route.ts
domains: {
  root: "example.com",
  groups: [
    {
      subdomain: ":shop",
      view: {
        rootRouter: ShopViewRouter,
        // `/robots.txt`, `/favicon.ico`, ... come from ShopViewRouter, not `public/`.
        publicFiles: false,
        // `/assets/products/42.jpg` can be a route of ShopViewRouter.
        assetRoutes: true,
      },
    },
  ],
  custom: { group: ":shop", resolve: resolveShop },
},
```

```typescript
// app/http/routes/shop.ts
export default class ShopViewRouter extends ViewRouter {
  routes = {
    "/robots.txt": this.file(ShopSeoController, "robots").middleware(["no-locale"]),
    "/assets/:path*": this.file(ShopMediaController, "legacy"),
    // ...
  };
}
```

- `publicFiles: false` hands every path that names a file in `public/` to the
  group's routes; a path with no route there gets the group's 404. The root,
  and every group that does not set it, keep serving the files.
  `/.well-known/*` is served on every host either way.
- `assetRoutes: true` lets the group's routers declare routes under
  `/assets`. The build's files are still served first, on every host, so the
  group's own pages load their chunks, islands and fonts; only a path the
  build has no file for reaches the routes. A missing `/assets/*.js` (or
  `.mjs`) keeps gemi's [reload stub](./configuration.md) for a chunk of
  another release, so a route there is never reached.
- `assetCors: true` sends the build's files under `/assets` with
  `Access-Control-Allow-Origin: *` on the group's hosts, for views embedded in
  a sandboxed frame or loaded from another origin. A route under `/assets`
  keeps its own headers. See
  [Embedding in a sandboxed frame](./static-views-and-islands.md#embedding-in-a-sandboxed-frame).
- All three are view config, so a group inherits the root `view`'s value unless it
  sets its own, and a group that brings no `view` serves what the root does.
  A custom domain is served as its `custom.group`.
- Other paths, `/image/*` for one, were never reserved: a group's routes
  answer them as they answer any path.
- The host is resolved for a static file request only when some group sets
  one of these options differently from the root, and only for a path that needs
  it. The resolution is reused by the route that answers.

## Development

`*.localhost` resolves to the loopback address in Chrome and Firefox, so with `root: "localhost"`, `acme.localhost:5173` and `admin.localhost:5173` work with no setup.

The dev server answers only the hosts it knows. Vite checks the `Host` of every request before the app sees it, and answers `403` to any other: that check is what stops a web page you visit from reading your app's source through DNS rebinding. It lets through:

- `root` and its subdomains;
- `localhost`, `*.localhost` and IP addresses (Vite admits these itself);
- the hosts in `devHosts`.

Custom domains are not let through on their own, even with `custom` set: the dev server cannot tell a customer's domain from a rebinding host, and with `custom.fallback` every host would resolve. To try a custom domain locally, point it at loopback in `/etc/hosts` and list it in `devHosts`:

```
# /etc/hosts
127.0.0.1 app.acme.test
```

```typescript
domains: {
  root: process.env.ROOT_DOMAIN ?? "localhost",
  groups: [{ subdomain: ":tenant", exists: async ({ tenant }) => /* … */ true }],
  custom: { group: ":tenant", resolve: async (host) => /* … */ null },
  // Only `gemi dev` reads it. ".acme.test" would admit acme.test and every subdomain.
  devHosts: ["app.acme.test"],
},
```

`http://app.acme.test:5173` then reaches the app, and `custom.resolve` maps it as it would in production; a host your dev data does not know still gets `custom.fallback` or a `404`. Restart `gemi dev` after changing `devHosts`: the dev server keeps its Vite across reloads.

`devHosts: true` turns the check off, so the dev server answers any host, and gemi warns at boot. Prefer listing the hosts. A tunnel (ngrok, Cloudflare Tunnel) that keeps its own hostname in `Host` needs that hostname listed too, e.g. `"my-app.ngrok-free.app"`.

Browsers differ on accepting a cookie scoped to `localhost` itself. To test a shared session across subdomains, use a root that resolves to loopback with its subdomains, such as `lvh.me`. That works over plain http because the session cookie is marked `Secure` by the request's scheme, not by whether the host is named `localhost`.

## Limits

- Typed routes cover the root routers. A group that runs the root routers, the usual tenant setup, is fully typed. A group with routers of its own, like `admin` above, has untyped `useQuery` and `Link` paths for now.
- The MCP router is served on the root group's api.
- `Url.absolute` keeps using `HOST_NAME`, because an OAuth redirect URI has to be one fixed host.

## See also

- [Routing](./routing.md): the routers each group runs.
- [Authentication](./authentication.md): `cookieDomain` and the session cookie.
- [Navigation](./navigation.md): `Link` and `useNavigate`.
- [Middleware](./middleware.md): global middleware, which runs before host matching.
