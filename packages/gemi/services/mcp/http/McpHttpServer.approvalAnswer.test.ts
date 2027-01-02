import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createElement } from "react";

process.env.SECRET ??= "mcp-http-approval-answer-test-secret";

import { AgentTool } from "../../../ai/Agent";
import { s } from "../../../ai/Schema";
import { App } from "../../../app/App";
import { createRoot } from "../../../client/createRoot";
import { ApiRouter, type CreateRPC } from "../../../http/ApiRouter";
import { AuthenticationMiddleware } from "../../../http/AuthenticationMiddlware";
import { McpRouter } from "../../../http/McpRouter";
import { ViewRouter } from "../../../http/ViewRouter";
import { Kernel } from "../../../kernel";
import { McpRegistry } from "../McpRegistry";
import { McpApiKeyResolver } from "./callers";
import type { McpCallEvent } from "./McpHttpServer";

/**
 * What counts as a yes to an approval question, and how `onCall` tells the
 * noes apart (#1548), through `App.fetch` and for both protocol eras.
 */

const handled: string[] = [];
const events: McpCallEvent[] = [];

class Api extends ApiRouter {
  routes = {
    "/pages": this.delete(async () => {
      handled.push("page");
      return { ok: true };
    }).middleware(["auth"]),
  };
}

const wipe = AgentTool.create({
  name: "wipe",
  description: "Wipes the site",
  inputSchema: s.object({}),
  requiresApproval: true,
  execute: async () => {
    handled.push("wipe");
    return { ok: true };
  },
});

class Mcp extends McpRouter<CreateRPC<Api>> {
  scopes = { write: { description: "Change your site", tags: ["write"] } };
  routes = {
    plain: this.fromApiRoute("DELETE", "/pages", {
      description: "Delete",
      tags: ["write"],
      requiresApproval: true,
    }),
    ticked: this.fromApiRoute("DELETE", "/pages", {
      description: "Delete",
      tags: ["write"],
      requiresApproval: true,
      approvalCheckbox: true,
    }),
    wipe: this.fromTool(wipe, {
      tags: ["write"],
      approvalCheckbox: true,
      remote: { context: () => ({}) as any },
    }),
  };
}

class TestKernel extends Kernel {
  config = {
    middleware: { aliases: { auth: AuthenticationMiddleware } },
    route: {
      api: { rootRouter: Api },
      view: { root: createRoot(() => createElement("div")), rootRouter: class extends ViewRouter {} },
      mcp: {
        router: Mcp,
        remote: {
          enabled: true,
          url: "https://shop.test/mcp",
          approvalTimeoutMs: 50,
          resolvers: [
            new McpApiKeyResolver({
              prefix: "tk_mcp_",
              verify: async () => ({ user: { id: 1 } as any, id: "key_a", scopes: ["write"] }),
            }),
          ],
          onCall: (event: McpCallEvent) => {
            events.push(event);
          },
        },
      },
    },
  };
}
const app = new App({ kernel: TestKernel });

let nextId = 1;
function post(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return app.fetch(
    new Request("https://shop.test/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer tk_mcp_a",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    }),
  );
}

type Asked = { schema: unknown; text: string; isError: boolean };
type Era = (tool: string, answer: unknown) => Promise<Asked>;

const modern: Era = async (tool, answer) => {
  const call = async (params: Record<string, unknown> = {}) => {
    const res = await post(
      {
        id: nextId++,
        method: "tools/call",
        params: {
          name: tool,
          arguments: {},
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
          },
        },
      },
      { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": tool },
    );
    return ((await res.json()) as any).result;
  };
  const first = await call();
  const result = await call({
    requestState: first.requestState,
    inputResponses: { gemi_approval: answer },
  });
  return {
    schema: first.inputRequests.gemi_approval.params.requestedSchema,
    text: result.content[0].text,
    isError: result.isError,
  };
};

/** Asks over the response stream; `reply` is what the client does with the question. */
async function legacyCall(
  tool: string,
  reply: (id: unknown, session: string, stream: ReadableStreamDefaultReader) => unknown,
) {
  const init = await post({
    id: nextId++,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: { elicitation: {} },
      clientInfo: { name: "t", version: "0" },
    },
  });
  const session = init.headers.get("Mcp-Session-Id")!;
  const res = await post(
    { id: nextId++, method: "tools/call", params: { name: tool, arguments: {} } },
    { "Mcp-Session-Id": session },
  );
  const reader = res.body!.getReader();
  const read = async () => {
    const { done, value } = await reader.read();
    return done ? null : JSON.parse(new TextDecoder().decode(value).split("data: ")[1]);
  };
  const question = await read();
  await reply(question.id, session, reader);
  const final = await read();
  return {
    schema: question.params.requestedSchema,
    text: final?.result.content[0].text,
    isError: final?.result.isError,
  };
}

const legacy: Era = (tool, answer) =>
  legacyCall(tool, (id, session) => post({ id, result: answer }, { "Mcp-Session-Id": session }));

const reasons = () => events.map(({ outcome, reason, approved }) => reason ?? `${outcome}:${approved}`);

beforeEach(() => {
  handled.length = 0;
  events.length = 0;
});

describe.each([
  ["a 2026-07-28 client", modern],
  ["a legacy client", legacy],
] as const)("%s", (_, ask) => {
  test("the question has no fields, and accepting it is the yes", async () => {
    for (const answer of [
      { action: "accept" },
      { action: "accept", content: {} },
      { action: "accept", content: { approve: true } },
    ]) {
      const { schema, isError } = await ask("plain", answer);
      expect(schema).toEqual({ type: "object", properties: {} });
      expect(isError).toBe(false);
    }
    expect(handled).toEqual(["page", "page", "page"]);
    expect(reasons()).toEqual(["ok:true", "ok:true", "ok:true"]);
  });

  test("everything else is a no that says which", async () => {
    const said: string[] = [];
    for (const answer of [
      { action: "decline" },
      { action: "cancel" },
      // A box left unticked in a form asked before this version was deployed.
      { action: "accept", content: { approve: false } },
      { action: "yes" },
      {},
    ]) {
      const { text, isError } = await ask("plain", answer);
      expect(isError).toBe(true);
      said.push(text);
    }
    expect(handled).toEqual([]);
    expect(reasons()).toEqual([
      "approval-declined",
      "approval-cancelled",
      "approval-unconfirmed",
      "approval-invalid",
      "approval-invalid",
    ]);
    const no = 'The user did not approve "plain", and it did not run.';
    expect(said.slice(0, 3)).toEqual([
      no,
      `${no} They closed the question without answering it.`,
      `${no} They accepted the question without ticking "Approve".`,
    ]);
  });

  test("approvalCheckbox needs the box ticked too, for a route and a native tool", async () => {
    for (const tool of ["ticked", "wipe"]) {
      const { schema } = await ask(tool, { action: "accept" });
      expect(schema).toMatchObject({
        properties: { approve: { type: "boolean" } },
        required: ["approve"],
      });
      await ask(tool, { action: "accept", content: { approve: false } });
      expect(handled).toEqual([]);
      await ask(tool, { action: "accept", content: { approve: true } });
      expect(handled.splice(0)).toHaveLength(1);
      expect(reasons()).toEqual(["approval-unconfirmed", "approval-unconfirmed", "ok:true"]);
      events.length = 0;
    }
  });
});

describe("a legacy client that brings no answer", () => {
  afterEach(() => expect(handled).toEqual([]));

  test("one that never answers is a timeout", async () => {
    const { text } = await legacyCall("plain", () => {});
    expect(text).toContain("They did not answer in time.");
    expect(reasons()).toEqual(["approval-timeout"]);
  });

  test("one that closes the call is a cancel", async () => {
    await legacyCall("plain", (_id, _session, stream) => stream.cancel());
    await expect.poll(reasons).toEqual(["approval-cancelled"]);
  });

  test("one that answers the question with an error could not ask", async () => {
    await legacyCall("plain", (id, session) =>
      post({ id, error: { code: -32602, message: "no forms" } }, { "Mcp-Session-Id": session }),
    );
    expect(reasons()).toEqual(["approval-unavailable"]);
  });
});

test("approvalCheckbox is refused at boot where it would not be read", () => {
  const boot = (meta: Record<string, unknown>) => () =>
    new McpRegistry(
      new (class extends McpRouter<CreateRPC<Api>> {
        routes = {
          plain: this.fromApiRoute("DELETE", "/pages", { description: "Delete", ...meta } as any),
        };
      })(),
      {} as any,
    );
  expect(boot({ approvalCheckbox: true })).toThrow(/approvalCheckbox is only read for a tool that requires approval/);
  expect(boot({ requiresApproval: true, approvalCheckbox: "yes" })).toThrow(/must be true or false/);
});
