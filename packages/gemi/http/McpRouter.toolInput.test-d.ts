/**
 * Type-level tests for `fromApiRoute`'s `toolInput` (#1501): fields only the
 * tool reads, in the tool's input, never a field of the route's body or of
 * `input`.
 *
 * Run with `bun run typecheck` (or `bun run test:types`).
 */
import { describe, expectTypeOf, test } from "vitest";

import { s } from "../ai/Schema";
import { ApiRouter, type CreateRPC } from "./ApiRouter";
import { Controller } from "./Controller";
import { HttpRequest } from "./HttpRequest";
import { McpRouteDeclaration, McpRouter } from "./McpRouter";

class ItemController extends Controller {
  remove(req = new HttpRequest<{}, { itemId: string }>()) {
    return { removed: true };
  }
  rename(req = new HttpRequest<{ name: string; image?: File }, { itemId: string }>()) {
    return { ok: true };
  }
  status(req = new HttpRequest<{ verbose?: boolean }, { jobId: string }>()) {
    return { done: false };
  }
}

class Api extends ApiRouter {
  routes = {
    "/items/:itemId": this.delete(ItemController, "remove"),
    "/items/:itemId/name": this.put(ItemController, "rename"),
    "/jobs/:jobId": this.get(ItemController, "status"),
  };
}

type Routes = CreateRPC<Api>;

describe("fromApiRoute toolInput", () => {
  test("its fields join the tool's input, beside input's and the params'", () => {
    class Mcp extends McpRouter<Routes> {
      routes = {
        delete_item: this.fromApiRoute("DELETE", "/items/:itemId", {
          description: "Delete an item",
          params: { itemId: "input" },
          toolInput: s.object({ name: s.string().optional() }),
        }),
        job_status: this.fromApiRoute("GET", "/jobs/:jobId", {
          description: "A job's status",
          input: s.object({ verbose: s.boolean().optional() }),
          params: { jobId: "input" },
          toolInput: s.object({ waitSeconds: s.number().optional() }),
          result: (data) => data,
        }),
      };
    }
    expectTypeOf(new Mcp().routes.delete_item).toEqualTypeOf<
      McpRouteDeclaration<
        "DELETE",
        "/items/:itemId",
        { name?: string | undefined; itemId: string },
        { removed: boolean },
        readonly []
      >
    >();
    expectTypeOf(new Mcp().routes.job_status).toEqualTypeOf<
      McpRouteDeclaration<
        "GET",
        "/jobs/:jobId",
        { verbose?: boolean | undefined; waitSeconds?: number | undefined; jobId: string },
        { done: boolean },
        readonly []
      >
    >();
  });

  test("a key of the route's body or of input is refused", () => {
    class Mcp extends McpRouter<Routes> {
      routes = {
        bodyField: this.fromApiRoute("PUT", "/items/:itemId/name", {
          description: "x",
          input: s.object({ name: s.string() }),
          params: { itemId: "input" },
          files: { image: "input" },
          // @ts-expect-error `name` is the route's, so it cannot also be the tool's only
          toolInput: s.object({ name: s.string() }),
        }),
        fileField: this.fromApiRoute("PUT", "/items/:itemId/name", {
          description: "x",
          input: s.object({ name: s.string() }),
          params: { itemId: "input" },
          files: { image: "input" },
          // @ts-expect-error `image` is the route's file
          toolInput: s.object({ image: s.string() }),
        }),
        optionalBodyField: this.fromApiRoute("GET", "/jobs/:jobId", {
          description: "x",
          params: { jobId: "input" },
          // @ts-expect-error `verbose` is the route's, even left out of input
          toolInput: s.object({ verbose: s.boolean() }),
        }),
        // A key the body lacks, as a field only the tool reads.
        fine: this.fromApiRoute("GET", "/jobs/:jobId", {
          description: "x",
          params: { jobId: "input" },
          toolInput: s.object({ waitSeconds: s.number() }),
        }),
      };
    }
  });
});
