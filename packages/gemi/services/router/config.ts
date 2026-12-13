import type { JSX } from "react";
import type { HttpRequest } from "../../http/HttpRequest";
import type { DefaultViewMeta } from "../../http/Metadata";
import type { ApiRouter } from "../../http/ApiRouter";
import type { ChannelRouterClass } from "../../http/ChannelRouter";
import type { McpRouter } from "../../http/McpRouter";
import type { McpRemoteFileOptions } from "../mcp/McpRegistry";
import type { McpRemoteHttpConfig } from "../mcp/http/McpHttpServer";
import type { StaticViewOptions, ViewRouter } from "../../http/ViewRouter";
import type { StreamSummary } from "./ServerQueryStore";
import type { StrictCspOptions } from "./contentSecurityPolicy";

// Config key: `route.api`. Derived from `ApiRouterServiceProvider`.
export interface ApiRouteConfig {
  // `typeof ApiRouter`, not `new () => ApiRouter`: route flattening identifies
  // nested routers by the static `__brand`, which a bare construct signature
  // does not carry.
  rootRouter: typeof ApiRouter;

  /**
   * An api router whose routes are served at their own path, outside `/api`
   * (#1426): its `"/mcp": this.mcp(Endpoint)` answers `POST /mcp`, its
   * `"/search": this.get(...)` answers `GET /search`. They are api routes in
   * every other way: per-method handlers and middleware, CORS, the hooks
   * below. A path one of them declares belongs to the api for every method
   * (one it does not declare answers 405), ahead of the views; every other
   * path still goes to the views. Its paths may not be under `/api`,
   * `/assets` or `/__gemi__`. Not inherited by a `route.domains` group that
   * brings its own `api`.
   */
  unprefixedRouter?: typeof ApiRouter;

  onRequestStart?: (req: HttpRequest) => void | Promise<void>;
  onRequestEnd?: (req: HttpRequest) => void | Promise<void>;
  onRequestFail?: (req: HttpRequest, error: any) => void | Promise<void>;
}

/** See `ViewRouteConfig.localeRouting`. */
export type LocaleRouting = "prefix" | "off";

/** See `ViewRouteConfig.theme`. */
export interface ThemeConfig {
  /**
   * The theme for a visitor who has not picked one. Unset (the default), gemi
   * leaves `<html>` alone until they do, so an app's own class stays.
   */
  default?: "light" | "dark" | "system";
  /** The cookie the visitor's choice is stored in. Defaults to `"theme"`. */
  cookie?: string;
}

// Config key: `route.view`. Derived from `ViewRouterServiceProvider`.
export interface ViewRouteConfig {
  root: (props: any) => JSX.Element;
  rootRouter: new () => ViewRouter;

  /**
   * Whether a client-side navigation may skip the handlers of the layout
   * segments the client already has mounted, rather than re-running the whole
   * chain for every route below a layout.
   *
   * Set to `false` to run every handler on every navigation. Prefer
   * `alwaysRun()` on the one layout that needs it — this switch is for when an
   * app cannot audit them all at once.
   */
  partialRendering?: boolean;

  /**
   * How these views take part in locale routing when `translation`
   * configures `supportedLocales`. Set it on a `route.domains` group's `view`
   * to opt that host out (e.g. user-published sites that are not the app's
   * own UI), or with the `"no-locale"` middleware directive on one router or
   * route.
   *
   * - `"prefix"` (default): URLs carry the locale (`/tr-TR/about`), and a
   *   visitor whose cookie or `Accept-Language` names another locale is
   *   redirected to it.
   * - `"off"`: URLs never carry a locale and nothing redirects. A first
   *   segment like `/tr-TR` is an ordinary path. Nothing is detected from the
   *   cookie or `Accept-Language`, and no `i18n-locale` cookie is set. The
   *   request renders in `translation.defaultLocale` unless `detectLocale`
   *   or middleware (`Lang.setLocale(locale, { cookie: false })`) picks one.
   */
  localeRouting?: LocaleRouting;

  /**
   * The locale of a request to these views when they are out of locale
   * routing (`localeRouting: "off"`, required), e.g. from `?locale=` or
   * `Accept-Language` (#1092). It runs for every document and `.json`
   * request of these views before their middleware, matched or not, so the
   * not-found page (`notFound`, `onNotFound`) and `meta` see it too.
   *
   * What it returns is matched against `translation.supportedLocales` like
   * a URL's locale (`resolveLocale`: exact, then same language, so `de`
   * names `de-DE`); `null` or no match leaves `translation.defaultLocale`.
   * It sets no `i18n-locale` cookie, so a static page stays one body per
   * URL. Middleware may still override it with
   * `Lang.setLocale(locale, { cookie: false })`. A `route.domains` group's
   * `view` inherits it or sets its own.
   */
  detectLocale?: (
    req: HttpRequest,
    locales: { supportedLocales: string[]; defaultLocale: string },
  ) => string | null | undefined | Promise<string | null | undefined>;

  /**
   * The theme script gemi renders before the body and `useTheme()`.
   *
   * The visitor's choice is stored in a cookie (`useTheme().setTheme`), which
   * the inline script applies before first paint (the `light`/`dark` class
   * and `color-scheme` on `<html>`) and the server reads, so `useTheme()`
   * renders the same theme on the server as in the browser. A middleware or
   * handler can set that cookie (e.g. from the account) to choose for them.
   *
   * gemi only touches the `light`/`dark` classes when it has a theme to apply
   * (a stored choice or `default`); otherwise `<html>` is left as the app
   * rendered it. `false` drops the script for these views altogether, for an
   * app that runs its own theme or a host group (`route.domains`) whose pages
   * keep their own look; the `"no-theme"` middleware directive does the same
   * for one router or route.
   */
  theme?: ThemeConfig | false;

  /**
   * Runs when a request renders the app's `404` view instead of a route: a
   * path no route matches, a missing record (`RecordNotFoundError`,
   * `FileNotFoundError`), a refusal (`status` 403 or 404) or a feature gate.
   * It runs where a route's handler would, after middleware, for the document
   * and for a client navigation, so this is where the `404` page gets its
   * title and other metadata (`Meta.title(...)`), which otherwise stay
   * gemi's defaults. A `route.domains` group's `view` can set its own.
   *
   * With `notFound` set, what it returns is the props of `notFound.view` on
   * the document (e.g. the tenant's name and logo for a branded page). It is
   * not used otherwise: the app's hydrated `404` view takes no props.
   *
   * With `localeRouting: "off"`, the not-found page renders in the locale
   * current when the request ended (#1099), so `Lang.setLocale(locale,
   * { cookie: false })` here (or in a handler before it threw) sets it: its
   * `useDictionary`, its `lang` and the default `meta` follow it, matched
   * pages keep theirs. On locale-routed views the URL decides.
   */
  onNotFound?: (
    req: HttpRequest,
    info: { status: number },
  ) => void | Record<string, unknown> | Promise<void | Record<string, unknown>>;

  /**
   * These views' own not-found page, served as a static document (#828),
   * instead of the app's hydrated `404` view. Meant for a `route.domains`
   * group whose pages are `.static()` with their own `layout`: a missing
   * page answers in the same spirit, with no app bundle.
   *
   * It answers every document request that would render the `404` view: a
   * path no route matches, a handler or middleware that throws
   * `NotFoundError`, `FileNotFoundError` or `RecordNotFoundError`, a refusal
   * (403, under its own status) and a feature gate. The view's props are what
   * `onNotFound` returns.
   *
   * `static` takes the options of `.static()`; `layout` is the document
   * layout, and `cacheControl` applies to an unmatched path only (a refusal
   * or a missing record is sent `no-store`, a gated route none). A
   * client-side navigation from a hydrated page still lands on the app's
   * `404` view: the client router has only that one.
   */
  notFound?: { view: string; static: StaticViewOptions };

  /**
   * The app-wide default title, description and Open Graph tags (#1042), for
   * a view whose handlers set none: a view with no handler, one whose handler
   * never calls `Meta.title`, and the `404` view when `onNotFound` sets none.
   * Without it such a page is titled `"Gemi App"`.
   *
   * Field by field: a handler's `Meta.title` keeps its title and the page
   * still gets this `description` and `openGraph`. A function runs per
   * request after the handlers (and `onNotFound`), so it can read the
   * request and the locale, e.g. for a translated default. A `route.domains`
   * group's `view` inherits it or sets its own.
   */
  meta?: DefaultViewMeta | ((req: HttpRequest) => DefaultViewMeta | Promise<DefaultViewMeta>);

  /**
   * Whether the files the build copied out of `public/` (`/robots.txt`,
   * `/favicon.ico`, ...) are served on these views' hosts (#1015). `false`
   * hands those paths to these views' routes instead, e.g. a `route.domains`
   * group whose `/robots.txt` is a route of its own while the root keeps the
   * static file. `/.well-known/*` and the build's `/assets/*` are served
   * either way. A group inherits the root's value or sets its own.
   * Default: `true`.
   */
  publicFiles?: boolean;

  /**
   * Whether these views' routes may answer under `/assets` (#1015). The build
   * output is still served first, so the pages' own chunks, islands and
   * fonts load; a path under `/assets` the build has no file for reaches the
   * routes instead of gemi's `404`. A missing `/assets/*.js` (or `.mjs`)
   * chunk keeps gemi's reload stub, so a route there is never reached. With
   * it the boot no longer refuses routes under `/assets`. Meant for a
   * `route.domains` group with a URL space of its own there (e.g. legacy
   * media URLs). A group inherits the root's value or sets its own.
   * Default: `false`.
   */
  assetRoutes?: boolean;

  /**
   * Sends `Access-Control-Allow-Origin: *` with the build's files under
   * `/assets` on these views' hosts (#1311), so a page in another origin can
   * load them as module scripts and fonts. Needed when a view is embedded in a
   * sandboxed frame (`sandbox="allow-scripts"` without `allow-same-origin`, or
   * a document sent with `Content-Security-Policy: sandbox`): the frame's
   * origin is opaque, so its module scripts and `import()`s are cross-origin
   * CORS requests with `Origin: null`, and an island never hydrates without
   * the header. It also lets a page on another origin load chunks served from
   * this one.
   *
   * Only the build output: never a route, a view's document or data, or a
   * file copied out of `public/` to the root. No
   * `Access-Control-Allow-Credentials` is sent, so no cookie-bearing read is
   * allowed. Off by default because it makes the client bundle readable by
   * script on any website, which matters for an app on a private network. A
   * `route.domains` group inherits the root's value or sets its own, so only
   * the hosts that are embedded need it. Default: `false`.
   */
  assetCors?: boolean;

  /**
   * Whether browsers and Google Search may translate these views (#1087).
   * `<Head />` renders `<meta name="google" content="notranslate">` unless
   * this is `true`. Meant for a `route.domains` group of public content (a
   * storefront, published sites), which inherits the root's value or sets its
   * own. A handler's `Meta.translate(allow)` wins over it. Default: `false`.
   */
  translate?: boolean;

  /**
   * Sends a strict Content Security Policy with these views' documents
   * (#1195): `script-src 'nonce-…' 'strict-dynamic' 'self' https: 'unsafe-inline'; object-src 'none';
   * base-uri 'self'`. The nonce is the request's (`cspNonce()`), which gemi
   * puts on every inline script it renders, so a hydrated page runs with no
   * `'unsafe-inline'`. A static view (`.static()`) gets the hashes of the
   * scripts gemi inlined instead of a nonce, so it stays cacheable.
   *
   * `{ reportOnly: true }` sends it as `Content-Security-Policy-Report-Only`,
   * `{ reportUri }` adds a `report-uri`. A policy the app set itself (a
   * middleware's `Content-Security-Policy` header) wins. Inline scripts of
   * the app's own need `nonce={useCspNonce()}`. A `route.domains` group's
   * `view` inherits it or sets its own. Default: off.
   */
  csp?: boolean | StrictCspOptions;

  onRequestStart?: (req: HttpRequest) => void | Promise<void>;
  onRequestEnd?: (req: HttpRequest) => void | Promise<void>;
  onRequestFail?: (req: HttpRequest, error: any) => void | Promise<void>;

  /**
   * Fires when the response body actually closes — after the last streamed
   * chunk, not when the handler returns. Under streaming those are very
   * different moments: the handler returns at time-to-shell while queries keep
   * streaming for as long as the slowest one takes, so an APM span ended in the
   * handler under-reports every streamed request. End it here instead;
   * `summary` carries `shellAt`/`settledAt`, whether the stream deadline
   * aborted rendering, and per-query timings. Non-streamed responses (`.json`
   * payloads, `no-stream` routes, bot requests) report `shellAt === settledAt`.
   *
   * Although the body closes long after the handler returned, the dispatcher
   * re-enters the request's scopes around this hook — facades and `req.ctx()`
   * work here exactly as they do in the other lifecycle hooks.
   */
  onStreamComplete?: (
    req: HttpRequest,
    summary: StreamSummary,
  ) => void | Promise<void>;
}

// Config key: `route.mcp`. Optional: an app that exposes nothing to a model
// declares nothing.
export interface McpRouteConfig {
  // The app's `McpRouter`, normally `app/http/routes/mcp.ts`. Resolved against
  // the api routes at boot, so a stale reference fails the boot.
  router: new () => McpRouter<any>;
  /** Remote MCP callers (#762). */
  remote?: McpRemoteConfig;
}

/**
 * The MCP endpoint remote clients connect to (#762). Off unless `enabled`.
 * See `McpRemoteHttpConfig`.
 */
export interface McpRemoteConfig extends McpRemoteHttpConfig {
  /**
   * How a remote caller's file arguments are read: the largest file, and
   * whether an `https` URL may be fetched instead of base64 bytes (off by
   * default). See `McpRemoteFileOptions`.
   */
  files?: McpRemoteFileOptions;
}

// The routers one host group serves. Either may be left out, in which case the
// group serves the root `api` / `view` config for that side — the usual case
// for tenant subdomains, which run the same app with different data.
export interface DomainGroupRouters {
  api?: Partial<ApiRouteConfig> & Pick<ApiRouteConfig, "rootRouter">;
  view?: Partial<ViewRouteConfig> & Pick<ViewRouteConfig, "rootRouter">;
}

/** A group matched by its subdomain of `domains.root`. */
export interface SubdomainGroupConfig extends DomainGroupRouters {
  /**
   * The label(s) in front of `domains.root`. A fixed subdomain (`"admin"`,
   * `"eu.admin"`) matches exactly; a param subdomain (`":tenant"`) matches any
   * single label and hands it to the request as `req.domain.params.tenant`.
   * Fixed subdomains are tried before param ones.
   */
  subdomain: string;
  name?: never;

  /**
   * For a param subdomain: whether the value names something that exists. A
   * `false` answers the request with a 404 before any route runs, and keeps the
   * ask endpoint from approving a certificate for it.
   *
   * `req` is the request being routed — except on the ask path, where it is
   * the proxy's own request and says nothing about the host being judged. Read
   * `params`, not `req`'s host, headers or cookies, or a certificate decision
   * and a routing decision can disagree.
   */
  exists?: (
    params: Record<string, string>,
    req: Request,
  ) => boolean | Promise<boolean>;
}

/**
 * A group with no subdomain (#1402, #1014): it matches no host under
 * `domains.root`, and is reachable only through `custom.resolve`, either as
 * `custom.group` or by returning `{ group: name, params }`.
 */
export interface NamedGroupConfig extends DomainGroupRouters {
  /**
   * What `custom.group` and `custom.resolve` call it, and what
   * `req.domain.group` reads on its hosts. One identifier (`"shop-home"`):
   * a letter, then letters, digits, `-` or `_`.
   */
  name: string;
  subdomain?: never;
  exists?: never;
}

/**
 * One host group: a subdomain of `domains.root` (`subdomain`), or a group
 * only `custom.resolve` sends hosts to (`name`).
 */
export type DomainGroupConfig = SubdomainGroupConfig | NamedGroupConfig;

/**
 * What `custom.resolve` returns to serve a host as a group other than
 * `custom.group`. Recognised by `params` being an object, so a resolver that
 * returns plain params (all strings) is never mistaken for one.
 */
export interface CustomDomainMatch {
  /** The `subdomain` or `name` of a declared group. */
  group: string;
  /** That group's params, `req.domain.params` on the host. */
  params: Record<string, string>;
}

export interface CustomDomainConfig {
  /**
   * The group a resolved custom host is served as, unless `resolve` names
   * another: a group's `subdomain` (so `app.acme.com` runs exactly what
   * `acme.example.com` does) or its `name`.
   */
  group: string;

  /**
   * Maps a host outside `domains.root` to the params of `group`, or `null`
   * when the host is not one the app knows. Usually a database lookup;
   * answers are cached for `cacheTtlMs`.
   *
   * Return `{ group, params }` instead to serve the host as another declared
   * group, e.g. a zone's apex with routers of its own next to its tenants
   * (#1402). Naming a group that is not declared throws on that request.
   */
  resolve: (
    host: string,
  ) =>
    | Record<string, string>
    | CustomDomainMatch
    | null
    | Promise<Record<string, string> | CustomDomainMatch | null>;

  /** How long a `resolve` answer, hit or miss, is reused. Defaults to 60s; `0` disables. */
  cacheTtlMs?: number;

  /**
   * Serves every host `resolve` returned `null` for, instead of a 404. The ask
   * endpoint never approves a host on the strength of this group alone.
   */
  fallback?: DomainGroupRouters;
}

/**
 * `route.domains.trustProxy` in its long form: which header carries the host
 * the client addressed, which one its IP address, and what proves the proxy
 * sent them.
 */
export interface TrustProxyConfig {
  /**
   * The header the host is read from — the one the proxy in front writes the
   * client's host into. Defaults to `"x-forwarded-host"`.
   *
   * Name one the platform in front does not own. Behind a CDN that terminates
   * the customer's TLS and then a host like Railway, Render, Fly or Heroku,
   * the host overwrites `X-Forwarded-Host` with the `Host` it was reached by,
   * which the CDN had to rewrite to the app's own domain; the customer's host
   * only survives in a header the CDN adds, e.g. `X-Original-Host: ${http.host}`.
   */
  hostHeader?: string;

  /**
   * A header the proxy writes the client's IP address into, e.g.
   * `"x-client-ip"` set from Cloudflare's `CF-Connecting-IP`. On a request
   * that carries `secret`, its first entry replaces the address
   * `GEMI_TRUST_PROXY` settled on: gemi writes it into `X-Forwarded-For` (and
   * drops `X-Real-IP`) before the global middleware runs, so `clientIp(req)`
   * and every rate limit keyed on it see the visitor rather than the proxy.
   *
   * For a proxy whose request to the app is a new one (a Worker's `fetch()`),
   * so the client's address is not in `X-Forwarded-For` at all. Requires
   * `secret`: without proof the proxy sent it, any client that reaches the
   * app directly could pick its own address. A missing header, or one that
   * is not an IPv4/IPv6 address, changes nothing.
   */
  clientIpHeader?: string;

  /**
   * Trusts `hostHeader` and `clientIpHeader` only on a request that carries this header with this
   * value — a shared secret the proxy adds, so a client that reaches the app
   * directly, around the proxy, cannot name its own host. Without it the
   * request is routed by its own host, exactly as with `trustProxy` left out.
   *
   * `value` must be at least 16 characters and is compared in constant time.
   * The header is withheld from what a `proxy()` route forwards upstream.
   */
  secret?: { header: string; value: string };
}

/**
 * One entry of `route.domains.trustProxy` in its list form: a proxy that
 * proves itself with a secret of its own. Unlike the single-object form,
 * `secret` is required, and `hostHeader` has no default — an entry without
 * one only names the client's address and never moves the host.
 */
export interface TrustedProxyConfig {
  /**
   * The header this proxy writes the client's host into. Left out, a request
   * this entry claims is routed by its own `Host`.
   */
  hostHeader?: string;
  /** The header this proxy writes the client's IP address into. See {@link TrustProxyConfig.clientIpHeader}. */
  clientIpHeader?: string;
  /**
   * What proves this proxy sent the request: a header and the value it must
   * carry, at least 16 characters, compared in constant time and withheld
   * from `proxy()` upstreams. Each entry needs a secret value of its own.
   */
  secret: { header: string; value: string };
}

// Config key: `route.domains`. Optional: without it every host is served by
// the root routers, exactly as before.
export interface DomainsConfig {
  /**
   * The apex the subdomains hang off, e.g. `"example.com"` — `"localhost"` in
   * development, where `acme.localhost` resolves to loopback. Compared against
   * the request's hostname, so the port does not matter.
   */
  root: string;

  /**
   * Read the host from a header the proxy in front sets, rather than the
   * request URL. Only set it behind a proxy that overwrites that header, or a
   * client picks its own host.
   *
   * `true` reads `X-Forwarded-Host`. An object names the header, can make
   * trusting it depend on a shared secret the proxy sends, and can name a
   * header that carries the client's IP address — see {@link TrustProxyConfig}.
   *
   * A list trusts several proxies, each proven by its own secret: on each
   * request the first entry whose secret header is present and matches
   * decides both the host and the client's address, and the others are not
   * consulted. See {@link TrustedProxyConfig}.
   *
   * The scheme is read from `X-Forwarded-Proto` whether or not this is set.
   */
  trustProxy?: boolean | TrustProxyConfig | TrustedProxyConfig[];

  /**
   * Trust the proxy in front for the scheme only: `X-Forwarded-Proto` is
   * honoured even where gemi otherwise reads it only under `trustProxy` (an
   * MCP endpoint's OAuth issuer and resource). The host and the client's
   * address are untouched: `X-Forwarded-Host` and `X-Forwarded-For` follow
   * `trustProxy` alone.
   *
   * Set it behind a platform that terminates TLS and always overwrites
   * `X-Forwarded-Proto`, such as Railway, when no proxy in front can send
   * `trustProxy` a secret. Off by default.
   */
  trustProxyScheme?: boolean;

  groups?: DomainGroupConfig[];

  custom?: CustomDomainConfig;

  /**
   * Extra hosts the dev server (`gemi dev`) answers, besides the root and its
   * subdomains, which it always answers, and `localhost`, `*.localhost` and
   * IP addresses, which Vite always admits. Every other host gets a 403 from
   * Vite's host check, the guard against DNS rebinding. `gemi start` ignores it.
   *
   * List the custom domains you point at `127.0.0.1` in `/etc/hosts` to try
   * them locally, e.g. `["app.acme.test"]`. Vite's syntax: a leading `.`
   * admits the domain and every subdomain (`".acme.test"`).
   *
   * `true` turns the check off and the dev server answers any host, which lets
   * any web page you visit read the app's source through DNS rebinding. Avoid
   * it; gemi warns at boot when it is set.
   */
  devHosts?: readonly string[] | true;

  /**
   * Turns on the on-demand TLS ask endpoint, which a proxy calls to decide
   * whether to issue a certificate for a host.
   *
   * Left out, the path is not served at all — it answers the same 404 as any
   * other unrouted path. That is the default because the answer is exactly
   * "is this a tenant of yours", asked without a session: open to the
   * internet it enumerates tenant slugs and customer domains, and runs an
   * uncached `exists` or `resolve` per probe.
   *
   * `secret` must be at least 16 characters and is compared in constant time.
   * The proxy passes it as `?secret=`; anything else falls through unanswered,
   * so the endpoint cannot be probed for.
   */
  ask?: { secret: string };
}

// Config key: `route`. Covers both route dispatchers and the MCP registry.
export interface RouteConfig {
  api: ApiRouteConfig;
  view: ViewRouteConfig;
  mcp?: McpRouteConfig;
  domains?: DomainsConfig;
  /**
   * The app's `ChannelRouter`, normally `app/http/routes/channels.ts`: the
   * broadcast channels clients may subscribe to. Optional: without it every
   * subscription is refused, and emits still work.
   */
  channels?: ChannelRouterClass;
}

export function defineRouteConfig(config: RouteConfig): RouteConfig {
  return config;
}

// `rootRouter` / `root` have no defaults — the app must supply them; `unprefixedRouter` is optional.
export function apiRouteConfigDefaults(): Omit<
  Required<ApiRouteConfig>,
  "rootRouter" | "unprefixedRouter"
> {
  return {
    onRequestStart: () => {},
    onRequestEnd: () => {},
    onRequestFail: () => {},
  };
}

export function viewRouteConfigDefaults(): Omit<
  Required<ViewRouteConfig>,
  "root" | "rootRouter" | "meta" | "notFound" | "translate" | "detectLocale" | "csp"
> {
  return {
    partialRendering: true,
    localeRouting: "prefix",
    theme: {},
    publicFiles: true,
    assetRoutes: false,
    assetCors: false,
    onNotFound: () => {},
    onRequestStart: () => {},
    onRequestEnd: () => {},
    onRequestFail: () => {},
    onStreamComplete: () => {},
  };
}
