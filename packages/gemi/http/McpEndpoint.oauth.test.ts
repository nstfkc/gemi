import { createHash } from "node:crypto";
import { createElement } from "react";
import { describe, expect, test } from "vitest";

process.env.SECRET ??= "mcp-endpoint-oauth-test-secret";

import { s } from "../ai/Schema";
import { App } from "../app/App";
import { createRoot } from "../client/createRoot";
import { Kernel } from "../kernel";
import { MemoryMcpOAuthStore } from "../services/mcp/http/oauth/store";
import { ApiRouter } from "./ApiRouter";
import { HttpRequest } from "./HttpRequest";
import { McpEndpoint } from "./McpEndpoint";
import { ViewRouter } from "./ViewRouter";

/**
 * `McpEndpoint` with `caller = { oauth }` (#1468): every host is its own
 * authorization server over its own users, end to end through `App.fetch`.
 */

type Shop = { slug: string; users: Record<string, { id: string; email: string }> };

const SHOPS: Record<string, Shop> = {
  acme: { slug: "acme", users: { "1": { id: "1", email: "ann@acme.test" } } },
  bolt: { slug: "bolt", users: { "1": { id: "1", email: "bob@bolt.test" } } },
};

const store = new MemoryMcpOAuthStore();

class ShopMcp extends McpEndpoint<Shop> {
  caller = {
    oauth: {
      store,
      scopes: { read: "See your orders.", write: "Place orders." },
      findUser: (id: string, shop: Shop) => (shop.users[id] as never) ?? null,
      // The host's own sign-in: a header stands in for its session cookie.
      sessionUser: (shop: Shop, req: HttpRequest<any, any>) =>
        (shop.users[req.rawRequest.headers.get("x-session-user") ?? ""] as never) ?? null,
      signInUrl: (back: string) => `/sign-in?next=${encodeURIComponent(back)}`,
      appName: (shop: Shop) => shop.slug,
    },
  };

  context(req: HttpRequest<any, any>) {
    return SHOPS[req.domain?.params.shop ?? ""] ?? null;
  }

  tools = {
    whoami: this.tool({
      description: "Who the caller is.",
      inputSchema: s.object({}),
      scopes: ["read", "write"],
      run: (_args, { caller, context }) => ({ shop: context.slug, email: (caller!.user as any).email, scopes: caller!.scopes }),
    }),
    order: this.tool({
      description: "Places an order.",
      inputSchema: s.object({}),
      scopes: ["write"],
      run: () => ({ ok: true }),
    }),
  };
  resources = {
    "ui://shop/orders.html": {
      name: "orders",
      mimeType: "text/html",
      scopes: ["write"],
      read: (shop: Shop, _req: HttpRequest<any, any>, caller: any) => `<p>${shop.slug} ${caller?.user.email}</p>`,
    },
    "ui://shop/public.html": { name: "public", mimeType: "text/html", read: () => "<p>hi</p>" },
  };
}

class ShopRoot extends ApiRouter {
  routes = {
    "/mcp": this.mcp(ShopMcp),
    "/.well-known": this.mcpWellKnown(ShopMcp, "/mcp"),
  };
}

function makeApp(domains: Record<string, unknown> = {}) {
  class TestKernel extends Kernel {
    config = {
      route: {
        api: { rootRouter: class extends ApiRouter {} },
        view: { root: createRoot(() => createElement("div")), rootRouter: class extends ViewRouter {} },
        domains: {
          root: "shop.test",
          ...domains,
          groups: [
            {
              subdomain: ":shop",
              exists: async () => true,
              api: { rootRouter: class extends ApiRouter {}, unprefixedRouter: ShopRoot },
            },
          ],
        },
      },
    };
  }
  return new App({ kernel: TestKernel as never });
}

const app = makeApp();
const REDIRECT = "https://client.test/callback";
const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

function send(host: string, path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
  return app.fetch(new Request(`https://${host}${path}`, { ...init, redirect: "manual" }));
}

function mcp(host: string, token: string | null, method: string, params?: Record<string, unknown>) {
  return send(host, "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
}

/** Registers a client, signs in on `host`, consents, and redeems the code. */
async function signIn(host: string, scope = "read write") {
  const registered = await send(host, "/mcp/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", client_name: "test" }),
  });
  expect(registered.status).toBe(201);
  const { client_id } = (await registered.json()) as { client_id: string };

  const query = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    scope,
    resource: `https://${host}/mcp`,
  });
  const authorized = await send(host, `/mcp/oauth/authorize?${query}`);
  expect(authorized.status).toBe(302);
  const consentUrl = new URL(authorized.headers.get("location")!);
  expect(consentUrl.origin).toBe(`https://${host}`);
  const request = consentUrl.searchParams.get("request")!;

  // Signed out: sent to the host's own sign-in.
  const signedOut = await send(host, `${consentUrl.pathname}${consentUrl.search}`);
  expect(signedOut.status).toBe(302);
  expect(signedOut.headers.get("location")).toMatch(/^\/sign-in\?next=%2Fmcp%2Foauth%2Fconsent/);

  const page = await send(host, `${consentUrl.pathname}${consentUrl.search}`, { headers: { "x-session-user": "1" } });
  expect(page.status).toBe(200);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1];

  const decided = await send(host, "/mcp/oauth/consent", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: `https://${host}`,
      "x-session-user": "1",
    },
    body: new URLSearchParams({ request, csrf, decision: "allow" }).toString(),
  });
  expect(decided.status).toBe(303);
  const back = new URL(decided.headers.get("location")!);
  expect(back.searchParams.get("iss")).toBe(`https://${host}/mcp`);

  const token = await send(host, "/mcp/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: back.searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: VERIFIER,
    }).toString(),
  });
  expect(token.status).toBe(200);
  return {
    ...((await token.json()) as { access_token: string; refresh_token: string; scope: string }),
    client_id,
    request,
  };
}

describe("McpEndpoint caller = { oauth }", () => {
  test("a call without a token is a 401 that points at the host's metadata", async () => {
    const res = await mcp("acme.shop.test", null, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://acme.shop.test/mcp/.well-known/oauth-protected-resource", scope="read write"',
    );
  });

  test("metadata is per host, under the endpoint and at the origin's well-known paths", async () => {
    for (const host of ["acme.shop.test", "bolt.shop.test"]) {
      for (const path of ["/mcp/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
        const body = (await (await send(host, path)).json()) as any;
        expect(body.resource).toBe(`https://${host}/mcp`);
        expect(body.authorization_servers).toEqual([`https://${host}/mcp`]);
        expect(body.scopes_supported).toEqual(["read", "write"]);
      }
      const server = (await (await send(host, "/.well-known/oauth-authorization-server/mcp")).json()) as any;
      expect(server.issuer).toBe(`https://${host}/mcp`);
      expect(server.token_endpoint).toBe(`https://${host}/mcp/oauth/token`);
      expect(server.registration_endpoint).toBe(`https://${host}/mcp/oauth/register`);
    }
  });

  test("an unknown host has no authorization server", async () => {
    expect((await send("nope.shop.test", "/mcp/.well-known/oauth-protected-resource")).status).toBe(404);
  });

  test("a signed-in caller's tools run as the host's user", async () => {
    const { access_token, scope } = await signIn("acme.shop.test");
    expect(scope).toBe("read write");
    const listed = (await (await mcp("acme.shop.test", access_token, "tools/list")).json()) as any;
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["whoami", "order"]);
    const called = (await (
      await mcp("acme.shop.test", access_token, "tools/call", { name: "whoami", arguments: {} })
    ).json()) as any;
    expect(called.result.structuredContent).toEqual({ shop: "acme", email: "ann@acme.test", scopes: ["read", "write"] });
  });

  test("a token issued on one host is refused on another", async () => {
    const { access_token } = await signIn("acme.shop.test");
    const res = await mcp("bolt.shop.test", access_token, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(res.headers.get("www-authenticate")).toContain("not issued for this server");
  });

  test("a consent request from one host is refused on another", async () => {
    const { request } = await signIn("acme.shop.test");
    const page = await send("bolt.shop.test", `/mcp/oauth/consent?request=${encodeURIComponent(request)}`, {
      headers: { "x-session-user": "1" },
    });
    expect(page.status).toBe(400);
  });

  test("scopes decide the tools: a read-only token neither lists nor calls a write tool", async () => {
    const { access_token, scope } = await signIn("bolt.shop.test", "read");
    expect(scope).toBe("read");
    const listed = (await (await mcp("bolt.shop.test", access_token, "tools/list")).json()) as any;
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["whoami"]);
    const called = (await (
      await mcp("bolt.shop.test", access_token, "tools/call", { name: "order", arguments: {} })
    ).json()) as any;
    expect(called.error.message).toMatch(/Unknown tool/);
  });

  test("resources follow scopes on list and read, and read as the caller", async () => {
    const write = await signIn("acme.shop.test");
    const listed = (await (await mcp("acme.shop.test", write.access_token, "resources/list")).json()) as any;
    expect(listed.result.resources.map((r: { name: string }) => r.name)).toEqual(["orders", "public"]);
    const read = (await (
      await mcp("acme.shop.test", write.access_token, "resources/read", { uri: "ui://shop/orders.html" })
    ).json()) as any;
    expect(read.result.contents[0].text).toBe("<p>acme ann@acme.test</p>");

    const readOnly = await signIn("acme.shop.test", "read");
    const narrow = (await (await mcp("acme.shop.test", readOnly.access_token, "resources/list")).json()) as any;
    expect(narrow.result.resources.map((r: { name: string }) => r.name)).toEqual(["public"]);
    const refused = (await (
      await mcp("acme.shop.test", readOnly.access_token, "resources/read", { uri: "ui://shop/orders.html" })
    ).json()) as any;
    expect(refused.error.code).toBe(-32002);
  });

  test("a spoofed X-Forwarded-Proto does not change the issuer or the resource", async () => {
    const res = await send("acme.shop.test", "/mcp/.well-known/oauth-protected-resource", {
      headers: { "x-forwarded-proto": "http" },
    });
    const body = (await res.json()) as any;
    expect(body.resource).toBe("https://acme.shop.test/mcp");
    expect(body.authorization_servers).toEqual(["https://acme.shop.test/mcp"]);
  });

  test("behind trustProxyScheme, the issuer follows X-Forwarded-Proto (TLS ended in front)", async () => {
    const behindTls = makeApp({ trustProxyScheme: true });
    const metadata = (proto?: string) =>
      behindTls
        .fetch(
          new Request("http://acme.shop.test/mcp/.well-known/oauth-protected-resource", {
            headers: { "x-forwarded-proto": proto ?? "", "x-forwarded-host": "bolt.shop.test" },
          }),
        )
        .then((res) => res.json() as Promise<any>);
    expect((await metadata("https")).resource).toBe("https://acme.shop.test/mcp");
    expect((await metadata()).resource).toBe("http://acme.shop.test/mcp");
    const plain = (await (
      await makeApp().fetch(
        new Request("http://acme.shop.test/mcp/.well-known/oauth-protected-resource", {
          headers: { "x-forwarded-proto": "https" },
        }),
      )
    ).json()) as any;
    expect(plain.resource).toBe("http://acme.shop.test/mcp");
  });

  test("a refresh token sent to another host is refused there and still works on its own", async () => {
    const { refresh_token, client_id } = await signIn("acme.shop.test");
    const refresh = (host: string) =>
      send(host, "/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token, client_id }).toString(),
      });
    const elsewhere = await refresh("bolt.shop.test");
    expect(elsewhere.status).toBe(400);
    expect(((await elsewhere.json()) as any).error).toBe("invalid_grant");
    const home = await refresh("acme.shop.test");
    expect(home.status).toBe(200);
  });

  test("the error_description in WWW-Authenticate is a quoted string", async () => {
    const res = await mcp("acme.shop.test", "gmcp_at_nope", "tools/list");
    expect(res.headers.get("www-authenticate")).toMatch(/error_description="[^"\\]*"$/);
  });

  test("refuses tool scopes the endpoint does not declare, and scopes on an anonymous endpoint", () => {
    class Unknown extends McpEndpoint {
      caller = { oauth: { store, findUser: () => null, scopes: { read: "r" } } };
      tools = { t: { description: "t", inputSchema: {}, scopes: ["admin"], run: () => null } };
    }
    expect(() => new (class extends ApiRouter {})().mcp(Unknown)).toThrow(/scopes must list/);
    class Anonymous extends McpEndpoint {
      caller = "anonymous" as const;
      tools = { t: { description: "t", inputSchema: {}, scopes: ["read"], run: () => null } };
    }
    expect(() => new (class extends ApiRouter {})().mcp(Anonymous)).toThrow(/caller = \{ oauth \}/);
    expect(() => new (class extends ApiRouter {})().mcpWellKnown(Anonymous, "/mcp")).toThrow(/caller = \{ oauth \}/);
    class AnonymousResource extends McpEndpoint {
      caller = "anonymous" as const;
      tools = {};
      resources = { "ui://a/b.html": { name: "b", mimeType: "text/html", scopes: ["read"], read: () => "" } };
    }
    expect(() => new (class extends ApiRouter {})().mcp(AnonymousResource)).toThrow(/caller = \{ oauth \}/);
  });
});
