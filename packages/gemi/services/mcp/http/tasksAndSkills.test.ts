import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

process.env.SECRET ??= "mcp-http-test-secret";

import { s } from "../../../ai/Schema";
import { App } from "../../../app/App";
import { createRoot } from "../../../client/createRoot";
import { ApiRouter, type CreateRPC } from "../../../http/ApiRouter";
import { AuthenticationMiddleware } from "../../../http/AuthenticationMiddlware";
import { HttpRequest } from "../../../http/HttpRequest";
import { McpRouter } from "../../../http/McpRouter";
import { ViewRouter } from "../../../http/ViewRouter";
import { Kernel } from "../../../kernel";
import { McpToolError, type McpCaller, type McpTaskState } from "../McpRegistry";
import { McpApiKeyResolver } from "./callers";
import type { McpCallEvent } from "./McpHttpServer";
import type { McpSkill } from "./skills";

/**
 * MCP's tasks and skills extensions on `route.mcp.remote` (#1533), through
 * `App.fetch`, as a client sees them.
 */

const TASKS = "io.modelcontextprotocol/tasks";
const SKILLS = "io.modelcontextprotocol/skills";
const MODERN = "2026-07-28";
const FOLLOWS = { extensions: { [TASKS]: {} } };
const FOLLOWS_AND_ASKS = { ...FOLLOWS, elicitation: { form: {} } };

const ALICE = { id: 1, name: "alice" };
const BOB = { id: 2, name: "bob" };
const KEYS: Record<string, { user: any; id: string; scopes: string[] }> = {
  tk_mcp_alice: { user: ALICE, id: "key_a", scopes: ["make", "read"] },
  tk_mcp_alice2: { user: ALICE, id: "key_a2", scopes: ["make", "read"] },
  tk_mcp_bob: { user: BOB, id: "key_b", scopes: ["make", "read"] },
};

type Job = { id: string; status: string };
let job: Job = { id: "job-1", status: "running" };
const made: unknown[] = [];

class Api extends ApiRouter {
  routes = {
    "/videos": this.post(async (_: HttpRequest<{ prompt: string }, {}>): Promise<Job> => {
      const req = new HttpRequest<{ prompt: string }, {}>();
      const { prompt } = (await req.input()).toJSON();
      if (prompt === "broke") throw new McpToolError("never shown");
      made.push(prompt);
      return job;
    }).middleware(["auth"]),
    "/me": this.get(async () => ({ id: new HttpRequest<any, any>().ctx().user?.id })).middleware(["auth"]),
  };
}

let start: (job: Job) => any;
let get: (id: string, caller: McpCaller) => any;
let cancel: (id: string, caller: McpCaller) => any;
const answered: unknown[] = [];

class Mcp extends McpRouter<CreateRPC<Api>> {
  scopes = {
    make: { description: "Make videos", names: ["make-video", "delete-video"] },
    read: { description: "Read", names: ["whoami"] },
  };
  routes = {
    "make-video": this.fromApiRoute("POST", "/videos", {
      description: "Makes a video",
      input: s.object({ prompt: s.string() }),
      result: (job) => ({ video: job.id }),
      output: s.object({ video: s.string() }),
      task: {
        start: (job) => start(job),
        get: (id, caller) => get(id, caller),
        update: (id, answers) => void answered.push([id, answers]),
        cancel: (id, caller) => cancel(id, caller),
      },
    }),
    "delete-video": this.fromApiRoute("POST", "/videos", {
      description: "Asks first",
      input: s.object({ prompt: s.string() }),
      requiresApproval: true,
      task: { start: (job) => ({ taskId: job.id }), get: () => ({ status: "working" }) },
    }),
    whoami: this.fromApiRoute("GET", "/me", { description: "Who" }),
  };
}

class Plain extends McpRouter<CreateRPC<Api>> {
  routes = { whoami: this.fromApiRoute("GET", "/me", { description: "Who" }) };
}

const audited: McpCallEvent[] = [];
let note: string | null = null;

function appWith(router: any, remote: Record<string, unknown> = {}) {
  return new App({
    kernel: class extends Kernel {
      config = {
        middleware: { aliases: { auth: AuthenticationMiddleware } },
        route: {
          api: { rootRouter: Api },
          view: { root: createRoot(() => createElement("div")), rootRouter: class extends ViewRouter {} },
          mcp: {
            router,
            remote: {
              enabled: true,
              url: "https://shop.test/mcp",
              resolvers: [new McpApiKeyResolver({ prefix: "tk_mcp_", verify: async (key) => KEYS[key] ?? null })],
              server: { name: "shop", version: "1" },
              onCall: (event: McpCallEvent) => void audited.push(event),
              answerNote: () => note,
              ...remote,
            },
          },
        },
      } as any;
    },
  });
}

const app = appWith(Mcp);

type Options = { key?: string; capabilities?: unknown; name?: string | null; app?: App };

async function rpc(method: string, params: Record<string, unknown> = {}, options: Options = {}) {
  const named = options.name === undefined ? (params.taskId ?? params.name ?? params.uri) : options.name;
  const res = (await (options.app ?? app).fetch(
    new Request("https://shop.test/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.key ?? "tk_mcp_alice"}`,
        "MCP-Protocol-Version": MODERN,
        "Mcp-Method": method,
        ...(typeof named === "string" ? { "Mcp-Name": named } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientCapabilities": options.capabilities ?? FOLLOWS,
          },
        },
      }),
    }),
  )) as Response;
  const body: any = await res.json();
  if (body.result?._meta) delete body.result._meta;
  return { status: res.status, ...body };
}

async function legacy(target: App) {
  const send = async (body: unknown, headers: Record<string, string> = {}) =>
    (await target.fetch(
      new Request("https://shop.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tk_mcp_alice", ...headers },
        body: JSON.stringify(body),
      }),
    )) as Response;
  const opened = await send({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: FOLLOWS, clientInfo: { name: "t", version: "0" } },
  });
  const session = opened.headers.get("Mcp-Session-Id")!;
  return {
    initialized: ((await opened.json()) as any).result,
    call: async (method: string, params = {}) =>
      (await (await send({ jsonrpc: "2.0", id: 1, method, params }, { "Mcp-Session-Id": session })).json()) as any,
  };
}

const make = (options?: Options, prompt = "a cat") =>
  rpc("tools/call", { name: "make-video", arguments: { prompt } }, options);
const startTask = async (options?: Options) => (await make(options)).result.taskId as string;

beforeEach(() => {
  job = { id: "job-1", status: "running" };
  made.length = 0;
  answered.length = 0;
  audited.length = 0;
  note = null;
  start = (job) => (job.status === "running" ? { taskId: job.id, pollIntervalMs: 5000, ttlMs: 60_000 } : null);
  get = () => ({ status: "working", statusMessage: "Frame 3" });
  cancel = () => ({ status: "cancelled" });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("tasks: the start", () => {
  test("a client that follows tasks is answered with one, once the route has run", async () => {
    const before = Date.now();
    const { result } = await make();
    expect(made).toEqual(["a cat"]);
    expect(result).toEqual({
      resultType: "task",
      taskId: expect.stringMatching(/^[\x21-\x7e]{1,128}$/),
      status: "working",
      createdAt: expect.any(String),
      lastUpdatedAt: result.createdAt,
      ttlMs: 60_000,
      pollIntervalMs: 5000,
    });
    expect(Date.parse(result.createdAt)).toBeGreaterThanOrEqual(before);
  });

  test("any other client is answered as without tasks, and start is not asked", async () => {
    const asked = vi.fn();
    start = asked;
    const plain = { resultType: "complete", structuredContent: { video: "job-1" }, isError: false };
    for (const capabilities of [{}, { extensions: {} }, { extensions: { [TASKS]: true } }]) {
      expect((await make({ capabilities })).result).toMatchObject(plain);
    }
    const old = await legacy(app);
    expect((await old.call("tools/call", { name: "make-video", arguments: { prompt: "x" } })).result).toEqual({
      content: [{ type: "text", text: '{"video":"job-1"}' }],
      structuredContent: { video: "job-1" },
      isError: false,
    });
    expect((await old.call("tasks/get", { taskId: "x" })).error.code).toBe(-32601);
    expect(asked).not.toHaveBeenCalled();
  });

  test("start answering null sends the tool's own answer", async () => {
    job = { id: "job-1", status: "done" };
    expect((await make()).result).toMatchObject({ resultType: "complete", structuredContent: { video: "job-1" } });
  });

  test("a route that refuses, or a start that fails, is an ordinary error", async () => {
    expect((await make(undefined, "broke")).result).toMatchObject({ resultType: "complete", isError: true });
    for (const bad of [{ taskId: "has space" }, { taskId: "" }, {}, { taskId: "x", ttlMs: -1 }]) {
      start = () => bad;
      expect((await make()).result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: '"make-video" failed on the server.' }],
      });
    }
  });

  test("approval comes first: no task before the user said yes", async () => {
    const params = { name: "delete-video", arguments: { prompt: "x" } };
    const asked = await rpc("tools/call", params, { capabilities: FOLLOWS_AND_ASKS });
    expect(asked.result.resultType).toBe("input_required");
    expect(made).toEqual([]);
    const done = await rpc(
      "tools/call",
      {
        ...params,
        requestState: asked.result.requestState,
        inputResponses: { gemi_approval: { action: "accept", content: { approve: true } } },
      },
      { capabilities: FOLLOWS_AND_ASKS },
    );
    expect(done.result.resultType).toBe("task");
  });
});

describe("tasks: following one", () => {
  test("tasks/get answers the app's state under the app's id, on any instance", async () => {
    const taskId = await startTask();
    const seen: unknown[] = [];
    get = (id, caller) => {
      seen.push([id, (caller as any).principal.user.id]);
      return { status: "working", statusMessage: "Frame 3", updatedAt: "2026-12-29T10:00:00Z", pollIntervalMs: 9000 };
    };
    const another = appWith(Mcp);
    const { result } = await rpc("tasks/get", { taskId }, { app: another });
    expect(result).toEqual({
      resultType: "complete",
      taskId,
      status: "working",
      statusMessage: "Frame 3",
      createdAt: expect.any(String),
      lastUpdatedAt: "2026-12-29T10:00:00.000Z",
      ttlMs: 60_000,
      pollIntervalMs: 9000,
    });
    expect(seen).toEqual([["job-1", 1]]);
    expect((await rpc("tasks/get", { taskId })).result.createdAt).toBe(result.createdAt);
  });

  test("completed carries the tool's own answer, held to its output, with the note", async () => {
    const taskId = await startTask();
    get = () => ({ status: "completed", result: { video: "v1" }, _meta: { card: 1 } });
    note = "Refresh your tools.";
    expect((await rpc("tasks/get", { taskId })).result).toMatchObject({
      status: "completed",
      result: {
        content: [
          { type: "text", text: '{"video":"v1"}' },
          { type: "text", text: "Refresh your tools." },
        ],
        structuredContent: { video: "v1" },
        isError: false,
        _meta: { card: 1 },
      },
    });
    note = null;
    get = () => ({ status: "completed", result: { nope: true } });
    expect((await rpc("tasks/get", { taskId })).result.result).toEqual({
      content: [{ type: "text", text: '"make-video" failed on the server.' }],
      isError: true,
    });
    get = () => ({ status: "completed", error: "The prompt was refused." });
    expect((await rpc("tasks/get", { taskId })).result.result).toEqual({
      content: [{ type: "text", text: "The prompt was refused." }],
      isError: true,
    });
  });

  test("failed carries an error", async () => {
    const taskId = await startTask();
    get = () => ({ status: "failed", message: "The provider is down." });
    expect((await rpc("tasks/get", { taskId })).result).toMatchObject({
      status: "failed",
      error: { code: -32603, message: "The provider is down." },
    });
  });

  test("input_required asks with an elicitation, and tasks/update hands over the answers", async () => {
    const taskId = await startTask();
    const requestedSchema = { type: "object", properties: { size: { type: "string" } } };
    get = () => ({ status: "input_required", inputRequests: { size: { message: "Which size?", requestedSchema } } });
    const asked = await rpc("tasks/get", { taskId }, { capabilities: FOLLOWS_AND_ASKS });
    expect(asked.result.inputRequests).toEqual({
      size: { method: "elicitation/create", params: { mode: "form", message: "Which size?", requestedSchema } },
    });
    const mute = await rpc("tasks/get", { taskId });
    expect(mute.error).toMatchObject({ code: -32021, data: { requiredCapabilities: { elicitation: { form: {} } } } });

    const inputResponses = {
      size: { action: "accept", content: { size: "L" } },
      other: { action: "decline", content: { ignored: 1 } },
      junk: "x",
      odd: { action: "maybe" },
    };
    expect((await rpc("tasks/update", { taskId, inputResponses })).result).toEqual({ resultType: "complete" });
    expect(answered).toEqual([["job-1", { size: { action: "accept", content: { size: "L" } }, other: { action: "decline" } }]]);
    expect((await rpc("tasks/update", { taskId })).result).toEqual({ resultType: "complete" });
    expect(answered).toHaveLength(1);
  });

  test("tasks/cancel is acknowledged, with a cancel hook or without", async () => {
    const taskId = await startTask();
    const cancelled = vi.fn(() => ({ status: "working" }) as McpTaskState);
    cancel = cancelled;
    expect((await rpc("tasks/cancel", { taskId })).result).toEqual({ resultType: "complete" });
    expect(cancelled).toHaveBeenCalledWith("job-1", expect.objectContaining({ kind: "remote" }));
  });

  test("another credential's id, a forged one and an unknown one are all not found", async () => {
    const taskId = await startTask();
    const read = vi.fn(() => ({ status: "working" }));
    get = read;
    cancel = read;
    const notFound = { code: -32602, message: "Task not found" };
    const forged = taskId.replace("job-1", "job-2");
    expect(forged).not.toBe(taskId);
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      for (const key of ["tk_mcp_bob", "tk_mcp_alice2"]) {
        expect((await rpc(method, { taskId }, { key })).error).toEqual(notFound);
      }
      for (const id of [forged, "job-1", taskId.replace("make-video", "delete-video"), "gmt1.make-video.1--.x.job-1"]) {
        expect((await rpc(method, { taskId: id })).error).toEqual(notFound);
      }
    }
    expect(read).not.toHaveBeenCalled();
    get = () => null;
    expect((await rpc("tasks/get", { taskId })).error).toEqual(notFound);
  });

  test("a tool the credential no longer reaches has no tasks", async () => {
    const taskId = await startTask();
    const { scopes } = KEYS.tk_mcp_alice;
    KEYS.tk_mcp_alice.scopes = ["read"];
    try {
      expect((await rpc("tasks/get", { taskId })).error.message).toBe("Task not found");
    } finally {
      KEYS.tk_mcp_alice.scopes = scopes;
    }
  });

  test("the client must declare the extension and repeat the id in Mcp-Name", async () => {
    const taskId = await startTask();
    const undeclared = await rpc("tasks/get", { taskId }, { capabilities: {} });
    expect(undeclared).toMatchObject({
      status: 400,
      error: { code: -32021, data: { requiredCapabilities: { extensions: { [TASKS]: {} } } } },
    });
    for (const name of [null, "job-1"]) {
      expect(await rpc("tasks/get", { taskId }, { name })).toMatchObject({ status: 400, error: { code: -32020 } });
    }
  });

  test("a hook that throws, or answers no state, is logged and an internal error", async () => {
    const taskId = await startTask();
    const bad = [
      () => {
        throw new Error("secret detail");
      },
      () => ({ status: "paused" }),
      () => ({ status: "input_required", inputRequests: {} }),
      () => ({ status: "input_required", inputRequests: { size: { message: "Which size?" } } }),
      () => "working",
    ];
    for (const read of bad) {
      get = read;
      const answer = await rpc("tasks/get", { taskId }, { capabilities: FOLLOWS_AND_ASKS });
      expect(answer).toMatchObject({ status: 500, error: { code: -32603, message: "Internal error." } });
    }
    expect(console.error).toHaveBeenCalledTimes(bad.length);
    expect(audited).toHaveLength(1);
  });

  test("onCall is told of the start, of a finished get and of a cancel, not of the polls between", async () => {
    const taskId = await startTask();
    await rpc("tasks/get", { taskId });
    get = () => ({ status: "completed", error: "Refused." });
    await rpc("tasks/get", { taskId });
    get = () => ({ status: "completed", result: { video: "v" } });
    await rpc("tasks/get", { taskId });
    await rpc("tasks/cancel", { taskId });
    expect(audited.map(({ tool, outcome, message, task }) => ({ tool, outcome, message, task }))).toEqual([
      { tool: "make-video", outcome: "ok", message: undefined, task: { id: "job-1", method: "tools/call", status: "working" } },
      { tool: "make-video", outcome: "error", message: "Refused.", task: { id: "job-1", method: "tasks/get", status: "completed" } },
      { tool: "make-video", outcome: "ok", message: undefined, task: { id: "job-1", method: "tasks/get", status: "completed" } },
      { tool: "make-video", outcome: "ok", message: undefined, task: { id: "job-1", method: "tasks/cancel", status: "cancelled" } },
    ]);
  });
});

describe("skills", () => {
  const files = { "SKILL.md": "# Import\n\nSee references/fields.md. Çok kolay.", "references/fields.md": "name, price" };
  const importing: McpSkill = { name: "import-products", description: 'Say "import": when to', files };
  let skills: (caller: McpCaller) => any = () => [importing];
  const skilled = appWith(Plain, { skills: (caller: McpCaller) => skills(caller) });
  const on = { app: skilled, capabilities: {} };
  const URI = "skill://import-products/SKILL.md";

  beforeEach(() => {
    skills = () => [importing];
  });

  test("skills/list describes each file by the bytes resources/read serves", async () => {
    const { result } = await rpc("skills/list", {}, on);
    expect(result).toMatchObject({ resultType: "complete", ttlMs: 60_000, cacheScope: "private" });
    const [entry] = result.skills;
    expect(entry).toMatchObject({
      uri: URI,
      frontmatter: { name: "import-products", description: 'Say "import": when to' },
    });
    expect(entry.resources.map((r: any) => r.uri)).toEqual([URI, "skill://import-products/references/fields.md"]);
    for (const { uri, digest, size } of entry.resources) {
      const [content] = (await rpc("resources/read", { uri }, on)).result.contents;
      const bytes = Buffer.from(content.text, "utf8");
      expect(content).toMatchObject({ uri, mimeType: "text/markdown" });
      expect(size).toBe(bytes.byteLength);
      expect(digest).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
    }
    const text = (await rpc("resources/read", { uri: URI }, on)).result.contents[0].text;
    expect(text).toMatch(/^---\nname: "import-products"\ndescription: .*\n---\n\n# Import/);
    expect((await rpc("skills/get", { uri: URI }, on)).result.skill).toEqual(entry);
  });

  test("a SKILL.md with its own frontmatter is served as written, every field listed", async () => {
    const text = "---\nname: import-products\ndescription: >\n  When to\n  import\nmetadata:\n  version: 2\n---\nBody";
    skills = () => [{ ...importing, description: "When to import", files: { "SKILL.md": text } }];
    const [entry] = (await rpc("skills/list", {}, on)).result.skills;
    expect(entry.frontmatter).toEqual({ name: "import-products", description: "When to import\n", metadata: { version: 2 } });
    expect((await rpc("resources/read", { uri: URI }, on)).result.contents[0].text).toBe(text);
  });

  test("per caller: another's skill is not found", async () => {
    skills = (caller) => ((caller as any).principal.user.id === 1 ? [importing] : []);
    const bob = { ...on, key: "tk_mcp_bob" };
    expect((await rpc("skills/list", {}, bob)).result.skills).toEqual([]);
    expect((await rpc("skills/get", { uri: URI }, bob)).error.code).toBe(-32602);
    expect((await rpc("resources/read", { uri: URI }, bob)).error.code).toBe(-32602);
    expect((await rpc("resources/read", { uri: "skill://import-products/nope.md" }, on)).error.code).toBe(-32602);
  });

  test("declared in server/discover only when set, with resources; an older client sees nothing of it", async () => {
    const discover = async (target: App) => (await rpc("server/discover", {}, { app: target })).result.capabilities;
    expect(await discover(skilled)).toEqual({ tools: {}, resources: {}, extensions: { [SKILLS]: {} } });
    expect(await discover(app)).toEqual({ tools: {}, extensions: { [TASKS]: {} } });
    expect((await rpc("resources/list", {}, on)).result.resources).toEqual([]);
    const old = await legacy(skilled);
    expect(old.initialized.capabilities).toEqual({ tools: { listChanged: false } });
    for (const method of ["skills/list", "resources/list"]) expect((await old.call(method)).error.code).toBe(-32601);
  });

  test("a skill no client could load is logged and an internal error", async () => {
    const bad: unknown[] = [
      "x",
      [{ ...importing, name: "Import Products" }],
      [{ ...importing, description: "" }],
      [{ ...importing, files: {} }],
      [{ ...importing, files: { ...files, "../secret.md": "x" } }],
      [{ ...importing, files: { ...files, "a.md": 1 } }],
      [{ ...importing, files: { "SKILL.md": "---\nname: other\ndescription: x\n---\n" } }],
      [{ ...importing, files: { "SKILL.md": "---\nname: import-products\ndescription: x\n---\n" } }],
      [{ ...importing, files: { "SKILL.md": "---\nname: import-products\n" } }],
      [importing, importing],
    ];
    for (const answer of bad) {
      skills = () => answer;
      expect((await rpc("skills/list", {}, on)).error).toEqual({ code: -32603, message: "Internal error." });
    }
    expect(console.error).toHaveBeenCalledTimes(bad.length);
  });
});

describe("an app that sets neither", () => {
  const plain = appWith(Plain);

  test("has no such methods and declares nothing", async () => {
    expect((await rpc("server/discover", {}, { app: plain })).result.capabilities).toEqual({ tools: {} });
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel", "skills/list", "skills/get", "resources/list"]) {
      expect(await rpc(method, {}, { app: plain })).toMatchObject({
        status: 404,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  });

  test("the boot refuses a task or skills of the wrong shape", async () => {
    await expect(appWith(Plain, { skills: [] }).waitForBoot()).rejects.toThrow(/skills must be a function/);
    const routed = (task: any) =>
      appWith(
        class extends McpRouter<CreateRPC<Api>> {
          routes = { whoami: this.fromApiRoute("GET", "/me", { description: "Who", task }) };
        },
      ).waitForBoot();
    await expect(routed({ start: () => null })).rejects.toThrow(/task needs a start and a get/);
    await expect(routed({ start: () => null, get: () => null, cancel: 1 })).rejects.toThrow(/task.cancel must be/);
  });
});
