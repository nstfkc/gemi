import { timingSafeEqual } from "node:crypto";
import { normalizeIpEntry } from "../../http/clientAddress";
import type {
  CustomDomainConfig,
  CustomDomainMatch,
  DomainGroupConfig,
  DomainsConfig,
  NamedGroupConfig,
  SubdomainGroupConfig,
  TrustProxyConfig,
} from "./config";

/** The group key the apex itself is served under. */
export const ROOT_GROUP = "";
/** The group key of `custom.fallback`. */
export const FALLBACK_GROUP = "*";

/** Which host group a request landed in, and what its host said. */
export interface ResolvedDomain {
  /** The request's hostname, lowercased and without the port. */
  host: string;
  /**
   * `""` for the apex, `"*"` for the fallback, otherwise the group's key: its
   * `subdomain`, or its `name` for a group only `custom.resolve` reaches.
   */
  group: string;
  /** A param subdomain's value, or what `custom.resolve` returned. */
  params: Record<string, string>;
  /** Whether the host is outside `domains.root`, i.e. a custom domain. */
  custom: boolean;
}

const DEFAULT_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 10_000;
const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const MIN_SECRET_LENGTH = 16;
/** An RFC 9110 field name. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const DEFAULT_HOST_HEADER = "x-forwarded-host";
/** A `name`d group's key: never a subdomain, a `:param`, `""` or `"*"`. */
const GROUP_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

function isParamSubdomain(subdomain: string) {
  return subdomain.startsWith(":");
}

/** Whether `group` has no subdomain, so only `custom.resolve` reaches it. */
function isNamedGroup(group: DomainGroupConfig): group is NamedGroupConfig {
  return group.subdomain === undefined;
}

/**
 * The key a group is served under — its `subdomain`, or its `name` for a
 * group only `custom.resolve` reaches. What `custom.group`, a resolver's
 * `{ group }` and `req.domain.group` name.
 */
export function groupKey(group: DomainGroupConfig): string {
  return isNamedGroup(group) ? group.name : group.subdomain;
}

/** What `custom.resolve` answered, settled: the group to serve and its params. */
interface CustomMatch {
  group: string;
  params: Record<string, string>;
}

/**
 * A `custom.resolve` answer in its long form, `{ group, params }`. Told apart
 * from plain params by `params` being an object: plain params hold strings
 * only, so one called `group` is never misread.
 */
function isCustomDomainMatch(value: object): value is CustomDomainMatch {
  const { params } = value as { params?: unknown };
  return typeof params === "object" && params !== null && !Array.isArray(params);
}

/**
 * Compares in constant time, so a secret cannot be recovered a character at a
 * time. The length is compared first and leaks, which `timingSafeEqual`
 * requires and which tells an attacker nothing they can walk.
 */
export function secretMatches(given: string | null, expected: string): boolean {
  if (given === null) {
    return false;
  }
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * One trusted proxy: which headers it writes, and the secret that unlocks
 * them. `header` is `null` for a list entry without `hostHeader`, which only
 * names the client's address.
 */
interface HostTrust {
  header: string | null;
  clientIpHeader: string | null;
  secret: { header: string; value: string } | null;
}

/** `trustProxy` as an ordered list of proxies, `[]` when it is off. */
function hostTrustsOf(trustProxy: DomainsConfig["trustProxy"]): HostTrust[] {
  if (!trustProxy) {
    return [];
  }
  if (trustProxy === true) {
    return [{ header: DEFAULT_HOST_HEADER, clientIpHeader: null, secret: null }];
  }
  const entries = Array.isArray(trustProxy) ? trustProxy : [trustProxy];
  // The single-object form keeps its `x-forwarded-host` default; a list entry
  // without `hostHeader` never moves the host.
  const defaultHostHeader = Array.isArray(trustProxy) ? null : DEFAULT_HOST_HEADER;
  return entries.map((entry) => ({
    header: entry.hostHeader?.toLowerCase() ?? defaultHostHeader,
    clientIpHeader: entry.clientIpHeader?.toLowerCase() ?? null,
    secret: entry.secret
      ? { header: entry.secret.header.toLowerCase(), value: entry.secret.value }
      : null,
  }));
}

function assertValidTrustProxy(trustProxy: DomainsConfig["trustProxy"]) {
  if (!trustProxy || trustProxy === true) {
    return;
  }
  if (!Array.isArray(trustProxy)) {
    assertValidTrustedProxy(trustProxy, "route.domains.trustProxy", DEFAULT_HOST_HEADER);
    return;
  }
  if (trustProxy.length === 0) {
    throw new Error(
      "`route.domains.trustProxy` is an empty list. List at least one proxy, or leave `trustProxy` out.",
    );
  }
  const secrets = new Map<string, number>();
  trustProxy.forEach((entry, i) => {
    const path = `route.domains.trustProxy[${i}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(
        `\`${path}\` must be an object: { hostHeader?, clientIpHeader?, secret }. \`true\` is only accepted on its own.`,
      );
    }
    // In a list the first entry whose secret matches wins, so an entry
    // without one would claim every request and shadow everything after it.
    if (!entry.secret) {
      throw new Error(
        `\`${path}.secret\` is required: in a list, each proxy proves itself with a secret of its own.`,
      );
    }
    if (entry.hostHeader === undefined && entry.clientIpHeader === undefined) {
      throw new Error(
        `\`${path}\` names neither \`hostHeader\` nor \`clientIpHeader\`, so it would trust nothing.`,
      );
    }
    assertValidTrustedProxy(entry, path, null);
    // Two entries proven by one value are one proxy as far as gemi can tell:
    // the second is never reached, or the proxies can pose as each other.
    const seen = secrets.get(entry.secret.value);
    if (seen !== undefined) {
      throw new Error(
        `\`${path}.secret.value\` is the same as \`route.domains.trustProxy[${seen}].secret.value\`. Give each proxy a secret of its own.`,
      );
    }
    secrets.set(entry.secret.value, i);
  });
}

/**
 * One proxy's headers and secret. `defaultHostHeader` is what an absent
 * `hostHeader` reads: `x-forwarded-host` in the single-object form, nothing
 * in a list.
 */
function assertValidTrustedProxy(
  trustProxy: TrustProxyConfig,
  path: string,
  defaultHostHeader: string | null,
) {
  const { hostHeader, clientIpHeader, secret } = trustProxy;
  // One header, not a list: every header gemi reads the host from is one a
  // client may have got through, so each has to be one the proxy overwrites.
  if (
    hostHeader !== undefined &&
    (typeof hostHeader !== "string" || !HEADER_NAME.test(hostHeader))
  ) {
    throw new Error(
      `\`${path}.hostHeader\` must be a single header name, e.g. "x-forwarded-host". Got ${JSON.stringify(hostHeader)}.`,
    );
  }
  const effectiveHostHeader = (hostHeader ?? defaultHostHeader)?.toLowerCase() ?? null;
  if (clientIpHeader !== undefined) {
    if (typeof clientIpHeader !== "string" || !HEADER_NAME.test(clientIpHeader)) {
      throw new Error(
        `\`${path}.clientIpHeader\` must be a single header name, e.g. "x-client-ip". Got ${JSON.stringify(clientIpHeader)}.`,
      );
    }
    // Unlike the host, a forged address is not one the client "could have
    // sent anyway": it picks the rate-limit bucket. Only a proxy that proves
    // itself may name it.
    if (!secret) {
      throw new Error(
        `\`${path}.clientIpHeader\` needs \`secret\`: without proof the proxy sent it, any client that reaches the app directly picks its own address.`,
      );
    }
    if (clientIpHeader.toLowerCase() === effectiveHostHeader) {
      throw new Error(`\`${path}.clientIpHeader\` names the same header as \`hostHeader\`.`);
    }
    if (typeof secret.header === "string" && clientIpHeader.toLowerCase() === secret.header.toLowerCase()) {
      throw new Error(`\`${path}.clientIpHeader\` names the same header as \`secret.header\`.`);
    }
  }
  if (!secret) {
    return;
  }
  if (typeof secret.header !== "string" || !HEADER_NAME.test(secret.header)) {
    throw new Error(`\`${path}.secret.header\` must be a header name. Got "${secret.header}".`);
  }
  if (secret.header.toLowerCase() === effectiveHostHeader) {
    throw new Error(
      `\`${path}.secret.header\` names the same header as \`hostHeader\`; the secret needs a header of its own.`,
    );
  }
  // An unset environment variable lands here as `undefined`, and has to fail
  // the boot rather than quietly trust nothing — or, worse, anything.
  if (typeof secret.value !== "string" || secret.value.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `\`${path}.secret.value\` must be at least ${MIN_SECRET_LENGTH} characters. A guessable one lets any client name its own host.`,
    );
  }
}

/** Lowercased hostname without port or trailing dot; `null` if unparseable. */
export function normalizeHost(host: string | null | undefined): string | null {
  if (!host) {
    return null;
  }
  try {
    return new URL(`http://${host.trim()}`).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

/** The same, keeping the port — for rebuilding an origin. `null` if unparseable. */
function hostAndPort(host: string): string | null {
  try {
    const url = new URL(`http://${host.trim()}`);
    // `url.host` keeps userinfo out; the hostname is re-read to drop a trailing
    // dot the way `normalizeHost` does.
    const name = url.hostname.toLowerCase().replace(/\.$/, "");
    return name ? (url.port ? `${name}:${url.port}` : name) : null;
  } catch {
    return null;
  }
}

/**
 * `route.domains.devHosts`, lowercased, or `true`. A malformed entry fails the
 * boot: Vite would silently match nothing for `"https://acme.test"` or
 * `"acme.test:3000"`, and `"*"` reads like the wildcard it is not.
 */
export function devHostsOf(devHosts: DomainsConfig["devHosts"]): true | string[] {
  if (devHosts === undefined) {
    return [];
  }
  if (devHosts === true) {
    return true;
  }
  if (!Array.isArray(devHosts)) {
    throw new Error(
      `\`route.domains.devHosts\` must be a list of hostnames (or \`true\`). Got ${JSON.stringify(devHosts)}.`,
    );
  }
  return devHosts.map((entry, index) => {
    const host = typeof entry === "string" ? entry.trim().toLowerCase() : "";
    const name = host.startsWith(".") ? host.slice(1) : host;
    if (!name || !name.split(".").every((label) => LABEL.test(label))) {
      throw new Error(
        `\`route.domains.devHosts[${index}]\` must be a bare hostname, e.g. "app.acme.test", or ".acme.test" for the domain and its subdomains — no scheme, port, path or "*". Got ${JSON.stringify(entry)}.`,
      );
    }
    return host;
  });
}

/**
 * Fails the boot on a `domains` config that could never route the way it
 * reads: an empty root, a subdomain or name declared twice, a malformed label
 * or name, two param groups competing for the same label, or a custom-domain
 * target that names no group.
 */
export function assertValidDomainsConfig(config: DomainsConfig) {
  const root = normalizeHost(config.root);
  // `normalizeHost` alone accepts far more than a hostname, and every one of
  // these booted cleanly and then matched no request at all:
  // `https://example.com` parses down to the host `https` — a valid label, so
  // checking the labels is not enough — while `.example.com` keeps its empty
  // first label, and `example.com:8080` quietly loses the port it was given.
  // So the labels have to be valid *and* nothing may have been dropped.
  const asGiven = config.root?.trim().toLowerCase().replace(/\.$/, "");
  if (!root || root !== asGiven || !root.split(".").every((label) => LABEL.test(label))) {
    throw new Error(
      `\`route.domains.root\` must be a bare hostname, e.g. "example.com" — no scheme, port or path. Got "${config.root}".`,
    );
  }
  if (config.custom && (config.custom.cacheTtlMs ?? 0) < 0) {
    throw new Error(
      `\`route.domains.custom.cacheTtlMs\` is ${config.custom.cacheTtlMs}; it cannot be negative. Use 0 to disable the cache.`,
    );
  }
  if (config.ask && config.ask.secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `\`route.domains.ask.secret\` must be at least ${MIN_SECRET_LENGTH} characters. A guessable one is worse than leaving \`ask\` out.`,
    );
  }
  assertValidTrustProxy(config.trustProxy);
  devHostsOf(config.devHosts);
  const seen = new Set<string>();
  let paramGroup: SubdomainGroupConfig | null = null;
  for (const group of config.groups ?? []) {
    // Read loosely: a config file is not always type-checked.
    const declared = group as { subdomain?: unknown; name?: unknown };
    if (declared.subdomain !== undefined && declared.name !== undefined) {
      throw new Error(
        `The group "${declared.subdomain}" declares both \`subdomain\` and \`name\` ("${declared.name}"). Give a subdomain group its subdomain only, or leave \`subdomain\` out for a group only \`custom.resolve\` reaches.`,
      );
    }
    if (isNamedGroup(group)) {
      const { name } = group;
      if (typeof name !== "string" || !GROUP_NAME.test(name)) {
        throw new Error(
          `A \`route.domains\` group needs a \`subdomain\`, or a \`name\` for a group only \`custom.resolve\` reaches. A name is one identifier, e.g. "shop-home": a letter, then letters, digits, "-" or "_". Got ${JSON.stringify(name)}.`,
        );
      }
      if (seen.has(name)) {
        throw new Error(
          `\`route.domains\` declares "${name}" twice, as a subdomain or as a group's name.`,
        );
      }
      seen.add(name);
      if ((group as { exists?: unknown }).exists) {
        throw new Error(
          `The group "${name}" has no subdomain, so \`exists\` has no param to check. Return \`null\` from \`custom.resolve\` for a host it should not serve.`,
        );
      }
      continue;
    }
    const { subdomain } = group;
    if (seen.has(subdomain)) {
      throw new Error(
        `\`route.domains\` declares "${subdomain}" twice, as a subdomain or as a group's name.`,
      );
    }
    seen.add(subdomain);
    if (isParamSubdomain(subdomain)) {
      if (!/^:[A-Za-z_][A-Za-z0-9_]*$/.test(subdomain)) {
        throw new Error(
          `"${subdomain}" is not a valid param subdomain. It must be a single \`:name\` label.`,
        );
      }
      if (paramGroup) {
        throw new Error(
          `\`route.domains\` declares two param subdomains, "${paramGroup.subdomain}" and "${subdomain}"; a host could match either.`,
        );
      }
      paramGroup = group;
      continue;
    }
    if (group.exists) {
      throw new Error(
        `The subdomain "${subdomain}" is fixed, so \`exists\` has no param to check. It only applies to a \`:param\` subdomain.`,
      );
    }
    if (!subdomain.split(".").every((label) => LABEL.test(label))) {
      throw new Error(`"${subdomain}" is not a valid subdomain.`);
    }
  }
  if (config.custom && !seen.has(config.custom.group)) {
    throw new Error(
      `\`route.domains.custom.group\` is "${config.custom.group}", but no group declares that subdomain or name.`,
    );
  }
  // Without `exists` the param group matches every label, so the ask endpoint
  // would approve a certificate for every name anyone connects with, and a
  // scripted walk would spend the certificate authority's rate limit for the
  // whole registered domain — after which no real tenant can get one either.
  if (config.ask && paramGroup && !paramGroup.exists) {
    throw new Error(
      `\`route.domains.ask\` is set, so "${paramGroup.subdomain}" needs an \`exists\` to say which tenants are real. Without one every host under the root would be approved for a certificate.`,
    );
  }
}

/**
 * Maps a request's host onto one of the `route.domains` groups. Pure apart from
 * the calls into `exists` and `custom.resolve`, and the cache in front of the
 * latter.
 */
export class DomainResolver {
  readonly root: string;
  /** `route.domains.devHosts`, lowercased: `[]` when left out, `true` to answer any host. */
  readonly devHosts: true | readonly string[];
  private readonly hostTrusts: HostTrust[];
  /** `route.domains.trustProxyScheme`: `X-Forwarded-Proto` is trusted on its own. */
  private readonly trustScheme: boolean;
  private readonly fixed = new Map<string, SubdomainGroupConfig>();
  private readonly param: (SubdomainGroupConfig & { paramName: string }) | null = null;
  /** Every declared group's key, i.e. what `custom.resolve` may name. */
  private readonly groupKeys = new Set<string>();
  private readonly custom: CustomDomainConfig | null;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<string, { value: CustomMatch | null; expiresAt: number }>();
  /** In-progress `custom.resolve` calls, so concurrent misses share one. */
  private readonly inFlight = new Map<string, Promise<CustomMatch | null>>();
  /** The `ask` secret, or `null` when the endpoint is not served. */
  readonly askSecret: string | null;
  /** The headers every `trustProxy` secret arrives in, lowercased; `[]` when there is none. */
  readonly proxySecretHeaders: readonly string[];

  constructor(config: DomainsConfig) {
    assertValidDomainsConfig(config);
    this.root = normalizeHost(config.root)!;
    this.devHosts = devHostsOf(config.devHosts);
    this.hostTrusts = hostTrustsOf(config.trustProxy);
    this.trustScheme = config.trustProxyScheme === true;
    for (const group of config.groups ?? []) {
      this.groupKeys.add(groupKey(group));
      if (isNamedGroup(group)) {
        // Reachable only through `custom.resolve`: nothing to match by host.
        continue;
      }
      if (isParamSubdomain(group.subdomain)) {
        this.param = { ...group, paramName: group.subdomain.slice(1) };
      } else {
        this.fixed.set(group.subdomain.toLowerCase(), group);
      }
    }
    this.custom = config.custom ?? null;
    this.cacheTtlMs = this.custom?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.askSecret = config.ask?.secret ?? null;
    this.proxySecretHeaders = Array.from(
      new Set(this.hostTrusts.flatMap((trust) => (trust.secret ? [trust.secret.header] : []))),
    );
  }

  /**
   * The proxy that sent `req`: the first `trustProxy` entry whose secret is
   * present and matches (an entry without a secret — only possible in the
   * single-object form — always does), or `null` when none does.
   *
   * Every entry's secret is compared, in constant time each, even after one
   * matched, so how long this takes does not say which proxy, if any, a
   * request passed for.
   */
  private trustOf(req: Request): HostTrust | null {
    let found: HostTrust | null = null;
    for (const trust of this.hostTrusts) {
      const matches =
        !trust.secret || secretMatches(req.headers.get(trust.secret.header), trust.secret.value);
      if (matches && !found) {
        found = trust;
      }
    }
    return found;
  }

  /**
   * The host the trusted proxy says the client addressed — the first entry of
   * its host header, as sent — or `null` when no proxy's secret matches, the
   * one that does has no host header, or it sent no host.
   *
   * A request without the secret is not refused, just routed by its own host:
   * that is a host the client could have sent anyway, so it gains nothing, and
   * the platform's health checks and its own domain for the app keep working.
   */
  private forwardedHost(req: Request): string | null {
    const header = this.trustOf(req)?.header;
    if (!header) {
      return null;
    }
    return req.headers.get(header)?.split(",")[0]?.trim() || null;
  }

  /**
   * The client address the trusted proxy's `clientIpHeader` names — its first
   * entry, without a port — or `null` when no proxy's secret matches, the one
   * that does has no `clientIpHeader`, or the header is absent or not an
   * IPv4/IPv6 address. Only the proxy whose secret matched is read: a later
   * entry is not a fallback for an earlier one.
   */
  trustedClientIp(req: Request): string | null {
    const trust = this.trustOf(req);
    // `clientIpHeader` cannot be configured without `secret` (boot check).
    if (!trust?.clientIpHeader || !trust.secret) {
      return null;
    }
    const first = req.headers.get(trust.clientIpHeader)?.split(",")[0];
    return first === undefined ? null : normalizeIpEntry(first);
  }

  /**
   * Makes `trustedClientIp(req)`, when there is one, the address the rest of
   * gemi reads: the only entry of `X-Forwarded-For`, with `X-Real-IP` dropped
   * (as `gemi start` leaves them). Otherwise leaves `req` alone. Idempotent.
   */
  applyClientIp(req: Request): void {
    const ip = this.trustedClientIp(req);
    if (!ip) {
      return;
    }
    req.headers.set("x-forwarded-for", ip);
    req.headers.delete("x-real-ip");
  }

  /**
   * The host (`host[:port]`, lowercased) the trusted proxy says the client
   * addressed, or `null` when no proxy's secret matches, the one that does
   * has no host header, or what it sent is not a host. Unlike `hostOf` it
   * keeps the port and never falls back to the request's own `Host`, so a
   * caller can tell "the proxy vouched for this" from "no proxy did" — the
   * MCP endpoint's host check (#1484) falls back to the raw `Host` itself.
   */
  trustedHost(req: Request): string | null {
    const forwarded = this.forwardedHost(req);
    return forwarded && normalizeHost(forwarded) ? hostAndPort(forwarded) : null;
  }

  /** The hostname the request is addressed to, honouring `trustProxy`. */
  hostOf(req: Request): string | null {
    return normalizeHost(this.forwardedHost(req)) ?? normalizeHost(new URL(req.url).host);
  }

  /**
   * The origin the client addressed, port included — behind a trusted proxy,
   * the forwarded one rather than the one the proxy reached the app on.
   *
   * The scheme follows `X-Forwarded-Proto` whether or not `trustProxy` is set
   * and its secret matches, and the host only when both are. They are gated
   * differently because the hazards are: a forged host sends a link to
   * somewhere the attacker chose, while a forged scheme only spoils the
   * attacker's own links. TLS is almost always terminated by a proxy that
   * reaches the app over plain http, so reading the scheme is what keeps a
   * cross-host URL from coming out `http://` on an `https://` page.
   */
  publicOrigin(req: Request, options: { trustedSchemeOnly?: boolean } = {}): string {
    const url = new URL(req.url);
    // `trustedSchemeOnly`: for an origin that is a security value (an MCP
    // endpoint's OAuth issuer and token audience, #1469), the scheme is read
    // from the proxy only under `trustProxyScheme`, or `trustProxy` with its
    // secret matching.
    const forwardedProto =
      options.trustedSchemeOnly && !this.trustScheme && !this.trustOf(req)
        ? undefined
        : req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    // An allowlist, not the header's text: it is spliced into an origin, and
    // `javascript` there would build a URL that is typed absolute but that
    // nothing treats as one.
    const proto =
      forwardedProto === "http" || forwardedProto === "https"
        ? forwardedProto
        : url.protocol.replace(/:$/, "");
    // Through `normalizeHost` so userinfo, whitespace and an unparseable header
    // cannot ride into the origin — and back through `URL` so the port
    // survives, which `normalizeHost` drops.
    return `${proto}://${this.trustedHost(req) ?? url.host}`;
  }

  /** The group serving `req`, or `null` when no group, and no fallback, serves its host. */
  async resolve(req: Request): Promise<ResolvedDomain | null> {
    const host = this.hostOf(req);
    if (!host) {
      return null;
    }
    const match = await this.match(host, req);
    if (match) {
      return match;
    }
    if (this.custom?.fallback && !this.isUnderRoot(host)) {
      return { host, group: FALLBACK_GROUP, params: {}, custom: true };
    }
    return null;
  }

  /**
   * Whether `host` is one the app serves in its own right — what a TLS proxy
   * asks before issuing a certificate. The fallback group does not count: it
   * would otherwise approve every host on the internet.
   */
  async allows(host: string, req: Request): Promise<boolean> {
    const normalized = normalizeHost(host);
    return normalized ? (await this.match(normalized, req)) !== null : false;
  }

  private isUnderRoot(host: string) {
    return host === this.root || host.endsWith(`.${this.root}`);
  }

  private async match(host: string, req: Request): Promise<ResolvedDomain | null> {
    if (host === this.root) {
      return { host, group: ROOT_GROUP, params: {}, custom: false };
    }
    if (host.endsWith(`.${this.root}`)) {
      const sub = host.slice(0, -(this.root.length + 1));
      const fixed = this.fixed.get(sub);
      if (fixed) {
        return { host, group: fixed.subdomain, params: {}, custom: false };
      }
      if (this.param && LABEL.test(sub)) {
        const params = { [this.param.paramName]: sub };
        if (this.param.exists && !(await this.param.exists(params, req))) {
          return null;
        }
        return { host, group: this.param.subdomain, params, custom: false };
      }
      return null;
    }
    if (!this.custom) {
      return null;
    }
    const match = await this.resolveCustom(host);
    return match ? { host, group: match.group, params: match.params, custom: true } : null;
  }

  /**
   * `custom.resolve`'s answer as a group and its params: plain params are
   * `custom.group`'s, `{ group, params }` names its own. A group no one
   * declared throws, which leaves nothing cached.
   */
  private async callResolve(host: string): Promise<CustomMatch | null> {
    const custom = this.custom!;
    const value = (await custom.resolve(host)) ?? null;
    if (value === null) {
      return null;
    }
    if (!isCustomDomainMatch(value)) {
      return { group: custom.group, params: value };
    }
    // `""` and `"*"` are the root's and the fallback's keys, never a declared
    // group's, so they fail here too.
    if (typeof value.group !== "string" || !this.groupKeys.has(value.group)) {
      throw new Error(
        `\`route.domains.custom.resolve\` returned the group ${JSON.stringify(value.group)} for "${host}", but no group declares that subdomain or name.`,
      );
    }
    return { group: value.group, params: value.params };
  }

  private async resolveCustom(host: string) {
    const now = Date.now();
    const cached = this.cache.get(host);
    if (cached && cached.expiresAt > now) {
      // Re-insert to move it to the end: a Map iterates in insertion order, so
      // this is what makes the eviction below least-recently-*used* rather than
      // oldest-inserted. Without it a burst of unknown hosts evicts every real
      // customer, however often they are asked for.
      this.cache.delete(host);
      this.cache.set(host, cached);
      return cached.value;
    }
    // One call per host at a time. A cold host that a hundred requests arrive
    // for at once is one `resolve`, not a hundred — the difference between a
    // cache miss and a stampede against the database behind it.
    const inFlight = this.inFlight.get(host);
    if (inFlight) {
      return inFlight;
    }
    const pending = this.callResolve(host);
    this.inFlight.set(host, pending);
    let value: CustomMatch | null;
    try {
      value = await pending;
    } finally {
      // Before the `set` below, so a throw leaves nothing cached and nothing
      // stuck: the next request retries.
      this.inFlight.delete(host);
    }
    if (this.cacheTtlMs > 0) {
      if (this.cache.size >= MAX_CACHE_ENTRIES) {
        this.cache.delete(this.cache.keys().next().value!);
      }
      this.cache.delete(host);
      this.cache.set(host, { value, expiresAt: Date.now() + this.cacheTtlMs });
    }
    return value;
  }

  /** Drops cached `custom.resolve` answers — one host, or all of them. */
  forget(host?: string) {
    if (host === undefined) {
      this.cache.clear();
    } else {
      const normalized = normalizeHost(host);
      if (normalized) {
        this.cache.delete(normalized);
      }
    }
  }
}
