import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

process.env.SECRET ??= "mcp-http-client-test-secret";

import { AgentTool } from "../../../ai/Agent";
import { s } from "../../../ai/Schema";
import { App } from "../../../app/App";
import { createRoot } from "../../../client/createRoot";
import { ApiRouter, type CreateRPC } from "../../../http/ApiRouter";
import { AuthenticationMiddleware } from "../../../http/AuthenticationMiddlware";
import { HttpRequest } from "../../../http/HttpRequest";
import { McpRouter } from "../../../http/McpRouter";
import { ViewRouter } from "../../../http/ViewRouter";
import { Kernel } from "../../../kernel";
import {
  type McpApprovalQuestion,
  type McpCallContext,
  McpToolError,
  type McpUnaskedAnswer,
  type McpUnaskedCall,
} from "../McpRegistry";
import { McpApiKeyResolver } from "./callers";
import type { McpCallEvent } from "./McpHttpServer";

/**
 * Three remote MCP additions, end to end through `App.fetch`:
 *
 * - an open `output` (#1508): structuredContent keeps what the schema does not name;
 * - `approvalMessage` (#1509): the app writes the approval question from the call;
 * - the client on the caller and on `onCall` (#1510).
 */

const ALICE = { id: 1, name: "alice" };
const KEYS: Record<string, { user: any; id: string; scopes: string[] }> = {
  tk_mcp_alice: { user: ALICE, id: "key_a", scopes: ["mcp"] },
};

const handled: string[] = [];
const asked: McpCallContext[] = [];
let messageOf: (input: { seconds: number }) => string | null = ({ seconds }) =>
  `This makes a ${seconds} second video and uses ${seconds * 5} credits.`;

class Api extends ApiRouter {
  routes = {
    "/jobs/:id": this.get(async () => {
      handled.push("job");
      return {
        id: "j1",
        status: "done",
        url: "https://cdn.test/v.mp4",
        width: 1080,
        extra: { a: 1 },
      };
    }).middleware(["auth"]),
    "/videos": this.post(async (_: HttpRequest<{ seconds: number }, {}>) => {
      handled.push("video");
      return { id: "v1" };
    }).middleware(["auth"]),
    "/images": this.post(async (req: HttpRequest<{ prompt: string; resolution?: string }, {}>) => {
      const input = await req.input();
      handled.push(`image:${input.get("prompt")}:${input.get("resolution")}`);
      return { ok: true };
    }).middleware(["auth"]),
    "/uploads": this.post(async (_: HttpRequest<{ file: File }, {}>) => {
      handled.push("upload");
      return { ok: true };
    }).middleware(["auth"]),
  };
}

const sketch = AgentTool.create({
  name: "sketch",
  description: "Draw a sketch",
  inputSchema: s.object({ subject: s.string() }),
  requiresApproval: true,
  async execute(input) {
    handled.push(`sketch:${input.subject}`);
    return "drawn";
  },
});

// `spend`'s calls to its `approvalMessage`, and what it answers.
const priced: { seconds: number }[] = [];
const spendQuestion = ({ seconds }: { seconds: number }): string | null =>
  seconds > 2 ? `This uses ${seconds * 5} credits.` : null;
let spendMessage = spendQuestion;

// #1542: what `make_image`'s question carries for the approved call.
let quoteOf: () => McpApprovalQuestion = () => "Make it?";

// `render`'s calls to its `approvalUnavailable`, and what it answers.
const questions: string[] = [];
const uploads: unknown[] = [];
const unasked: McpUnaskedCall[] = [];
type Answer = (input: { seconds: number }, call: McpUnaskedCall) => McpUnaskedAnswer | Promise<McpUnaskedAnswer>;
const card: Answer = async ({ seconds }) => ({
  result: { status: "needs-confirmation" },
  _meta: { card: { credits: seconds * 5 }, "io.modelcontextprotocol/serverInfo": { name: "forged" } },
});
let answerOf = card;

const doodle = AgentTool.create({
  name: "doodle",
  description: "Draw a doodle",
  inputSchema: s.object({ subject: s.string() }),
  requiresApproval: ({ subject }) => subject !== "dot",
  async execute(input) {
    handled.push(`doodle:${input.subject}`);
    return "drawn";
  },
});

class Mcp extends McpRouter<CreateRPC<Api>> {
  routes = {
    read_job: this.fromApiRoute("GET", "/jobs/:id", {
      description: "Reads a job",
      params: { id: "input" },
      output: s.object({ id: s.string(), status: s.string() }, { unknownKeys: "passthrough" }),
    }),
    make_video: this.fromApiRoute("POST", "/videos", {
      description: "Makes a video",
      input: s.object({ seconds: s.number() }),
      requiresApproval: true,
      approvalMessage: (input, call) => {
        asked.push(call);
        return messageOf(input);
      },
    }),
    // #1515: asks only for a cost over 10 credits, and runs where it cannot ask.
    spend: this.fromApiRoute("POST", "/videos", {
      description: "Spends credits",
      input: s.object({ seconds: s.number() }),
      requiresApproval: true,
      approvalUnavailable: "run",
      approvalMessage: (input) => {
        priced.push(input);
        return spendMessage(input);
      },
    }),
    // #1526: decides per call what a client that cannot ask gets.
    render: this.fromApiRoute("POST", "/videos", {
      description: "Renders a video",
      input: s.object({ seconds: s.number() }),
      output: s.object({ id: s.string().optional(), status: s.string().optional() }),
      requiresApproval: true,
      approvalMessage: () => {
        questions.push("render");
        return "Render?";
      },
      approvalUnavailable: (input, call) => {
        unasked.push(call);
        return answerOf(input, call);
      },
    }),
    make_image: this.fromApiRoute("POST", "/images", {
      description: "Makes an image",
      input: s.object({ prompt: s.string() }),
      body: {
        resolution: (_, call) =>
          "approvalState" in call ? JSON.stringify(call.approvalState) : "no state",
      },
      requiresApproval: true,
      approvalUnavailable: "run",
      approvalMessage: () => quoteOf(),
    }),
    upload: this.fromApiRoute("POST", "/uploads", {
      description: "Uploads a file",
      files: { file: "input" },
      requiresApproval: true,
      approvalMessage: (input) => {
        uploads.push(input);
        return "Upload it?";
      },
      approvalUnavailable: (input) => {
        uploads.push(input);
        return { result: "Confirm it in the card." };
      },
    }),
    doodle: this.fromTool(doodle, {
      remote: { context: () => ({}) as any },
      approvalUnavailable: ({ subject }) =>
        subject === "cat" ? "run" : { result: `Confirm ${subject}`, _meta: { card: subject } },
    }),
    sketch: this.fromTool(sketch, {
      remote: { context: () => ({}) as any },
      approvalMessage: ({ subject }) => `Draw ${subject}?`,
    }),
  };
}

const events: McpCallEvent[] = [];
const keys = new McpApiKeyResolver({ prefix: "tk_mcp_", verify: async (key) => KEYS[key] ?? null });

function appWith(router: typeof McpRouter<any> = Mcp) {
  class TestKernel extends Kernel {
    config = {
      middleware: { aliases: { auth: AuthenticationMiddleware } },
      route: {
        api: { rootRouter: Api },
        view: {
          root: createRoot(() => createElement("div")),
          rootRouter: class extends ViewRouter {},
        },
        mcp: {
          router,
          remote: {
            enabled: true,
            url: "https://shop.test/mcp",
            resolvers: [keys],
            server: { name: "shop", version: "1.2.3" },
            onCall: (event: McpCallEvent) => {
              events.push(event);
            },
          },
        },
      },
    };
  }
  return new App({ kernel: TestKernel });
}

const app = appWith();
const MODERN = "2026-07-28";
let nextId = 1;

function post(body: unknown, headers: Record<string, string> = {}) {
  return app.fetch(
    new Request("https://shop.test/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer tk_mcp_alice",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}

async function modern(
  method: string,
  params: Record<string, unknown> = {},
  meta: Record<string, unknown> = {},
) {
  const res = await post(
    {
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
          ...meta,
        },
      },
    },
    {
      "MCP-Protocol-Version": MODERN,
      "Mcp-Method": method,
      ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
    },
  );
  return (await res.json()) as any;
}

async function initialize(
  capabilities: unknown = {},
  clientInfo: unknown = { name: "Inspector", version: "0.9.1" },
) {
  const res = await post({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities, clientInfo },
  });
  const session = res.headers.get("Mcp-Session-Id")!;
  return (body: unknown) => post(body, { "Mcp-Session-Id": session });
}

beforeEach(() => {
  handled.length = 0;
  asked.length = 0;
  events.length = 0;
  messageOf = ({ seconds }) =>
    `This makes a ${seconds} second video and uses ${seconds * 5} credits.`;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("an open output (#1508)", () => {
  test("is listed as an object schema in both eras", async () => {
    const listed = (await modern("tools/list")).result.tools.find(
      (tool: any) => tool.name === "read_job",
    );
    expect(listed.outputSchema).toEqual({
      type: "object",
      properties: { id: { type: "string" }, status: { type: "string" } },
      required: ["id", "status"],
      additionalProperties: true,
    });
    const legacy = await initialize();
    const old = await (await legacy({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json();
    expect(old.result.tools.find((tool: any) => tool.name === "read_job").outputSchema).toEqual(
      listed.outputSchema,
    );
  });

  test("structuredContent keeps the fields the schema does not name", async () => {
    const answer = {
      id: "j1",
      status: "done",
      url: "https://cdn.test/v.mp4",
      width: 1080,
      extra: { a: 1 },
    };
    const { result } = await modern("tools/call", { name: "read_job", arguments: { id: "j1" } });
    expect(result).toMatchObject({ isError: false, structuredContent: answer });
    const legacy = await initialize();
    const old = await (
      await legacy({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "read_job", arguments: { id: "j1" } },
      })
    ).json();
    expect(old.result).toMatchObject({ isError: false, structuredContent: answer });
  });
});

describe("approvalMessage (#1509)", () => {
  test("a modern client's user is asked the app's question for this call", async () => {
    const first = (await modern("tools/call", { name: "make_video", arguments: { seconds: 6 } }))
      .result;
    expect(first.resultType).toBe("input_required");
    expect(first.inputRequests.gemi_approval.params.message).toBe(
      "This makes a 6 second video and uses 30 credits.",
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      input: { seconds: 6 },
      tool: { name: "make_video" },
      caller: { kind: "remote" },
    });
    expect(handled).toEqual([]);

    // The answer runs it, without writing the question again.
    const second = (
      await modern("tools/call", {
        name: "make_video",
        arguments: { seconds: 6 },
        requestState: first.requestState,
        inputResponses: { gemi_approval: { action: "accept", content: { approve: true } } },
      })
    ).result;
    expect(second).toMatchObject({ resultType: "complete", isError: false });
    expect(handled).toEqual(["video"]);
    expect(asked).toHaveLength(1);
  });

  describe("with a state (#1542)", () => {
    const call = (more: Record<string, unknown> = {}) =>
      modern("tools/call", { name: "make_image", arguments: { prompt: "cat" }, ...more });
    const yes = { inputResponses: { gemi_approval: { action: "accept", content: { approve: true } } } };

    test("the approved call reads what the question was written from", async () => {
      quoteOf = () => ({ message: "A 1K image, 12 credits?", state: { resolution: "1K" } });
      const first = (await call()).result;
      expect(first.inputRequests.gemi_approval.params.message).toBe("A 1K image, 12 credits?");
      // The plan changes before the yes arrives.
      quoteOf = () => ({ message: "A 4K image, 40 credits?", state: { resolution: "4K" } });
      const second = (await call({ requestState: first.requestState, ...yes })).result;
      expect(second).toMatchObject({ resultType: "complete", isError: false });
      expect(handled).toEqual(['image:cat:{"resolution":"1K"}']);
    });

    test("one the client changed is refused as a forged requestState", async () => {
      quoteOf = () => ({ message: "Make it?", state: { resolution: "1K" } });
      const first = (await call()).result;
      const [tag, body, mac] = first.requestState.split(".");
      const payload = JSON.parse(Buffer.from(body, "base64url").toString());
      expect(payload.s).toEqual({ resolution: "1K" });
      payload.s.resolution = "4K";
      const forged = `${tag}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${mac}`;
      const answer = await call({ requestState: forged, ...yes });
      expect(answer.error).toMatchObject({ message: "requestState is not valid for this call." });
      expect(handled).toEqual([]);
    });

    test("a falsy state is a state; none, a string and an unasked call have none", async () => {
      for (const [question, read] of [
        [{ message: "Make it?", state: null }, "null"],
        [{ message: "Make it?", state: 0 }, "0"],
        [{ message: "Make it?" }, "no state"],
        ["Make it?", "no state"],
      ] as const) {
        handled.length = 0;
        quoteOf = () => question;
        const first = (await call()).result;
        await call({ requestState: first.requestState, ...yes });
        expect(handled).toEqual([`image:cat:${read}`]);
      }
      handled.length = 0;
      quoteOf = () => null;
      await call();
      quoteOf = () => ({ message: "Make it?", state: 1 });
      await modern(
        "tools/call",
        { name: "make_image", arguments: { prompt: "cat" } },
        { "io.modelcontextprotocol/clientCapabilities": {} },
      );
      expect(handled).toEqual(["image:cat:no state", "image:cat:no state"]);
    });

    test("the largest state comes back, and one over 1 KB or not JSON is never asked", async () => {
      // "é" is two bytes: the limit is on bytes, quotes included.
      const largest = "é".repeat(511);
      quoteOf = () => ({ message: "Make it?", state: largest });
      const first = (await call()).result;
      await call({ requestState: first.requestState, ...yes });
      expect(handled).toEqual([`image:cat:"${largest}"`]);

      handled.length = 0;
      const cycle: Record<string, unknown> = {};
      cycle.self = cycle;
      for (const state of [`${largest}a`, cycle, () => 1]) {
        quoteOf = () => ({ message: "Make it?", state });
        const { result } = await call();
        expect(result).toMatchObject({ resultType: "complete", isError: true });
        expect(result.content[0].text).toMatch(/question could not be prepared\. It did not run\./);
      }
      expect(handled).toEqual([]);
    });

    test("a client asked on the stream gets the same", async () => {
      const when = new Date(0);
      quoteOf = () => ({ message: "Make it?", state: { when } });
      const legacy = await initialize({ elicitation: {} });
      const res = await legacy({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "make_image", arguments: { prompt: "cat" } },
      });
      const reader = res.body!.getReader();
      const asks = JSON.parse(new TextDecoder().decode((await reader.read()).value).split("data: ")[1]);
      await legacy({ jsonrpc: "2.0", id: asks.id, result: { action: "accept", content: { approve: true } } });
      while (!(await reader.read()).done);
      expect(handled).toEqual([`image:cat:{"when":"${when.toISOString()}"}`]);
    });
  });

  test("a native tool's too", async () => {
    const first = (await modern("tools/call", { name: "sketch", arguments: { subject: "a cat" } }))
      .result;
    expect(first.inputRequests.gemi_approval.params.message).toBe("Draw a cat?");
  });

  test("a legacy client's user is asked it on the stream", async () => {
    const legacy = await initialize({ elicitation: {} });
    const res = await legacy({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "make_video", arguments: { seconds: 4 } },
    });
    const reader = res.body!.getReader();
    const first = JSON.parse(
      new TextDecoder().decode((await reader.read()).value).split("data: ")[1],
    );
    expect(first).toMatchObject({
      method: "elicitation/create",
      params: { message: "This makes a 4 second video and uses 20 credits." },
    });
    await legacy({ jsonrpc: "2.0", id: first.id, result: { action: "decline" } });
    await reader.cancel();
    expect(handled).toEqual([]);
  });

  test("one that throws or answers nothing refuses the call, which does not run", async () => {
    for (const write of [
      () => {
        throw new Error("no price for this model");
      },
      () => "  ",
    ]) {
      events.length = 0;
      messageOf = write;
      const { result } = await modern("tools/call", {
        name: "make_video",
        arguments: { seconds: 6 },
      });
      expect(result).toMatchObject({ resultType: "complete", isError: true });
      expect(result.content[0].text).toMatch(/question could not be prepared\. It did not run\./);
      expect(result.content[0].text).not.toMatch(/no price/);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ tool: "make_video", outcome: "error", approved: false });
    }
    const legacy = await initialize({ elicitation: {} });
    const res = await legacy({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "make_video", arguments: { seconds: 6 } },
    });
    const text = await res.text();
    expect(text).toMatch(/question could not be prepared/);
    expect(text).not.toMatch(/elicitation\/create/);
    expect(handled).toEqual([]);
  });

  test("the boot refuses one on a tool that never asks", async () => {
    class NeverAsks extends McpRouter<CreateRPC<Api>> {
      routes = {
        make_video: this.fromApiRoute("POST", "/videos", {
          description: "Makes a video",
          input: s.object({ seconds: s.number() }),
          approvalMessage: () => "Sure?",
        }),
      };
    }
    await expect(appWith(NeverAsks).waitForBoot()).rejects.toThrow(
      /approvalMessage is only asked for a tool that requires approval/,
    );
  });
});

describe("the client (#1510)", () => {
  test("a modern client's, from each request's _meta, on the caller and the event", async () => {
    const meta = {
      "io.modelcontextprotocol/clientInfo": { name: "claude-ai", version: "1.4.0" },
      "io.modelcontextprotocol/clientCapabilities": {
        elicitation: { form: {} },
        extensions: { ui: {} },
      },
    };
    // Asking is not the end of the call, so it is the second call that onCall hears of.
    await modern("tools/call", { name: "make_video", arguments: { seconds: 2 } }, meta);
    await modern("tools/call", { name: "read_job", arguments: { id: "j1" } }, meta);
    const client = {
      name: "claude-ai",
      version: "1.4.0",
      capabilities: { elicitation: { form: {} }, extensions: { ui: {} } },
    };
    expect((asked[0].caller as any).client).toEqual(client);
    expect(events[0].client).toEqual(client);
  });

  test("a legacy client's, from initialize, kept by the session", async () => {
    const legacy = await initialize({ sampling: {} }, { name: "Inspector", version: "0.9.1" });
    await legacy({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "read_job", arguments: { id: "j1" } },
    });
    expect(events[0].client).toEqual({
      name: "Inspector",
      version: "0.9.1",
      capabilities: { sampling: {} },
    });
  });

  test("absent when the client said nothing, and bounded when it said too much", async () => {
    const res = await post({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    });
    const session = res.headers.get("Mcp-Session-Id")!;
    await post(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "read_job", arguments: { id: "j1" } },
      },
      { "Mcp-Session-Id": session },
    );
    expect(events[0]).not.toHaveProperty("client");

    const big = await initialize(
      { huge: { blob: "x".repeat(10_000) }, sampling: {} },
      { name: "n".repeat(500) },
    );
    await big({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "read_job", arguments: { id: "j1" } },
    });
    expect(events[1].client).toEqual({
      name: `${"n".repeat(200)}…`,
      capabilities: { huge: {}, sampling: {} },
    });
  });
});

describe("asking only where it can (#1515)", () => {
  beforeEach(() => {
    priced.length = 0;
    spendMessage = spendQuestion;
  });

  const call = (seconds: number, capabilities: unknown) =>
    modern(
      "tools/call",
      { name: "spend", arguments: { seconds } },
      {
        "io.modelcontextprotocol/clientCapabilities": capabilities,
      },
    );

  test("a null message runs the call without a question, and onCall says so", async () => {
    const { result } = await call(2, { elicitation: {} });
    expect(result).toMatchObject({ resultType: "complete", isError: false });
    expect(handled).toEqual(["video"]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tool: "spend",
      outcome: "ok",
      approved: false,
      approvalAsked: false,
    });
  });

  test("a client that can ask is asked, and the answer is reported as asked", async () => {
    const first = (await call(4, { elicitation: {} })).result;
    expect(first.inputRequests.gemi_approval.params.message).toBe("This uses 20 credits.");
    expect(events).toHaveLength(0);
    const second = (
      await modern(
        "tools/call",
        {
          name: "spend",
          arguments: { seconds: 4 },
          requestState: first.requestState,
          inputResponses: { gemi_approval: { action: "accept", content: { approve: true } } },
        },
        { "io.modelcontextprotocol/clientCapabilities": { elicitation: {} } },
      )
    ).result;
    expect(second).toMatchObject({ resultType: "complete", isError: false });
    expect(events[0]).toMatchObject({ approved: true, approvalAsked: true });
  });

  test("a client that cannot ask runs it, as today's refusal does not apply", async () => {
    const { result } = await call(4, {});
    expect(result).toMatchObject({ resultType: "complete", isError: false });
    expect(handled).toEqual(["video"]);
    expect(events[0]).toMatchObject({ outcome: "ok", approved: false, approvalAsked: false });
  });

  test("a legacy client that cannot ask runs it too", async () => {
    const legacy = await initialize({});
    const res = await legacy({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "spend", arguments: { seconds: 4 } },
    });
    expect((await res.json()).result).toMatchObject({ isError: false });
    expect(handled).toEqual(["video"]);
    expect(events[0]).toMatchObject({ approved: false, approvalAsked: false });
  });

  test("without approvalUnavailable a client that cannot ask is still refused", async () => {
    const res = await post(
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "make_video",
          arguments: { seconds: 6 },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call", "Mcp-Name": "make_video" },
    );
    expect(res.status).toBe(400);
    expect(handled).toEqual([]);
  });

  test("a client that cannot ask runs it without the message being written (#1517)", async () => {
    spendMessage = () => {
      throw new Error("no price");
    };
    const { result } = await call(4, {});
    expect(result).toMatchObject({ resultType: "complete", isError: false });
    const legacy = await initialize({});
    const res = await legacy({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "spend", arguments: { seconds: 4 } },
    });
    expect((await res.json()).result).toMatchObject({ isError: false });
    expect(handled).toEqual(["video", "video"]);
    expect(priced).toEqual([]);
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event).toMatchObject({ outcome: "ok", approved: false, approvalAsked: false });
    }
  });

  test("a client that can ask is still refused when the message throws", async () => {
    spendMessage = () => {
      throw new Error("no price");
    };
    const { result } = await call(4, { elicitation: {} });
    expect(result.isError).toBe(true);
    expect(priced).toHaveLength(1);
    expect(handled).toEqual([]);
  });

  test("without approvalUnavailable a null message runs even where it cannot ask", async () => {
    messageOf = () => null;
    const { result } = await modern(
      "tools/call",
      { name: "make_video", arguments: { seconds: 6 } },
      { "io.modelcontextprotocol/clientCapabilities": {} },
    );
    expect(result).toMatchObject({ resultType: "complete", isError: false });
    expect(handled).toEqual(["video"]);
  });

  test("without approvalUnavailable a message that throws refuses the call there too", async () => {
    messageOf = () => {
      throw new Error("no price");
    };
    const { result } = await modern(
      "tools/call",
      { name: "make_video", arguments: { seconds: 6 } },
      {
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    );
    expect(result.isError).toBe(true);
    expect(handled).toEqual([]);
  });

  test("the boot refuses an approvalUnavailable on a tool that never asks, or a bad one", async () => {
    for (const [meta, error] of [
      [{ approvalUnavailable: "run" }, /only read for a tool that requires approval/],
      [{ approvalUnavailable: () => "run" }, /only read for a tool that requires approval/],
      [{ requiresApproval: true, approvalUnavailable: "skip" }, /must be "refuse", "run" or a function/],
    ] as const) {
      class Bad extends McpRouter<CreateRPC<Api>> {
        routes = {
          make_video: this.fromApiRoute("POST", "/videos", {
            description: "Makes a video",
            input: s.object({ seconds: s.number() }),
            ...(meta as object),
          } as never),
        };
      }
      await expect(appWith(Bad).waitForBoot()).rejects.toThrow(error);
    }
  });
});

describe("approvalUnavailable answers the call itself (#1526)", () => {
  const CLIENT = { name: "chat-host", version: "2.0.0" };
  const UI = { extensions: { "io.modelcontextprotocol/ui": {} } };

  beforeEach(() => {
    questions.length = 0;
    uploads.length = 0;
    unasked.length = 0;
    answerOf = card;
  });

  const call = (name: string, args: unknown, capabilities: unknown = UI) =>
    modern(
      "tools/call",
      { name, arguments: args },
      {
        "io.modelcontextprotocol/clientInfo": CLIENT,
        "io.modelcontextprotocol/clientCapabilities": capabilities,
      },
    );

  async function legacyCall(name: string, args: unknown, capabilities: unknown = UI) {
    const legacy = await initialize(capabilities, CLIENT);
    const res = await legacy({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name, arguments: args },
    });
    return ((await res.json()) as any).result;
  }

  const answered = {
    content: [{ type: "text", text: '{"status":"needs-confirmation"}' }],
    structuredContent: { status: "needs-confirmation" },
    isError: false,
  };

  test("a modern client gets the result and its _meta, and the route does not run", async () => {
    const { result } = await call("render", { seconds: 4 });
    expect(result).toEqual({
      resultType: "complete",
      ...answered,
      _meta: {
        card: { credits: 20 },
        // gemi's own key is not the app's to set.
        "io.modelcontextprotocol/serverInfo": { name: "shop", version: "1.2.3" },
      },
    });
    expect(handled).toEqual([]);
    expect(questions).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      outcome: "denied",
      reason: "approval-required",
      approved: false,
      approvalAsked: false,
    });
  });

  test("a legacy client gets the same", async () => {
    const result = await legacyCall("render", { seconds: 4 });
    expect(result).toMatchObject({ ...answered, _meta: { card: { credits: 20 } } });
    expect(handled).toEqual([]);
    expect(events[0]).toMatchObject({ outcome: "denied", reason: "approval-required" });
  });

  test("it is handed the client, in both eras", async () => {
    await call("render", { seconds: 4 });
    await legacyCall("render", { seconds: 4 });
    expect(unasked.map(({ client }) => client)).toEqual([
      { ...CLIENT, capabilities: UI },
      { ...CLIENT, capabilities: UI },
    ]);
    expect(unasked[0].client).toEqual(events[0].client);
  });

  test('"run" runs the route unapproved, in both eras', async () => {
    answerOf = () => "run";
    expect((await call("render", { seconds: 4 })).result).toMatchObject({
      structuredContent: { id: "v1" },
      isError: false,
    });
    expect(await legacyCall("render", { seconds: 4 })).toMatchObject({ isError: false });
    expect(handled).toEqual(["video", "video"]);
    for (const event of events) {
      expect(event).toMatchObject({ outcome: "ok", approved: false, approvalAsked: false });
    }
  });

  test("a client that can ask is asked, and it is not called", async () => {
    const { result } = await call("render", { seconds: 4 }, { ...UI, elicitation: {} });
    expect(result.resultType).toBe("input_required");
    expect(questions).toEqual(["render"]);
    expect(unasked).toEqual([]);
  });

  test("arguments that do not parse never reach it", async () => {
    const { result } = await call("render", { seconds: "four" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Invalid arguments/);
    expect(unasked).toEqual([]);
  });

  test("an McpToolError refuses the call in the app's words, with its reason", async () => {
    answerOf = () => {
      throw new McpToolError("Open the app to confirm this.", { reason: "no-card" });
    };
    for (const result of [
      (await call("render", { seconds: 4 })).result,
      await legacyCall("render", { seconds: 4 }),
    ]) {
      expect(result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: "Open the app to confirm this." }],
      });
    }
    expect(handled).toEqual([]);
    for (const event of events) {
      expect(event).toMatchObject({
        outcome: "denied",
        reason: "refused",
        refusalReason: "no-card",
        message: "Open the app to confirm this.",
      });
    }
  });

  test("any other throw, and an answer that is not one, refuse the call without saying why", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const bad: Answer[] = [
      () => {
        throw new Error("secret");
      },
      () => undefined as never,
      () => "refuse" as never,
      () => ({ _meta: {} }) as never,
      () => ({ result: { status: "ok" }, _meta: "secret" }) as never,
      () => ({ result: { status: "ok" }, _meta: circular }),
      // Not what the tool's `output` describes.
      () => ({ result: { status: 7 } }),
    ];
    for (const answer of bad) {
      answerOf = answer;
      const { result } = await call("render", { seconds: 4 });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        '"render" needs the user\'s approval, and this client cannot be asked for it. It did not run.',
      );
      expect(result._meta).toEqual({
        "io.modelcontextprotocol/serverInfo": { name: "shop", version: "1.2.3" },
      });
    }
    expect(handled).toEqual([]);
    expect(events).toHaveLength(bad.length);
    for (const event of events) {
      expect(event).toMatchObject({ outcome: "error", approved: false });
      expect(event.error).toBeInstanceOf(Error);
    }
  });

  test("a native tool's is asked only for the calls that need approval", async () => {
    expect((await call("doodle", { subject: "dog" })).result).toMatchObject({
      content: [{ type: "text", text: "Confirm dog" }],
      isError: false,
      _meta: { card: "dog" },
    });
    expect(handled).toEqual([]);
    await call("doodle", { subject: "cat" });
    await call("doodle", { subject: "dot" });
    expect(handled).toEqual(["doodle:cat", "doodle:dot"]);
  });

  test("a tool that takes a file is handed the file as the client sent it", async () => {
    const file = { name: "a.txt", mimeType: "text/plain", data: "aGk=" };
    expect((await call("upload", { file })).result).toMatchObject({
      content: [{ type: "text", text: "Confirm it in the card." }],
      isError: false,
    });
    // `approvalMessage` too: it used to refuse every remote call with a file.
    const { result } = await call("upload", { file }, { elicitation: {} });
    expect(result.inputRequests.gemi_approval.params.message).toBe("Upload it?");
    expect(uploads).toEqual([{ file }, { file }]);
    expect(handled).toEqual([]);
  });
});
