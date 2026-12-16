import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

import type { ToolContext } from "../../ai/Agent";
import { s } from "../../ai/Schema";
import { MemoryAttachmentStore, ScopedAttachments } from "../../ai/store/Attachments";
import { App } from "../../app/App";
import { createRoot } from "../../client/createRoot";
import { app as resolve } from "../../foundation/app";
import { ApiRouter, type CreateRPC } from "../../http/ApiRouter";
import { Controller } from "../../http/Controller";
import { HttpRequest } from "../../http/HttpRequest";
import { McpRouter } from "../../http/McpRouter";
import { ViewRouter } from "../../http/ViewRouter";
import { Kernel } from "../../kernel";
import type { ReadResult } from "../file-storage/drivers/types";
import { ApiRouteDispatcher } from "../router/ApiRouteDispatcher";
import {
  DEFAULT_MCP_SCOPE,
  McpRegistry,
  McpToolError,
  type McpCaller,
  type McpRemotePrincipal,
} from "./McpRegistry";

/**
 * An optional upload field (#1491): a route whose body has `logo?: File` can
 * be a tool, local and remote, that changes only the name.
 */

const BOB = { id: 2, name: "bob" };

class UpdateItemRequest extends HttpRequest<{ name: string; logo?: File }, { itemId: string }> {
  schema = {
    name: { required: "Name is required" },
    logo: { file: "Logo must be a file" },
  };
}

const handled: unknown[] = [];

class Items extends Controller {
  async update(req = new UpdateItemRequest()) {
    const input = await req.input();
    const logo = input.get("logo") as File | undefined | null;
    const seen = {
      itemId: req.params.itemId,
      name: input.get("name"),
      logo: logo instanceof File ? { name: logo.name, text: await logo.text() } : null,
    };
    handled.push(seen);
    return seen;
  }
}

class Api extends ApiRouter {
  routes = {
    "/items/:itemId": this.put(Items, "update"),
    "/mcp-stand-in": this.post(async () => await inside(new HttpRequest<any, any>())),
  };
}

let inside: (req: HttpRequest<any, any>) => Promise<unknown> = async () => ({});

class Mcp extends McpRouter<CreateRPC<Api>> {
  routes = {
    "update-item": this.fromApiRoute("PUT", "/items/:itemId", {
      description: "Rename an item, and optionally replace its logo",
      input: s.object({ name: s.string() }),
      params: { itemId: "input" },
      files: { logo: this.optionalFile("input") },
    }),
    "update-item-attached": this.fromApiRoute("PUT", "/items/:itemId", {
      description: "Rename an item, with the logo the user attached, if any",
      input: s.object({ name: s.string() }),
      params: { itemId: "input" },
      files: { logo: this.optionalFile((ctx) => ctx.turn.attachments[0]) },
    }),
    // Today's declarations, unchanged: the file is required.
    "set-logo": this.fromApiRoute("PUT", "/items/:itemId", {
      description: "Replace an item's logo",
      input: s.object({ name: s.string() }),
      params: { itemId: "input" },
      files: { logo: "input" },
    }),
    "set-logo-attached": this.fromApiRoute("PUT", "/items/:itemId", {
      description: "Replace an item's logo with the one the user attached",
      input: s.object({ name: s.string() }),
      params: { itemId: "input" },
      files: { logo: (ctx) => ctx.turn.attachments[0] },
    }),
  };
}

class AppKernel extends Kernel {
  config = {
    route: {
      api: { rootRouter: Api },
      view: {
        root: createRoot(() => createElement("div")),
        rootRouter: class extends ViewRouter {},
      },
      mcp: { router: Mcp },
    },
  };
}

const app = new App({ kernel: AppKernel });

class FakeStorage {
  readonly objects = new Map<string, Blob>();
  async put(params: any): Promise<string> {
    this.objects.set(params.name, params.body);
    return params.name;
  }
  async read(params: any): Promise<ReadResult> {
    const blob = this.objects.get(typeof params === "string" ? params : params.name)!;
    return {
      body: blob,
      start: 0,
      end: blob.size - 1,
      total: blob.size,
      partial: false,
      type: blob.type,
      name: params.name,
    };
  }
}

const attachments = new ScopedAttachments(new MemoryAttachmentStore(), new FakeStorage() as any, {
  key: "user:2",
});

const remotePrincipal: McpRemotePrincipal = {
  user: BOB as any,
  via: "oauth",
  id: "grant_1",
  scopes: [DEFAULT_MCP_SCOPE],
  clientId: "client_1",
};

/** Runs `fn` inside a request, as a transport or an agent run would. */
async function within<T>(
  kind: "local" | "remote",
  fn: (caller: McpCaller, registry: McpRegistry) => Promise<T>,
): Promise<T> {
  let out: { ok: true; value: T } | { ok: false; error: unknown } = { ok: false, error: null };
  inside = async (req) => {
    req.ctx().setUser(BOB as any);
    const caller: McpCaller =
      kind === "local" ? { kind, req } : { kind, req, principal: remotePrincipal };
    try {
      out = { ok: true, value: await fn(caller, resolve(McpRegistry)) };
    } catch (error) {
      out = { ok: false, error };
    }
    return {};
  };
  await app.fetch(new Request("http://gemi.dev/api/mcp-stand-in", { method: "POST" }));
  if (out.ok === false) throw out.error;
  return out.value;
}

const ctxWith = (turnAttachments: string[]) =>
  ({ attachments, turn: { text: "go", attachments: turnAttachments } }) as unknown as ToolContext;

const logoFile = {
  name: "logo.txt",
  mimeType: "text/plain",
  data: Buffer.from("new logo").toString("base64"),
};

beforeEach(() => {
  handled.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("an optional input file field", () => {
  test("is listed optional, locally and remotely", async () => {
    const local = await within("local", async (caller, r) =>
      r.list(caller, { names: ["update-item"] }),
    );
    const localJson = local[0].inputSchema.toJSONSchema();
    // A local model reads the strict form: present, and nullable.
    expect(localJson.properties!.logo).toMatchObject({ type: ["string", "null"] });

    const remote = await within("remote", async (caller, r) =>
      r.list(caller, { names: ["update-item"] }),
    );
    const remoteJson = remote[0].inputSchema.toJSONSchema();
    expect(remoteJson.required).toEqual(["name", "itemId"]);
    expect(remoteJson.properties!.logo).toMatchObject({
      type: ["object", "null"],
      required: ["name", "mimeType"],
    });
  });

  test("a local call sends the named attachment, or no file", async () => {
    const logo = await attachments.put(new File(["attached"], "a.txt", { type: "text/plain" }));
    const ctx = ctxWith([]);
    const run = (args: Record<string, unknown>) =>
      within("local", async (caller, r) => r.execute(caller, "update-item", args, ctx));

    expect(await run({ itemId: "i1", name: "Mug", logo: logo.id })).toEqual({
      itemId: "i1",
      name: "Mug",
      logo: { name: "a.txt", text: "attached" },
    });
    expect(await run({ itemId: "i1", name: "Mug" })).toEqual({
      itemId: "i1",
      name: "Mug",
      logo: null,
    });
    expect(await run({ itemId: "i1", name: "Mug", logo: null })).toMatchObject({ logo: null });
  });

  test("a remote call sends the file, or none when it is left out or null", async () => {
    const run = (args: Record<string, unknown>) =>
      within("remote", async (caller, r) => r.execute(caller, "update-item", args));

    expect(await run({ itemId: "i1", name: "Mug", logo: logoFile })).toEqual({
      itemId: "i1",
      name: "Mug",
      logo: { name: "logo.txt", text: "new logo" },
    });
    expect(await run({ itemId: "i1", name: "Mug" })).toMatchObject({ name: "Mug", logo: null });
    expect(await run({ itemId: "i1", name: "Mug", logo: null })).toMatchObject({ logo: null });

    // A value that is there is still checked as a file.
    const error = await run({ itemId: "i1", name: "Mug", logo: "gemi_att_1" }).catch((e) => e);
    expect(error).toBeInstanceOf(McpToolError);
    expect(error.message).toMatch(/must be an object/);
  });
});

describe("an optional bound file field", () => {
  test("a local call sends the binder's file, or none when it answers undefined", async () => {
    const logo = await attachments.put(new File(["turn"], "t.txt", { type: "text/plain" }));
    const run = (turn: string[]) =>
      within("local", async (caller, r) =>
        r.execute(caller, "update-item-attached", { itemId: "i1", name: "Mug" }, ctxWith(turn)),
      );

    expect(await run([logo.id])).toMatchObject({ logo: { name: "t.txt", text: "turn" } });
    expect(await run([])).toMatchObject({ name: "Mug", logo: null });
  });

  test("keeps the tool remote: listed without the field, and called without a file", async () => {
    const remote = await within("remote", async (caller, r) => r.list(caller));
    expect(remote.map((tool) => tool.name).sort()).toEqual([
      "set-logo",
      "update-item",
      "update-item-attached",
    ]);
    const tool = remote.find((t) => t.name === "update-item-attached")!;
    expect(Object.keys(tool.inputSchema.toJSONSchema().properties!)).toEqual(["name", "itemId"]);

    // Whatever a remote caller sends for it is dropped: the binder is not run.
    const answer = await within("remote", async (caller, r) =>
      r.execute(caller, "update-item-attached", { itemId: "i1", name: "Mug", logo: logoFile }),
    );
    expect(answer).toEqual({ itemId: "i1", name: "Mug", logo: null });
  });
});

describe("required file fields are unchanged", () => {
  test("an input file is required, locally and remotely", async () => {
    const remote = await within("remote", async (caller, r) =>
      r.list(caller, { names: ["set-logo"] }),
    );
    expect(remote[0].inputSchema.toJSONSchema().required).toEqual(["name", "itemId", "logo"]);

    const missing = await within("remote", async (caller, r) =>
      r.execute(caller, "set-logo", { itemId: "i1", name: "Mug" }),
    ).catch((e) => e);
    expect(missing).toBeInstanceOf(McpToolError);
    expect(missing.message).toMatch(/"logo" is required/);

    const nulled = await within("remote", async (caller, r) =>
      r.execute(caller, "set-logo", { itemId: "i1", name: "Mug", logo: null }),
    ).catch((e) => e);
    expect(nulled.message).toMatch(/must be an object/);
    expect(handled).toEqual([]);
  });

  test("a bound file with nothing to bind still refuses a local call, and is not remote", async () => {
    const error = await within("local", async (caller, r) =>
      r.execute(caller, "set-logo-attached", { itemId: "i1", name: "Mug" }, ctxWith([])),
    ).catch((e) => e);
    expect(error).toBeInstanceOf(McpToolError);
    expect(error.message).toMatch(/needs a file for "logo"/);

    const refused = await within("remote", async (caller, r) =>
      r.execute(caller, "set-logo-attached", { itemId: "i1", name: "Mug" }),
    ).catch((e) => e);
    expect(refused.message).toMatch(/There is no tool named "set-logo-attached"/);
    expect(handled).toEqual([]);
  });
});

describe("checked at boot", () => {
  test("an optionalFile around something that is neither a function nor input is refused", () => {
    class Broken extends McpRouter<CreateRPC<Api>> {
      routes = {
        bad: this.fromApiRoute("PUT", "/items/:itemId", {
          description: "x",
          input: s.object({ name: s.string() }),
          params: { itemId: "input" },
          files: { logo: this.optionalFile("nope" as any) },
        }),
      };
    }
    expect(() => new McpRegistry(new Broken(), resolve(ApiRouteDispatcher))).toThrow(
      /files\.logo's optionalFile must be a function or "input"/,
    );
  });
});
