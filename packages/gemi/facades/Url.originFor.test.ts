import { afterEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

import { App } from "../app/App";
import { createRoot } from "../client/createRoot";
import { ApiRouter } from "../http/ApiRouter";
import { HttpRequest } from "../http/HttpRequest";
import { ViewRouter } from "../http/ViewRouter";
import { Kernel } from "../kernel";
import type { DomainsConfig } from "../services/router/config";
import { isLoopbackHost, originFor } from "../utils/originFor";
import { Url } from "./Url";

process.env.SECRET ??= "test-secret";

/**
 * `Url.originFor(host, request)`: the scheme a link to `host` gets — http on a
 * loopback host, else the request's, with `X-Forwarded-Proto` read only from a
 * trusted proxy — and the port it keeps.
 */

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isLoopbackHost", () => {
  test.each([
    "localhost",
    "LOCALHOST",
    "localhost:5173",
    "localhost.",
    "acme.localhost",
    "acme.localhost:5173",
    "127.0.0.1",
    "127.0.0.1:3000",
    "127.1.2.3",
    "127.1",
    "::1",
    "[::1]",
    "[::1]:8080",
    "[0:0:0:0:0:0:0:1]",
  ])("%s is loopback", (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  test.each([
    "example.com",
    "localhost.example.com",
    "notlocalhost",
    "128.0.0.1",
    "10.0.0.1",
    "0.0.0.0",
    "::2",
    "http://localhost",
    "localhost/path",
    "user@localhost",
    "",
  ])("%s is not", (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });
});

describe("originFor", () => {
  test("uses the given scheme for a public host", () => {
    expect(originFor("acme.example.com", "https")).toBe("https://acme.example.com");
    expect(originFor("acme.example.com", "http")).toBe("http://acme.example.com");
  });

  test("a loopback host is always http", () => {
    expect(originFor("acme.localhost:5173", "https")).toBe("http://acme.localhost:5173");
    expect(originFor("127.0.0.1:3000", "https")).toBe("http://127.0.0.1:3000");
    expect(originFor("::1", "https")).toBe("http://[::1]");
    expect(originFor("[::1]:8080", "https")).toBe("http://[::1]:8080");
  });

  test("keeps a port, drops only the scheme's default", () => {
    expect(originFor("example.com:8443", "https")).toBe("https://example.com:8443");
    expect(originFor("example.com:443", "https")).toBe("https://example.com");
    expect(originFor("example.com:80", "https")).toBe("https://example.com:80");
    expect(originFor("localhost:80", "https")).toBe("http://localhost");
  });

  test("lowercases and trims the host", () => {
    expect(originFor("  Acme.Example.COM ", "https")).toBe("https://acme.example.com");
  });

  test.each(["https://example.com", "example.com/path", "user@example.com", "example.com?x", "exa mple.com", "", "example.com:99999"])(
    "refuses %j",
    (host) => {
      expect(() => originFor(host, "https")).toThrow("is not a hostname");
    },
  );
});

class OriginApi extends ApiRouter {
  routes = {
    "/origin": this.get((req = new HttpRequest()) => {
      const host = new URL(req.rawRequest.url).searchParams.get("host")!;
      return { current: Url.originFor(host), given: Url.originFor(host, req) };
    }),
  };
}

const kernelWith = (domains?: Partial<DomainsConfig>) =>
  class extends Kernel {
    config = {
      route: {
        api: { rootRouter: OriginApi },
        view: { root: createRoot(() => createElement("div")), rootRouter: class extends ViewRouter {} },
        ...(domains ? { domains: { root: "example.com", ...domains } } : {}),
      },
    };
  };

async function origin(
  target: App,
  host: string,
  { url = "http://example.com", headers = {} }: { url?: string; headers?: Record<string, string> } = {},
) {
  const res = (await target.fetch(
    new Request(`${url}/api/origin?host=${encodeURIComponent(host)}`, { headers }),
  )) as Response;
  const body = (await res.json()) as { current: string; given: string };
  // The current request and the one passed in are the same request.
  expect(body.current).toBe(body.given);
  return body.given;
}

describe("Url.originFor", () => {
  const trusted = new App({ kernel: kernelWith({ trustProxyScheme: true }) });
  const untrusted = new App({ kernel: kernelWith({}) });
  const noDomains = new App({ kernel: kernelWith() });
  const withSecret = new App({
    kernel: kernelWith({ trustProxy: { secret: { header: "x-proxy-secret", value: "proxy-secret-long-enough" } } }),
  });

  test("follows the request's own scheme", async () => {
    expect(await origin(untrusted, "acme.example.com", { url: "https://example.com" })).toBe(
      "https://acme.example.com",
    );
    expect(await origin(untrusted, "acme.example.com")).toBe("http://acme.example.com");
  });

  test("under trustProxyScheme, X-Forwarded-Proto decides", async () => {
    const forwarded = { headers: { "x-forwarded-proto": "https" } };
    expect(await origin(trusted, "acme.example.com", forwarded)).toBe("https://acme.example.com");
    expect(await origin(trusted, "acme.example.com")).toBe("http://acme.example.com");
  });

  test("under trustProxy, X-Forwarded-Proto decides only with the secret", async () => {
    expect(
      await origin(withSecret, "acme.example.com", {
        headers: { "x-forwarded-proto": "https", "x-proxy-secret": "proxy-secret-long-enough" },
      }),
    ).toBe("https://acme.example.com");
    expect(await origin(withSecret, "acme.example.com", { headers: { "x-forwarded-proto": "https" } })).toBe(
      "http://acme.example.com",
    );
  });

  test("an untrusted X-Forwarded-Proto is ignored either way", async () => {
    expect(await origin(untrusted, "acme.example.com", { headers: { "x-forwarded-proto": "https" } })).toBe(
      "http://acme.example.com",
    );
    expect(
      await origin(untrusted, "acme.example.com", {
        url: "https://example.com",
        headers: { "x-forwarded-proto": "http" },
      }),
    ).toBe("https://acme.example.com");
    // Without `route.domains` there is nothing to trust it with.
    expect(await origin(noDomains, "acme.example.com", { headers: { "x-forwarded-proto": "https" } })).toBe(
      "http://acme.example.com",
    );
  });

  test("a value other than http or https is not a scheme", async () => {
    expect(await origin(trusted, "acme.example.com", { headers: { "x-forwarded-proto": "javascript" } })).toBe(
      "http://acme.example.com",
    );
  });

  test("a loopback host is http even over https", async () => {
    const forwarded = { headers: { "x-forwarded-proto": "https" } };
    expect(await origin(trusted, "acme.localhost:5173", forwarded)).toBe("http://acme.localhost:5173");
    expect(await origin(trusted, "127.0.0.1:3000", { url: "https://example.com" })).toBe("http://127.0.0.1:3000");
  });

  test("accepts a raw Request", () => {
    const req = new Request("https://example.com/");
    expect(Url.originFor("acme.example.com", req)).toBe("https://acme.example.com");
  });

  test("outside a request, takes the scheme from Url.origin()", () => {
    vi.stubEnv("HOST_NAME", "https://example.com");
    expect(Url.originFor("acme.example.com:8443")).toBe("https://acme.example.com:8443");
    vi.stubEnv("HOST_NAME", "http://example.com");
    expect(Url.originFor("acme.example.com")).toBe("http://acme.example.com");
  });

  test("outside a request with nothing configured, throws — but not for a loopback host", () => {
    vi.stubEnv("HOST_NAME", "");
    vi.stubEnv("APP_URL", "");
    expect(() => Url.originFor("acme.example.com")).toThrow("needs `HOST_NAME`");
    expect(Url.originFor("localhost:5173")).toBe("http://localhost:5173");
  });

  test("names a bad host before anything else", () => {
    vi.stubEnv("HOST_NAME", "");
    vi.stubEnv("APP_URL", "");
    expect(() => Url.originFor("https://acme.example.com")).toThrow("is not a hostname");
  });

  test("Url.isLoopback", () => {
    expect(Url.isLoopback("acme.localhost:5173")).toBe(true);
    expect(Url.isLoopback("acme.example.com")).toBe(false);
  });
});
