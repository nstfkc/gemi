import { describe, expect, test, vi } from "vitest";

import { DomainResolver, assertValidDomainsConfig, normalizeHost } from "./DomainResolver";
import type { DomainsConfig } from "./config";

const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });

const PROXY_SECRET = "proxy-secret-long-enough";
const FDID = "8a2b1c3d-0000-4e5f-9a8b-123456789abc";

function resolver(overrides: Partial<DomainsConfig> = {}) {
  return new DomainResolver({
    root: "example.com",
    groups: [{ subdomain: "admin" }, { subdomain: "eu.admin" }, { subdomain: ":tenant" }],
    ...overrides,
  });
}

describe("normalizeHost", () => {
  test("lowercases and drops the port and a trailing dot", () => {
    expect(normalizeHost("Acme.Example.com:5173")).toBe("acme.example.com");
    expect(normalizeHost("example.com.")).toBe("example.com");
  });

  test("is null for nothing", () => {
    expect(normalizeHost("")).toBeNull();
    expect(normalizeHost(null)).toBeNull();
  });
});

describe("DomainResolver.resolve", () => {
  test("the root is the root group, whatever the port", async () => {
    expect(await resolver().resolve(req("http://example.com:5173/x"))).toEqual({
      host: "example.com",
      group: "",
      params: {},
      custom: false,
    });
  });

  test("a fixed subdomain beats the param one", async () => {
    const domain = await resolver().resolve(req("http://admin.example.com/"));
    expect(domain).toMatchObject({ group: "admin", params: {} });
  });

  test("a fixed subdomain can span labels", async () => {
    const domain = await resolver().resolve(req("http://eu.admin.example.com/"));
    expect(domain).toMatchObject({ group: "eu.admin" });
  });

  test("a param subdomain hands over its label", async () => {
    const domain = await resolver().resolve(req("http://acme.example.com/"));
    expect(domain).toEqual({
      host: "acme.example.com",
      group: ":tenant",
      params: { tenant: "acme" },
      custom: false,
    });
  });

  test("a param subdomain matches one label only", async () => {
    expect(await resolver().resolve(req("http://a.b.example.com/"))).toBeNull();
  });

  test("`exists` returning false turns the host away", async () => {
    const exists = vi.fn(({ tenant }: Record<string, string>) => tenant === "acme");
    const r = resolver({ groups: [{ subdomain: ":tenant", exists }] });
    expect(await r.resolve(req("http://acme.example.com/"))).not.toBeNull();
    expect(await r.resolve(req("http://nope.example.com/"))).toBeNull();
    expect(exists).toHaveBeenCalledTimes(2);
  });

  test("a host outside the root is unknown without `custom`", async () => {
    expect(await resolver().resolve(req("http://acme.com/"))).toBeNull();
    expect(await resolver().resolve(req("http://notexample.com/"))).toBeNull();
  });

  test("a custom domain is served as its target group", async () => {
    const r = resolver({
      custom: {
        group: ":tenant",
        resolve: (host) => (host === "app.acme.com" ? { tenant: "acme" } : null),
      },
    });
    expect(await r.resolve(req("http://app.acme.com/"))).toEqual({
      host: "app.acme.com",
      group: ":tenant",
      params: { tenant: "acme" },
      custom: true,
    });
    expect(await r.resolve(req("http://other.com/"))).toBeNull();
  });

  test("an unresolved custom domain falls back when a fallback is declared", async () => {
    const r = resolver({
      custom: { group: ":tenant", resolve: () => null, fallback: {} },
    });
    expect(await r.resolve(req("http://other.com/"))).toMatchObject({
      group: "*",
      custom: true,
    });
    // A subdomain nothing matches is not a custom domain, fallback or not.
    expect(await r.resolve(req("http://a.b.example.com/"))).toBeNull();
  });

  test("custom answers are cached, misses included, until forgotten", async () => {
    const resolve = vi.fn((host: string) => (host === "app.acme.com" ? { tenant: "acme" } : null));
    const r = resolver({ custom: { group: ":tenant", resolve } });
    await r.resolve(req("http://app.acme.com/"));
    await r.resolve(req("http://app.acme.com/other"));
    await r.resolve(req("http://miss.com/"));
    await r.resolve(req("http://miss.com/"));
    expect(resolve).toHaveBeenCalledTimes(2);
    r.forget("app.acme.com");
    await r.resolve(req("http://app.acme.com/"));
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  test("a zero TTL does not cache", async () => {
    const resolve = vi.fn(() => ({ tenant: "acme" }));
    const r = resolver({ custom: { group: ":tenant", resolve, cacheTtlMs: 0 } });
    await r.resolve(req("http://app.acme.com/"));
    await r.resolve(req("http://app.acme.com/"));
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  test("X-Forwarded-Host counts only behind a trusted proxy", async () => {
    const forwarded = req("http://127.0.0.1:5173/", { "x-forwarded-host": "acme.example.com" });
    expect(await resolver().resolve(forwarded)).toBeNull();
    expect(await resolver({ trustProxy: true }).resolve(forwarded)).toMatchObject({
      params: { tenant: "acme" },
    });
  });
});

describe("custom.resolve choosing the group (#1402)", () => {
  // The shop's case: `<org>.shop.test` and sellers' domains run the `:shop`
  // group, while the zone's apex `shop.test` runs a group of its own.
  function shopResolver(resolve: NonNullable<DomainsConfig["custom"]>["resolve"]) {
    return resolver({
      groups: [{ subdomain: ":shop" }, { name: "shop-home" }],
      custom: { group: ":shop", resolve },
    });
  }
  const resolveShop = (host: string) => {
    if (host === "shop.test") return { group: "shop-home", params: {} };
    if (host.endsWith(".shop.test")) return { shop: host.slice(0, -".shop.test".length) };
    return null;
  };

  test("`{ group, params }` serves the host as that group", async () => {
    expect(await shopResolver(resolveShop).resolve(req("http://shop.test/search"))).toEqual({
      host: "shop.test",
      group: "shop-home",
      params: {},
      custom: true,
    });
  });

  test("plain params still go to `custom.group`", async () => {
    expect(await shopResolver(resolveShop).resolve(req("http://acme.shop.test/"))).toEqual({
      host: "acme.shop.test",
      group: ":shop",
      params: { shop: "acme" },
      custom: true,
    });
  });

  test("a plain param called `group` is a param, not a group", async () => {
    const r = shopResolver(() => ({ group: "shop-home" }));
    expect(await r.resolve(req("http://acme.com/"))).toMatchObject({
      group: ":shop",
      params: { group: "shop-home" },
    });
  });

  test("a named group matches no host under the root", async () => {
    const r = shopResolver(resolveShop);
    expect(await r.resolve(req("http://shop-home.example.com/"))).toMatchObject({
      group: ":shop",
      custom: false,
    });
    const noParam = resolver({
      groups: [{ name: "shop-home" }],
      custom: { group: "shop-home", resolve: () => ({}) },
    });
    expect(await noParam.resolve(req("http://shop-home.example.com/"))).toBeNull();
    expect(await noParam.resolve(req("http://shop.test/"))).toMatchObject({ group: "shop-home" });
  });

  test("the cache keeps the group with the params", async () => {
    const resolve = vi.fn(resolveShop);
    const r = shopResolver(resolve);
    await r.resolve(req("http://shop.test/"));
    expect(await r.resolve(req("http://shop.test/mcp"))).toMatchObject({ group: "shop-home" });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  test("concurrent misses share one call and one group", async () => {
    const resolve = vi.fn(async (host: string) => resolveShop(host));
    const r = shopResolver(resolve);
    const [a, b] = await Promise.all([
      r.resolve(req("http://shop.test/")),
      r.resolve(req("http://shop.test/x")),
    ]);
    expect(a?.group).toBe("shop-home");
    expect(b?.group).toBe("shop-home");
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  test.each([["nope"], [""], ["*"]])(
    "naming the undeclared group %j throws, and caches nothing",
    async (group) => {
      const resolve = vi.fn(() => ({ group, params: {} }));
      const r = shopResolver(resolve);
      await expect(r.resolve(req("http://shop.test/"))).rejects.toThrow(/no group declares/);
      await expect(r.resolve(req("http://shop.test/"))).rejects.toThrow(/no group declares/);
      expect(resolve).toHaveBeenCalledTimes(2);
    },
  );

  test("the ask endpoint approves a host whichever group it resolves to", async () => {
    const r = shopResolver(resolveShop);
    expect(await r.allows("shop.test", req("http://example.com/"))).toBe(true);
    expect(await r.allows("acme.shop.test", req("http://example.com/"))).toBe(true);
    expect(await r.allows("other.com", req("http://example.com/"))).toBe(false);
  });
});

describe("DomainResolver.allows", () => {
  test("approves what resolves in its own right, never the fallback", async () => {
    const r = resolver({
      custom: {
        group: ":tenant",
        resolve: (host) => (host === "app.acme.com" ? { tenant: "acme" } : null),
        fallback: {},
      },
    });
    const probe = req("http://localhost/");
    expect(await r.allows("example.com", probe)).toBe(true);
    expect(await r.allows("admin.example.com", probe)).toBe(true);
    expect(await r.allows("acme.example.com", probe)).toBe(true);
    expect(await r.allows("app.acme.com", probe)).toBe(true);
    expect(await r.allows("evil.com", probe)).toBe(false);
    expect(await r.allows("", probe)).toBe(false);
  });
});

describe("DomainResolver.publicOrigin", () => {
  test("takes the host from the proxy only when it is trusted", () => {
    const forwarded = req("http://127.0.0.1:5173/", {
      "x-forwarded-host": "acme.example.com",
      "x-forwarded-proto": "https",
    });
    expect(resolver().publicOrigin(forwarded)).toBe("https://127.0.0.1:5173");
    expect(resolver({ trustProxy: true }).publicOrigin(forwarded)).toBe("https://acme.example.com");
  });

  // TLS is nearly always terminated by a proxy that reaches the app over plain
  // http, and a forged scheme only spoils the forger's own links — so unlike
  // the host, the scheme is read whether or not the proxy is trusted.
  test("takes the scheme from the proxy either way", () => {
    const behindTls = req("http://127.0.0.1:5173/", { "x-forwarded-proto": "https" });
    expect(resolver().publicOrigin(behindTls)).toBe("https://127.0.0.1:5173");
    expect(resolver({ trustProxy: true }).publicOrigin(behindTls)).toBe("https://127.0.0.1:5173");
  });

  test("keeps anything but http and https out of the scheme", () => {
    const hostile = req("http://127.0.0.1:5173/", { "x-forwarded-proto": "javascript" });
    expect(resolver().publicOrigin(hostile)).toBe("http://127.0.0.1:5173");
  });

  // The header is attacker-supplied text, and it is spliced into an origin that
  // every cross-host link on the response is built from.
  test("strips userinfo from a trusted proxy's host, and keeps the port", () => {
    const trusted = resolver({ trustProxy: true });
    expect(
      trusted.publicOrigin(
        req("http://127.0.0.1:5173/", { "x-forwarded-host": "acme.example.com:8443" }),
      ),
    ).toBe("http://acme.example.com:8443");
    expect(
      trusted.publicOrigin(
        req("http://127.0.0.1:5173/", { "x-forwarded-host": "user:pass@acme.example.com" }),
      ),
    ).toBe("http://acme.example.com");
  });

  test("falls back to the request's host when the forwarded one is unparseable", () => {
    expect(
      resolver({ trustProxy: true }).publicOrigin(
        req("http://127.0.0.1:5173/", { "x-forwarded-host": "]" }),
      ),
    ).toBe("http://127.0.0.1:5173");
  });
});

describe("DomainResolver.trustedHost", () => {
  const SECRET_VALUE = "proxy-secret-0123456789";
  const withSecret = () =>
    resolver({ trustProxy: { secret: { header: "x-proxy-secret", value: SECRET_VALUE } } });

  test("is the proven proxy's host, port kept, lowercased", () => {
    expect(
      withSecret().trustedHost(
        req("http://origin.internal/", { "x-forwarded-host": "Acme.Example.com:8443", "x-proxy-secret": SECRET_VALUE }),
      ),
    ).toBe("acme.example.com:8443");
  });

  test("is null when no proxy vouches for the request, never the raw Host", () => {
    const forwarded = { "x-forwarded-host": "acme.example.com" };
    expect(resolver().trustedHost(req("http://origin.internal/", forwarded))).toBeNull();
    expect(withSecret().trustedHost(req("http://origin.internal/", forwarded))).toBeNull();
    expect(
      withSecret().trustedHost(req("http://origin.internal/", { ...forwarded, "x-proxy-secret": "wrong-secret-0123456789" })),
    ).toBeNull();
    expect(withSecret().trustedHost(req("http://origin.internal/", { "x-proxy-secret": SECRET_VALUE }))).toBeNull();
    expect(resolver({ trustProxy: true }).trustedHost(req("http://origin.internal/", { "x-forwarded-host": "]" }))).toBeNull();
  });
});

describe("DomainResolver trustProxyScheme", () => {
  const railway = (headers: Record<string, string>) =>
    req("http://acme.example.com/mcp", {
      "x-forwarded-proto": "https",
      "x-forwarded-host": "evil.example.com",
      "x-forwarded-for": "203.0.113.9",
      ...headers,
    });

  test("honours X-Forwarded-Proto for a security origin", () => {
    expect(
      resolver({ trustProxyScheme: true }).publicOrigin(railway({}), { trustedSchemeOnly: true }),
    ).toBe("https://acme.example.com");
  });

  test("never moves the host or the client's address", () => {
    const trusted = resolver({ trustProxyScheme: true });
    expect(trusted.publicOrigin(railway({}))).toBe("https://acme.example.com");
    expect(trusted.hostOf(railway({}))).toBe("acme.example.com");
    expect(trusted.trustedClientIp(railway({}))).toBeNull();
  });

  test("unset, a security origin keeps the request's own scheme", () => {
    expect(resolver().publicOrigin(railway({}), { trustedSchemeOnly: true })).toBe(
      "http://acme.example.com",
    );
  });

  test("still keeps anything but http and https out of the scheme", () => {
    expect(
      resolver({ trustProxyScheme: true }).publicOrigin(railway({ "x-forwarded-proto": "javascript" }), {
        trustedSchemeOnly: true,
      }),
    ).toBe("http://acme.example.com");
  });
});

describe("assertValidDomainsConfig", () => {
  const cases: Array<[string, DomainsConfig, RegExp]> = [
    ["an empty root", { root: "" }, /must be a bare hostname/],
    [
      "a subdomain declared twice",
      { root: "example.com", groups: [{ subdomain: "admin" }, { subdomain: "admin" }] },
      /twice/,
    ],
    [
      "two param subdomains",
      { root: "example.com", groups: [{ subdomain: ":a" }, { subdomain: ":b" }] },
      /two param subdomains/,
    ],
    [
      "a multi-label param",
      { root: "example.com", groups: [{ subdomain: ":a.b" }] },
      /not a valid param subdomain/,
    ],
    [
      "a malformed label",
      { root: "example.com", groups: [{ subdomain: "bad_label" }] },
      /not a valid subdomain/,
    ],
    [
      "`exists` on a fixed subdomain",
      { root: "example.com", groups: [{ subdomain: "admin", exists: () => true }] },
      /only applies to a `:param`/,
    ],
    [
      "a custom target naming no group",
      { root: "example.com", custom: { group: ":tenant", resolve: () => null } },
      /no group declares/,
    ],
    [
      "a custom target naming no group by name either",
      {
        root: "example.com",
        groups: [{ name: "shop-home" }],
        custom: { group: "shop", resolve: () => null },
      },
      /no group declares that subdomain or name/,
    ],
    [
      "a group with neither subdomain nor name",
      { root: "example.com", groups: [{} as never] },
      /needs a `subdomain`, or a `name`/,
    ],
    [
      "a group with both subdomain and name",
      { root: "example.com", groups: [{ subdomain: "admin", name: "admin" } as never] },
      /both `subdomain` and `name`/,
    ],
    [
      "a name that reads like a subdomain",
      { root: "example.com", groups: [{ name: "shop.home" }] },
      /a letter, then letters, digits/,
    ],
    [
      "a name that reads like a param",
      { root: "example.com", groups: [{ name: ":shop" }] },
      /a letter, then letters, digits/,
    ],
    [
      "a name taken by a subdomain",
      { root: "example.com", groups: [{ subdomain: "admin" }, { name: "admin" }] },
      /declares "admin" twice/,
    ],
    [
      "a subdomain taken by a name",
      { root: "example.com", groups: [{ name: "admin" }, { subdomain: "admin" }] },
      /declares "admin" twice/,
    ],
    [
      "`exists` on a named group",
      { root: "example.com", groups: [{ name: "home", exists: () => true } as never] },
      /has no subdomain, so `exists`/,
    ],
    // A root `normalizeHost` parses but that matches nothing: both of these
    // booted cleanly and then answered "Unknown host" to every request.
    ["a root with a scheme", { root: "https://example.com" }, /must be a bare hostname/],
    ["a root with a leading dot", { root: ".example.com" }, /must be a bare hostname/],
    ["a root with an underscore", { root: "ex_ample.com" }, /must be a bare hostname/],
    ["a root with a port", { root: "example.com:8080" }, /must be a bare hostname/],
    [
      "a negative cache TTL",
      { root: "example.com", custom: { group: "", resolve: () => null, cacheTtlMs: -1 } },
      /cannot be negative/,
    ],
    [
      "a guessable ask secret",
      { root: "example.com", ask: { secret: "short" } },
      /at least 16 characters/,
    ],
    // With `ask` on and no `exists`, every label under the root is approved for
    // a certificate, which spends the CA's rate limit for the whole domain.
    [
      "`ask` with a param group that cannot say which tenants are real",
      {
        root: "example.com",
        groups: [{ subdomain: ":tenant" }],
        ask: { secret: "ask-secret-long-enough" },
      },
      /needs an `exists`/,
    ],
    [
      "a host header that is not a header name",
      { root: "example.com", trustProxy: { hostHeader: "x app host" } },
      /must be a single header name/,
    ],
    [
      "a list of host headers",
      {
        root: "example.com",
        trustProxy: { hostHeader: ["x-app-host", "x-forwarded-host"] as unknown as string },
      },
      /must be a single header name/,
    ],
    [
      "a secret header that is not a header name",
      {
        root: "example.com",
        trustProxy: { hostHeader: "x-app-host", secret: { header: "", value: PROXY_SECRET } },
      },
      /must be a header name/,
    ],
    [
      "a guessable proxy secret",
      {
        root: "example.com",
        trustProxy: {
          hostHeader: "x-app-host",
          secret: { header: "x-app-secret", value: "short" },
        },
      },
      /at least 16 characters/,
    ],
    // An unset environment variable, e.g. `value: process.env.PROXY_SECRET`.
    [
      "a proxy secret that is not set",
      {
        root: "example.com",
        trustProxy: {
          hostHeader: "x-app-host",
          secret: { header: "x-app-secret", value: undefined as unknown as string },
        },
      },
      /at least 16 characters/,
    ],
    [
      "a secret carried in the host header itself",
      {
        root: "example.com",
        trustProxy: {
          hostHeader: "X-App-Host",
          secret: { header: "x-app-host", value: PROXY_SECRET },
        },
      },
      /needs a header of its own/,
    ],
    [
      "a secret in `X-Forwarded-Host` when that is the host header by default",
      {
        root: "example.com",
        trustProxy: { secret: { header: "x-forwarded-host", value: PROXY_SECRET } },
      },
      /needs a header of its own/,
    ],
    [
      "a client IP header without a secret",
      { root: "example.com", trustProxy: { clientIpHeader: "x-client-ip" } },
      /needs `secret`/,
    ],
    [
      "a client IP header that is not a header name",
      {
        root: "example.com",
        trustProxy: {
          clientIpHeader: "x client ip",
          secret: { header: "x-proxy-secret", value: PROXY_SECRET },
        },
      },
      /clientIpHeader` must be a single header name/,
    ],
    [
      "a client IP header that is the host header",
      {
        root: "example.com",
        trustProxy: {
          clientIpHeader: "X-Forwarded-Host",
          secret: { header: "x-proxy-secret", value: PROXY_SECRET },
        },
      },
      /same header as `hostHeader`/,
    ],
    [
      "a client IP header that is the secret header",
      {
        root: "example.com",
        trustProxy: {
          clientIpHeader: "x-proxy-secret",
          secret: { header: "X-Proxy-Secret", value: PROXY_SECRET },
        },
      },
      /same header as `secret.header`/,
    ],
    // The list form (#1013).
    ["an empty proxy list", { root: "example.com", trustProxy: [] }, /empty list/],
    [
      "`true` inside a proxy list",
      { root: "example.com", trustProxy: [true] as unknown as DomainsConfig["trustProxy"] },
      /trustProxy\[0\]` must be an object/,
    ],
    [
      "a list entry without a secret",
      {
        root: "example.com",
        trustProxy: [
          { hostHeader: "x-original-host" },
        ] as unknown as DomainsConfig["trustProxy"],
      },
      /trustProxy\[0\]\.secret` is required/,
    ],
    [
      "a list entry that trusts nothing",
      {
        root: "example.com",
        trustProxy: [{ secret: { header: "x-proxy-secret", value: PROXY_SECRET } }],
      },
      /names neither `hostHeader` nor `clientIpHeader`/,
    ],
    [
      "a list entry with an unset secret",
      {
        root: "example.com",
        trustProxy: [
          { clientIpHeader: "x-azure-clientip", secret: { header: "x-azure-fdid", value: FDID } },
          {
            hostHeader: "x-original-host",
            secret: { header: "x-proxy-secret", value: undefined as unknown as string },
          },
        ],
      },
      /trustProxy\[1\]\.secret\.value` must be at least 16 characters/,
    ],
    [
      "an empty secret header in a list entry",
      {
        root: "example.com",
        trustProxy: [{ clientIpHeader: "x-client-ip", secret: { header: "", value: PROXY_SECRET } }],
      },
      /trustProxy\[0\]\.secret\.header` must be a header name/,
    ],
    [
      "two list entries with the same secret",
      {
        root: "example.com",
        trustProxy: [
          { hostHeader: "x-original-host", secret: { header: "x-proxy-secret", value: PROXY_SECRET } },
          { clientIpHeader: "x-azure-clientip", secret: { header: "x-azure-fdid", value: PROXY_SECRET } },
        ],
      },
      /trustProxy\[1\]\.secret\.value` is the same as `route\.domains\.trustProxy\[0\]/,
    ],
    [
      "a list entry whose client IP header is its secret header",
      {
        root: "example.com",
        trustProxy: [{ clientIpHeader: "X-Azure-FDID", secret: { header: "x-azure-fdid", value: FDID } }],
      },
      /trustProxy\[0\]\.clientIpHeader` names the same header as `secret\.header`/,
    ],
  ];

  test("a list entry may use X-Forwarded-Host for its secret, as it has no default host header", () => {
    expect(() =>
      assertValidDomainsConfig({
        root: "example.com",
        trustProxy: [
          { clientIpHeader: "x-client-ip", secret: { header: "x-forwarded-host", value: PROXY_SECRET } },
        ],
      }),
    ).not.toThrow();
  });

  for (const [name, config, message] of cases) {
    test(`refuses ${name}`, () => {
      expect(() => assertValidDomainsConfig(config)).toThrow(message);
    });
  }

  test("accepts `ask` once the param group has an `exists`", () => {
    expect(() =>
      assertValidDomainsConfig({
        root: "example.com",
        groups: [{ subdomain: ":tenant", exists: () => true }],
        ask: { secret: "ask-secret-long-enough" },
      }),
    ).not.toThrow();
  });

  test("accepts a root with several labels and a digit", () => {
    expect(() => assertValidDomainsConfig({ root: "app.gemi-2.example.com" })).not.toThrow();
  });
});

describe("DomainResolver custom-domain cache", () => {
  const withResolve = (
    resolve: (
      host: string,
    ) => Record<string, string> | null | Promise<Record<string, string> | null>,
    cacheTtlMs?: number,
  ) =>
    new DomainResolver({
      root: "example.com",
      groups: [{ subdomain: ":tenant" }],
      custom: { group: ":tenant", resolve, cacheTtlMs },
    });

  const hit = (r: DomainResolver, host: string) => r.resolve(req(`http://${host}/`));

  test("reuses an answer until the TTL runs out, then asks again", async () => {
    vi.useFakeTimers();
    try {
      const resolve = vi.fn(() => ({ tenant: "acme" }));
      const r = withResolve(resolve, 60_000);

      await hit(r, "app.acme.com");
      await hit(r, "app.acme.com");
      expect(resolve).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(59_000);
      await hit(r, "app.acme.com");
      expect(resolve).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(2_000);
      await hit(r, "app.acme.com");
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // A burst of unknown hosts used to evict every real customer, because the
  // eviction went by insertion rather than by use.
  test("evicts the least recently used, not the oldest", async () => {
    const resolve = vi.fn((host: string) => ({ tenant: host }));
    const r = withResolve(resolve);

    await hit(r, "first.example.org");
    await hit(r, "second.example.org");
    // Touch the older one, so of the two it is the least recently *inserted*
    // and the most recently *used* — the case the two policies disagree on.
    await hit(r, "first.example.org");
    expect(resolve).toHaveBeenCalledTimes(2);

    // Enough to overflow the 10 000-entry cache by exactly one, so exactly one
    // of the pair above is evicted and which one is the whole question.
    for (let i = 0; i < 9_999; i++) await hit(r, `flood${i}.example.org`);
    const evictions = resolve.mock.calls.length;

    await hit(r, "first.example.org");
    expect(resolve).toHaveBeenCalledTimes(evictions);
    await hit(r, "second.example.org");
    expect(resolve).toHaveBeenCalledTimes(evictions + 1);
  });

  test("a cold host that many requests arrive for at once is resolved once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const resolve = vi.fn(async () => {
      await gate;
      return { tenant: "acme" };
    });
    const r = withResolve(resolve);

    const all = Promise.all(Array.from({ length: 100 }, () => hit(r, "app.acme.com")));
    release();
    const results = await all;

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(results.every((d) => d?.params.tenant === "acme")).toBe(true);
  });

  test("a resolver that throws caches nothing and is retried", async () => {
    const resolve = vi.fn(() => {
      throw new Error("database is down");
    });
    const r = withResolve(resolve);

    await expect(hit(r, "app.acme.com")).rejects.toThrow("database is down");
    await expect(hit(r, "app.acme.com")).rejects.toThrow("database is down");
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  test("forget() drops one host, or every host, and normalizes what it is given", async () => {
    const resolve = vi.fn(() => ({ tenant: "acme" }));
    const r = withResolve(resolve);

    await hit(r, "app.acme.com");
    await hit(r, "other.example.org");
    expect(resolve).toHaveBeenCalledTimes(2);

    // Mixed case and a port, as a caller would have it from a database row.
    r.forget("APP.acme.com:443");
    await hit(r, "app.acme.com");
    await hit(r, "other.example.org");
    expect(resolve).toHaveBeenCalledTimes(3);

    r.forget();
    await hit(r, "app.acme.com");
    await hit(r, "other.example.org");
    expect(resolve).toHaveBeenCalledTimes(5);
  });
});

/**
 * `trustProxy` naming its own header, as behind a CDN that terminates the
 * customer's TLS in front of a platform that owns `X-Forwarded-Host`: the
 * customer's host arrives only in the header the CDN adds.
 */
describe("trustProxy with a host header of its own", () => {
  // What the app sees behind Cloudflare for SaaS and Railway: `Host` and
  // `X-Forwarded-Host` both name the app's own domain.
  const behindCdn = (headers: Record<string, string> = {}) =>
    req("http://app.up.railway.app/", {
      "x-forwarded-host": "app.up.railway.app",
      "x-forwarded-proto": "https",
      ...headers,
    });
  const customResolve = (host: string) => (host === "app.acme.com" ? { tenant: "acme" } : null);
  const custom = { group: ":tenant", resolve: customResolve, cacheTtlMs: 0 };
  const withHeader = (extra: Partial<DomainsConfig> = {}) =>
    resolver({ trustProxy: { hostHeader: "x-app-host" }, custom, ...extra });
  const withSecret = (extra: Partial<DomainsConfig> = {}) =>
    resolver({
      trustProxy: {
        hostHeader: "x-app-host",
        secret: { header: "x-app-proxy-secret", value: PROXY_SECRET },
      },
      custom,
      ...extra,
    });

  test("routes by the named header", async () => {
    const r = withHeader();
    const domain = await r.resolve(behindCdn({ "x-app-host": "app.acme.com" }));
    expect(domain).toEqual({
      host: "app.acme.com",
      group: ":tenant",
      params: { tenant: "acme" },
      custom: true,
    });
    expect(r.publicOrigin(behindCdn({ "x-app-host": "app.acme.com" }))).toBe(
      "https://app.acme.com",
    );
  });

  test("the header is matched whatever its case in the config", async () => {
    const r = resolver({ trustProxy: { hostHeader: "X-App-Host" }, custom });
    expect(await r.resolve(behindCdn({ "x-app-host": "app.acme.com" }))).toMatchObject({
      params: { tenant: "acme" },
    });
  });

  test("is ignored without trustProxy", async () => {
    const r = resolver({ custom });
    const spoofed = req("http://acme.example.com/", { "x-app-host": "app.acme.com" });
    expect(await r.resolve(spoofed)).toMatchObject({ host: "acme.example.com", custom: false });
    expect(r.publicOrigin(spoofed)).toBe("http://acme.example.com");
  });

  // The named header replaces `X-Forwarded-Host` rather than adding to it: the
  // platform writes that one, and trusting both would route by whichever the
  // client managed to get through.
  test("wins over X-Forwarded-Host, which is no longer read at all", async () => {
    const r = withHeader();
    expect(
      await r.resolve(
        req("http://example.com/", {
          "x-app-host": "app.acme.com",
          "x-forwarded-host": "admin.example.com",
        }),
      ),
    ).toMatchObject({ host: "app.acme.com" });
    const onlyForwarded = req("http://example.com/", { "x-forwarded-host": "admin.example.com" });
    expect(await r.resolve(onlyForwarded)).toMatchObject({ host: "example.com", group: "" });
    expect(r.publicOrigin(onlyForwarded)).toBe("http://example.com");
  });

  test("`true` still means X-Forwarded-Host, and ignores any other header", async () => {
    const r = resolver({ trustProxy: true, custom });
    expect(
      await r.resolve(
        req("http://example.com/", {
          "x-forwarded-host": "admin.example.com",
          "x-app-host": "app.acme.com",
        }),
      ),
    ).toMatchObject({ host: "admin.example.com", group: "admin" });
  });

  test("an object without `hostHeader` reads X-Forwarded-Host", async () => {
    const r = resolver({ trustProxy: {}, custom });
    expect(
      await r.resolve(req("http://example.com/", { "x-forwarded-host": "admin.example.com" })),
    ).toMatchObject({ group: "admin" });
  });

  test("falls back to the request's host when the header is missing or unparseable", async () => {
    const r = withHeader();
    expect(await r.resolve(req("http://admin.example.com/"))).toMatchObject({ group: "admin" });
    expect(await r.resolve(req("http://admin.example.com/", { "x-app-host": "]" }))).toMatchObject(
      { group: "admin" },
    );
    expect(r.publicOrigin(req("http://admin.example.com:8080/", { "x-app-host": "" }))).toBe(
      "http://admin.example.com:8080",
    );
  });

  test("with the secret, the header is trusted", async () => {
    const r = withSecret();
    const proxied = behindCdn({
      "x-app-host": "app.acme.com",
      "x-app-proxy-secret": PROXY_SECRET,
    });
    expect(await r.resolve(proxied)).toMatchObject({ host: "app.acme.com", custom: true });
    expect(r.publicOrigin(proxied)).toBe("https://app.acme.com");
  });

  // Someone who reaches the origin directly, around the CDN, names any host
  // they like. Without the secret they are served by the host they connected
  // to — one they could have sent anyway — never the one they claim.
  test("a spoofed header without the secret is ignored", async () => {
    const r = withSecret();
    const spoofed = req("http://acme.example.com/", { "x-app-host": "app.acme.com" });
    expect(await r.resolve(spoofed)).toMatchObject({
      host: "acme.example.com",
      params: { tenant: "acme" },
      custom: false,
    });
    expect(r.publicOrigin(spoofed)).toBe("http://acme.example.com");
    expect(await r.resolve(behindCdn({ "x-app-host": "app.acme.com" }))).toBeNull();
  });

  test("a wrong secret is the same as none", async () => {
    const r = withSecret();
    const wrong = [
      `${PROXY_SECRET}x`,
      PROXY_SECRET.slice(0, -1),
      PROXY_SECRET.toUpperCase(),
      "",
      `${PROXY_SECRET}, ${PROXY_SECRET}`,
    ];
    for (const secret of wrong) {
      const spoofed = req("http://admin.example.com/", {
        "x-app-host": "app.acme.com",
        "x-app-proxy-secret": secret,
      });
      expect(await r.resolve(spoofed)).toMatchObject({ host: "admin.example.com" });
      expect(r.publicOrigin(spoofed)).toBe("http://admin.example.com");
    }
  });

  test("the secret in a different header is the same as none", async () => {
    const spoofed = req("http://admin.example.com/", {
      "x-app-host": "app.acme.com",
      "x-forwarded-host": PROXY_SECRET,
      "x-app-secret": PROXY_SECRET,
    });
    expect(await withSecret().resolve(spoofed)).toMatchObject({ host: "admin.example.com" });
  });

  test("the secret can gate X-Forwarded-Host too", async () => {
    const r = resolver({
      trustProxy: { secret: { header: "x-proxy-secret", value: PROXY_SECRET } },
    });
    const forwarded = { "x-forwarded-host": "admin.example.com" };
    expect(await r.resolve(req("http://example.com/", forwarded))).toMatchObject({ group: "" });
    expect(
      await r.resolve(req("http://example.com/", { ...forwarded, "x-proxy-secret": PROXY_SECRET })),
    ).toMatchObject({ group: "admin" });
  });

  // The scheme is not gated by `trustProxy` or its secret: a forged one only
  // spoils the forger's own links, and gating it would put every link on an
  // https page behind a TLS-terminating proxy back on http.
  test("X-Forwarded-Proto is read whether or not the host header is trusted", () => {
    const r = withSecret();
    expect(r.publicOrigin(req("http://admin.example.com/", { "x-forwarded-proto": "https" }))).toBe(
      "https://admin.example.com",
    );
    expect(
      r.publicOrigin(
        req("http://admin.example.com/", {
          "x-forwarded-proto": "https",
          "x-app-host": "app.acme.com",
          "x-app-proxy-secret": "wrong-secret-long-enough",
        }),
      ),
    ).toBe("https://admin.example.com");
    expect(
      r.publicOrigin(
        req("http://admin.example.com/", {
          "x-forwarded-proto": "javascript",
          "x-app-host": "app.acme.com",
          "x-app-proxy-secret": PROXY_SECRET,
        }),
      ),
    ).toBe("http://app.acme.com");
  });

  test("exposes the secret header so it can be kept from upstreams", () => {
    expect(withSecret().proxySecretHeaders).toEqual(["x-app-proxy-secret"]);
    expect(withHeader().proxySecretHeaders).toEqual([]);
    expect(resolver({ trustProxy: true }).proxySecretHeaders).toEqual([]);
  });
});

describe("trustProxy.clientIpHeader (#917)", () => {
  const trusted = () =>
    resolver({
      trustProxy: {
        hostHeader: "x-original-host",
        clientIpHeader: "X-Client-IP",
        secret: { header: "x-proxy-secret", value: PROXY_SECRET },
      },
    });
  const fromProxy = (headers: Record<string, string>) =>
    req("http://app.up.railway.app/", { "x-proxy-secret": PROXY_SECRET, ...headers });

  test("with the secret, the header's first entry is the client and replaces X-Forwarded-For", () => {
    const request = fromProxy({
      "x-client-ip": " 203.0.113.9 , 10.0.0.1",
      "x-forwarded-for": "104.28.0.1",
      "x-real-ip": "104.28.0.1",
    });

    expect(trusted().trustedClientIp(request)).toBe("203.0.113.9");
    trusted().applyClientIp(request);
    expect(request.headers.get("x-forwarded-for")).toBe("203.0.113.9");
    expect(request.headers.get("x-real-ip")).toBeNull();
  });

  test("accepts IPv6", () => {
    expect(trusted().trustedClientIp(fromProxy({ "x-client-ip": "2001:db8::1" }))).toBe(
      "2001:db8::1",
    );
  });

  test("an ip:port or [v6]:port value loses its port (#958)", () => {
    expect(trusted().trustedClientIp(fromProxy({ "x-client-ip": "203.0.113.9:443" }))).toBe(
      "203.0.113.9",
    );
    expect(trusted().trustedClientIp(fromProxy({ "x-client-ip": "[2001:db8::1]:443" }))).toBe(
      "2001:db8::1",
    );
  });

  test("without the secret, or with a wrong one, nothing changes", () => {
    for (const request of [
      req("http://app.up.railway.app/", { "x-client-ip": "203.0.113.9", "x-forwarded-for": "1.2.3.4" }),
      req("http://app.up.railway.app/", {
        "x-client-ip": "203.0.113.9",
        "x-forwarded-for": "1.2.3.4",
        "x-proxy-secret": "proxy-secret-long-enougX",
      }),
    ]) {
      expect(trusted().trustedClientIp(request)).toBeNull();
      trusted().applyClientIp(request);
      expect(request.headers.get("x-forwarded-for")).toBe("1.2.3.4");
    }
  });

  test("a missing header or one that is not an address changes nothing", () => {
    for (const value of [undefined, "", "unknown", "203.0.113.9:", "<script>"]) {
      const request = fromProxy({
        "x-forwarded-for": "1.2.3.4",
        ...(value === undefined ? {} : { "x-client-ip": value }),
      });
      expect(trusted().trustedClientIp(request)).toBeNull();
      trusted().applyClientIp(request);
      expect(request.headers.get("x-forwarded-for")).toBe("1.2.3.4");
    }
  });

  test("is off unless configured", () => {
    const request = fromProxy({ "x-client-ip": "203.0.113.9" });
    expect(resolver().trustedClientIp(request)).toBeNull();
    expect(resolver({ trustProxy: true }).trustedClientIp(request)).toBeNull();
    expect(
      resolver({
        trustProxy: { secret: { header: "x-proxy-secret", value: PROXY_SECRET } },
      }).trustedClientIp(request),
    ).toBeNull();
  });

  test("still routes by the forwarded host alongside it", async () => {
    const request = fromProxy({ "x-original-host": "acme.example.com", "x-client-ip": "203.0.113.9" });
    expect(await trusted().resolve(request)).toMatchObject({ group: ":tenant", params: { tenant: "acme" } });
  });
});

/**
 * `trustProxy` as a list (#1013): a Worker (host, client IP, its own secret)
 * in front of Azure Front Door, which also serves traffic of its own straight
 * to the app (client IP only, proven by the profile ID in `X-Azure-FDID`).
 */
describe("trustProxy as a list (#1013)", () => {
  const worker = {
    hostHeader: "x-original-host",
    clientIpHeader: "x-client-ip",
    secret: { header: "x-proxy-secret", value: PROXY_SECRET },
  };
  const frontDoor = { clientIpHeader: "x-azure-clientip", secret: { header: "x-azure-fdid", value: FDID } };
  const chain = (trustProxy = [worker, frontDoor]) =>
    resolver({
      trustProxy,
      groups: [{ subdomain: "admin" }, { subdomain: ":tenant" }],
      custom: { group: ":tenant", resolve: (host) => (host === "shop.acme.com" ? { tenant: "acme" } : null) },
    });

  /** Buyer -> Worker -> Front Door -> app: both proxies' headers arrive. */
  const throughWorker = (headers: Record<string, string> = {}) =>
    req("http://example.com/", {
      "x-original-host": "shop.acme.com",
      "x-client-ip": "203.0.113.9",
      "x-proxy-secret": PROXY_SECRET,
      // Front Door saw the Worker's egress address, not the buyer's.
      "x-azure-clientip": "104.28.0.1",
      "x-azure-fdid": FDID,
      ...headers,
    });
  /** User -> Front Door -> app. */
  const throughFrontDoor = (headers: Record<string, string> = {}) =>
    req("http://admin.example.com/", {
      "x-azure-clientip": "198.51.100.7",
      "x-azure-fdid": FDID,
      ...headers,
    });

  test("Worker -> Front Door -> app: the Worker's entry wins, for the host and the client", async () => {
    const r = chain();
    expect(r.trustedClientIp(throughWorker())).toBe("203.0.113.9");
    expect(await r.resolve(throughWorker())).toMatchObject({
      host: "shop.acme.com",
      group: ":tenant",
      params: { tenant: "acme" },
      custom: true,
    });
    expect(r.publicOrigin(throughWorker({ "x-forwarded-proto": "https" }))).toBe("https://shop.acme.com");
  });

  test("Front Door -> app: Front Door's entry names the client and leaves the host alone", async () => {
    const r = chain();
    const request = throughFrontDoor({ "x-forwarded-host": "evil.example.net" });
    expect(r.trustedClientIp(request)).toBe("198.51.100.7");
    expect(await r.resolve(request)).toMatchObject({ host: "admin.example.com", group: "admin" });
    expect(r.publicOrigin(request)).toBe("http://admin.example.com");
  });

  test("the first entry whose secret matches wins, so order matters", () => {
    // Front Door listed first claims the Worker's traffic too, and names the
    // Worker's egress address: the reason the Worker goes first.
    expect(chain([frontDoor, worker]).trustedClientIp(throughWorker())).toBe("104.28.0.1");
  });

  test("a forged Worker header around the Worker falls through to Front Door", async () => {
    const r = chain();
    const forged = throughFrontDoor({
      "x-original-host": "shop.acme.com",
      "x-client-ip": "6.6.6.6",
      "x-proxy-secret": "not-the-worker-secret-at-all",
    });
    expect(r.trustedClientIp(forged)).toBe("198.51.100.7");
    expect(await r.resolve(forged)).toMatchObject({ host: "admin.example.com" });
  });

  test("an entry without hostHeader never moves the host, even with X-Original-Host sent", async () => {
    const r = chain();
    const request = throughFrontDoor({ "x-original-host": "shop.acme.com" });
    expect(await r.resolve(request)).toMatchObject({ host: "admin.example.com", custom: false });
  });

  test("no matching secret: nothing is trusted", async () => {
    const r = chain();
    for (const request of [
      req("http://admin.example.com/", {
        "x-original-host": "shop.acme.com",
        "x-client-ip": "6.6.6.6",
        "x-azure-clientip": "6.6.6.7",
      }),
      req("http://admin.example.com/", {
        "x-original-host": "shop.acme.com",
        "x-client-ip": "6.6.6.6",
        "x-proxy-secret": "proxy-secret-long-enougX",
        "x-azure-clientip": "6.6.6.7",
        "x-azure-fdid": "another-front-door-profile",
      }),
    ]) {
      expect(r.trustedClientIp(request)).toBeNull();
      expect(await r.resolve(request)).toMatchObject({ host: "admin.example.com" });
    }
  });

  test("a later entry is not a fallback for the winner's client IP", () => {
    // The Worker's secret matched, but it sent no usable address: Front Door's
    // header names the Worker, not the buyer, so it is not read.
    const request = throughWorker({ "x-client-ip": "unknown" });
    expect(chain().trustedClientIp(request)).toBeNull();
  });

  test("exposes every entry's secret header, once each", () => {
    expect(chain().proxySecretHeaders).toEqual(["x-proxy-secret", "x-azure-fdid"]);
    expect(
      chain([
        worker,
        { clientIpHeader: "x-client-ip", secret: { header: "X-Proxy-Secret", value: `${PROXY_SECRET}-2` } },
      ]).proxySecretHeaders,
    ).toEqual(["x-proxy-secret"]);
  });

  test("each entry reads its own host header: Front Door's X-Forwarded-Host, the Worker's X-Original-Host", async () => {
    const frontDoorWithHost = { ...frontDoor, hostHeader: "x-forwarded-host" };
    const r = chain([worker, frontDoorWithHost]);
    // Panel: Host is the origin's own FQDN; Front Door names the client's host.
    const panel = req("http://web.azurewebsites.example/", {
      "x-forwarded-host": "admin.example.com",
      "x-azure-clientip": "198.51.100.7",
      "x-azure-fdid": FDID,
    });
    expect(await r.resolve(panel)).toMatchObject({ host: "admin.example.com", group: "admin" });
    expect(r.publicOrigin(panel)).toBe("http://admin.example.com");
    expect(r.trustedClientIp(panel)).toBe("198.51.100.7");
    // Shop: Front Door's X-Forwarded-Host names the Worker's target; the Worker's entry wins.
    const shop = throughWorker({ "x-forwarded-host": "shop-origin.example.com" });
    expect(await r.resolve(shop)).toMatchObject({ host: "shop.acme.com", custom: true });
    expect(r.trustedClientIp(shop)).toBe("203.0.113.9");
    // Without Front Door's secret, X-Forwarded-Host is not read.
    const direct = req("http://web.azurewebsites.example/", { "x-forwarded-host": "admin.example.com" });
    expect((await r.resolve(direct))?.host ?? null).not.toBe("admin.example.com");
  });

  test("two proxies sharing a secret header, each with its own value", async () => {
    const r = chain([
      worker,
      {
        hostHeader: "x-other-host",
        secret: { header: "x-proxy-secret", value: "the-other-proxys-secret" },
      },
    ]);
    const other = req("http://example.com/", {
      "x-other-host": "admin.example.com",
      "x-original-host": "shop.acme.com",
      "x-proxy-secret": "the-other-proxys-secret",
    });
    expect(await r.resolve(other)).toMatchObject({ host: "admin.example.com", group: "admin" });
  });
});
