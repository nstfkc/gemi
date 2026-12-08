import { ApiRouteDispatcher } from "./ApiRouteDispatcher";
import { ViewRouteDispatcher } from "./ViewRouteDispatcher";
import { isApiPath } from "./apiPath";
import {
  DomainResolver,
  FALLBACK_GROUP,
  groupKey,
  ROOT_GROUP,
  secretMatches,
  type ResolvedDomain,
} from "./DomainResolver";
import type { AuthConfig } from "../../auth/config";
import type { ApiRouteConfig, DomainGroupRouters, DomainsConfig, ViewRouteConfig } from "./config";
import { requestDomain, setRequestDomain, withholdFromUpstream } from "../../http/requestDomain";
import { type ClientIpHeaderTrust, trustedHeaderClientIp } from "../../server/forwardedFor";

/**
 * Where a TLS proxy asks whether to issue a certificate for a host — Caddy's
 * `on_demand_tls { ask ... }`. Answered before host resolution, since the
 * proxy calls it on whatever host it reaches the app by.
 */
export const DOMAIN_ASK_PATH = "/__gemi__/domains/ask";

/**
 * How the servers serve static files to a request's host (#1015): see
 * `ViewRouteConfig.publicFiles` and `ViewRouteConfig.assetRoutes`, and
 * whether `/assets` files carry `Access-Control-Allow-Origin: *` (#1311,
 * `ViewRouteConfig.assetCors`).
 */
export interface StaticFilesPolicy {
  publicFiles: boolean;
  assetRoutes: boolean;
  assetCors: boolean;
}

export interface DomainDispatchers {
  api: ApiRouteDispatcher;
  view: ViewRouteDispatcher;
}

/**
 * One api/view dispatcher pair per `route.domains` group. A group that brings
 * no routers of its own shares the root's dispatcher for that side — the same
 * instance, not a copy — so a tenant subdomain running the root app costs
 * nothing extra and keeps the root's typed routes.
 */
export class DomainRouter {
  static token = "router.domains";

  /** `null` when the app declares no `route.domains`: every host is the root. */
  readonly resolver: DomainResolver | null;
  /** Whether hosts outside the root are served at all — `route.domains.custom` is set. */
  readonly acceptsCustomDomains: boolean;
  /**
   * The client-IP header trusted without `route.domains` —
   * `GEMI_CLIENT_IP_HEADER` and its secret (see `forwardedFor.ts`) — or `null`.
   */
  readonly clientIpTrust: ClientIpHeaderTrust | null;
  private readonly groups = new Map<string, DomainDispatchers>();
  /**
   * Whether any group serves static files differently from the root, so a
   * static file request has to resolve its host first. Without one, the
   * root's policy answers every request and no host is resolved for it.
   */
  private staticFilesVary = false;

  constructor(
    root: DomainDispatchers,
    config: {
      api: ApiRouteConfig;
      view: ViewRouteConfig;
      /** The app's `auth` config, for the `/auth` view routes of each group's dispatcher. */
      auth?: AuthConfig;
      domains?: DomainsConfig;
      clientIpTrust?: ClientIpHeaderTrust | null;
    },
  ) {
    this.groups.set(ROOT_GROUP, root);
    this.clientIpTrust = config.clientIpTrust ?? null;
    const { domains } = config;
    this.acceptsCustomDomains = Boolean(domains?.custom);
    if (!domains) {
      this.resolver = null;
      return;
    }
    this.resolver = new DomainResolver(domains);

    const build = (routers: DomainGroupRouters): DomainDispatchers => ({
      // The root's hooks carry over, its unprefixed routes do not: they are
      // the root api's paths, as its rootRouter is (#1426).
      api: routers.api
        ? new ApiRouteDispatcher({ ...config.api, unprefixedRouter: undefined, ...routers.api })
        : root.api,
      view: routers.view ? new ViewRouteDispatcher({ ...config.view, ...routers.view }, config.auth) : root.view,
    });
    for (const group of domains.groups ?? []) {
      this.groups.set(groupKey(group), build(group));
    }
    if (domains.custom?.fallback) {
      this.groups.set(FALLBACK_GROUP, build(domains.custom.fallback));
    }
    this.staticFilesVary = this.viewDispatchers().some(
      (view) =>
        view.publicFiles !== root.view.publicFiles ||
        view.assetRoutes !== root.view.assetRoutes ||
        view.assetCors !== root.view.assetCors,
    );
  }

  /**
   * How static files are served to `req`'s host (#1015): its group's view
   * config, or the root's for a host no group serves. Resolves the host (and
   * records it for `route`, which then reuses it) only when some group
   * differs from the root.
   */
  async staticFiles(req: Request): Promise<StaticFilesPolicy> {
    const view = (this.staticFilesVary ? await this.route(req) : null)?.view ?? this.dispatchers(null).view;
    return { publicFiles: view.publicFiles, assetRoutes: view.assetRoutes, assetCors: view.assetCors };
  }

  /**
   * Makes the address a proven proxy names the one the rest of gemi reads: the
   * only entry of `X-Forwarded-For`, with `X-Real-IP` dropped. The proxy is
   * the first `route.domains.trustProxy` entry whose secret matches (and that
   * names the client in its `clientIpHeader`) or, failing that,
   * `GEMI_CLIENT_IP_HEADER` + `GEMI_PROXY_SECRET_HEADER`/`GEMI_PROXY_SECRET`.
   * A request without the secret keeps the address `GEMI_TRUST_PROXY` settled
   * on. Idempotent. Lives here so the secret is withheld from `proxy()` routes
   * by the app's copy of gemi (see the note at the top of `app/App.ts`).
   */
  applyClientIp(req: Request): void {
    const trust = this.clientIpTrust;
    if (trust) {
      withholdFromUpstream(req, trust.secretHeader);
    }
    const ip =
      this.resolver?.trustedClientIp(req) ??
      (trust ? trustedHeaderClientIp(req.headers, trust) : null);
    if (!ip) {
      return;
    }
    req.headers.set("x-forwarded-for", ip);
    req.headers.delete("x-real-ip");
  }

  /**
   * Resolves `req`'s host group, records it for every `HttpRequest` built over
   * `req`, and returns that group's dispatchers — `null` when no group serves
   * the host. Lives here, not in `App.fetch`, because the request's domain
   * must be recorded by the app's copy of gemi, which is the one the handlers
   * read it back from (see the note at the top of `app/App.ts`).
   */
  async route(req: Request): Promise<DomainDispatchers | null> {
    if (!this.resolver) {
      return this.dispatchers(null);
    }
    // The proxies' secrets are for this app alone; a `proxy()` route forwards
    // the client's headers upstream, and must not hand them to whoever is
    // there. Every entry's header, not just the one that matched: a request
    // can carry several, as one that came through two trusted proxies does.
    for (const header of this.resolver.proxySecretHeaders) {
      withholdFromUpstream(req, header);
    }
    // `staticFiles` may have resolved it already, for the same request.
    const domain = requestDomain(req) ?? (await this.resolver.resolve(req));
    if (!domain) {
      return null;
    }
    setRequestDomain(req, domain);
    return this.dispatchers(domain);
  }

  /**
   * Answers a TLS proxy's on-demand "ask": 200 when `?domain=` names a host
   * the app serves in its own right, 404 otherwise. `null` when `req` is not
   * an ask, the app declares no `route.domains`, or `route.domains.ask` is
   * not configured or its secret does not match.
   *
   * Falling through on a bad secret rather than answering 401 is deliberate:
   * the reply to a wrong guess is then whatever the app answers for any
   * unrouted path, so the endpoint cannot be found by probing for it. The
   * answer it gives is "is this host a tenant of yours", which is worth
   * guarding — and each one costs the app an `exists` or `resolve` call.
   */
  async ask(req: Request): Promise<Response | null> {
    if (!this.resolver?.askSecret || req.method !== "GET") {
      return null;
    }
    const url = new URL(req.url);
    if (url.pathname !== DOMAIN_ASK_PATH) {
      return null;
    }
    if (!secretMatches(url.searchParams.get("secret"), this.resolver.askSecret)) {
      return null;
    }
    const host = url.searchParams.get("domain");
    const allowed = host ? await this.resolver.allows(host, req) : false;
    return new Response(null, { status: allowed ? 200 : 404 });
  }

  /**
   * Whether `req` is answered by the api: a path under `/api`, or one its
   * host group's `unprefixedRouter` declares (#1426). What shapes a global
   * middleware's break and the server's last-resort 500 (#1434), with the
   * same rule `App.fetch` routes by. The host is resolved only when some
   * group declares the path, so a page or a file costs nothing more.
   */
  async servesApi(req: Request): Promise<boolean> {
    const { pathname } = new URL(req.url);
    if (isApiPath(pathname)) {
      return true;
    }
    if (!Array.from(this.groups.values()).some((group) => group.api.servesUnprefixed(pathname))) {
      return false;
    }
    return (await this.route(req))?.api.servesUnprefixed(pathname) ?? false;
  }

  /** The dispatchers of `domain`'s group; the root's for `null`. */
  dispatchers(domain: ResolvedDomain | null): DomainDispatchers {
    return this.groups.get(domain?.group ?? ROOT_GROUP)!;
  }

  /** Every distinct view dispatcher, the root's first — for anything that has to know every view. */
  viewDispatchers(): ViewRouteDispatcher[] {
    return Array.from(new Set(Array.from(this.groups.values(), (group) => group.view)));
  }

  /**
   * Every distinct view dispatcher with the group key it is first served
   * under (`""` for the root, a subdomain or a group's name, `"*"` for the custom fallback), the
   * root's first. A group that reuses the root's view routes is not repeated.
   * For tooling that reports per route (`gemi stats`).
   */
  viewGroups(): Array<{ group: string; view: ViewRouteDispatcher }> {
    const seen = new Set<ViewRouteDispatcher>();
    const groups: Array<{ group: string; view: ViewRouteDispatcher }> = [];
    for (const [group, dispatchers] of this.groups) {
      if (seen.has(dispatchers.view)) continue;
      seen.add(dispatchers.view);
      groups.push({ group, view: dispatchers.view });
    }
    return groups;
  }
}
