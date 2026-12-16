/**
 * Type-level tests for `fromApiRoute`'s `body` hook (#1492): what it returns
 * is checked against the route's body as `input` is without it, and the
 * fields it fills are not in the tool's input.
 *
 * Run with `bun run typecheck` (or `bun run test:types`).
 */
import { describe, expectTypeOf, test } from "vitest";

import { s } from "../ai/Schema";
import { ApiRouter, type CreateRPC } from "./ApiRouter";
import { Controller } from "./Controller";
import { HttpRequest } from "./HttpRequest";
import type { McpCallContext } from "../services/mcp/McpRegistry";
import { McpRouteDeclaration, McpRouter } from "./McpRouter";

class EditItemRequest extends HttpRequest<{ name?: string; nameChanged?: string }, {}> {}

class CreateItemRequest extends HttpRequest<
  { name: string; source: "mcp" | "web"; image: File },
  {}
> {}

class ItemController extends Controller {
  edit(req = new EditItemRequest()) {
    return { ok: true };
  }
  create(req = new CreateItemRequest()) {
    return { id: 1 };
  }
  search(req = new HttpRequest<{ q: string; limit: number }>()) {
    return [] as { id: number }[];
  }
}

class Api extends ApiRouter {
  routes = {
    "/items/:itemId": this.put(ItemController, "edit"),
    "/items": this.post(ItemController, "create"),
    "/items/search": this.get(ItemController, "search"),
  };
}

type Routes = CreateRPC<Api>;

describe("fromApiRoute body", () => {
  test("body fills fields the model is never asked for", () => {
    class Mcp extends McpRouter<Routes> {
      routes = {
        update_item: this.fromApiRoute("PUT", "/items/:itemId", {
          description: "Rename an item",
          input: s.object({ name: s.string().optional() }),
          params: { itemId: "input" },
          body: {
            nameChanged: (input, call) => {
              expectTypeOf(input).toEqualTypeOf<{ name?: string | undefined }>();
              expectTypeOf(call).toEqualTypeOf<McpCallContext>();
              return input.name !== undefined ? "true" : undefined;
            },
          },
        }),
        // A required field the model never sees: a constant, or an async function.
        create_item: this.fromApiRoute("POST", "/items", {
          description: "Create an item",
          input: s.object({ name: s.string() }),
          files: { image: "input" },
          body: { source: "mcp" },
        }),
        create_item_async: this.fromApiRoute("POST", "/items", {
          description: "Create an item",
          input: s.object({ name: s.string() }),
          files: { image: "input" },
          body: {
            source: async (_input, { caller }) => (caller.kind === "remote" ? "mcp" : "web"),
          },
        }),
        // Every required field filled: `input` may be left out.
        search_all: this.fromApiRoute("GET", "/items/search", {
          description: "List items",
          body: { q: "", limit: 10 },
        }),
        search_items: this.fromApiRoute("GET", "/items/search", {
          description: "Search items",
          input: s.object({ q: s.string() }),
          body: { limit: () => 10 },
        }),
      };
    }
    // The filled fields are not in the tool's input.
    expectTypeOf(new Mcp().routes.update_item).toEqualTypeOf<
      McpRouteDeclaration<
        "PUT",
        "/items/:itemId",
        { name?: string | undefined; itemId: string },
        { ok: boolean },
        readonly []
      >
    >();
    expectTypeOf(new Mcp().routes.create_item).toEqualTypeOf<
      McpRouteDeclaration<
        "POST",
        "/items",
        { name: string; image: string },
        { id: number },
        readonly []
      >
    >();
    expectTypeOf(new Mcp().routes.search_all).toEqualTypeOf<
      McpRouteDeclaration<"GET", "/items/search", {}, { id: number }[], readonly []>
    >();
  });

  test("each field is checked against the route's body", () => {
    class Mcp extends McpRouter<Routes> {
      routes = {
        unknownField: this.fromApiRoute("PUT", "/items/:itemId", {
          description: "x",
          input: s.object({ name: s.string() }),
          params: { itemId: "input" },
          body: {
            // @ts-expect-error `renamed` is a field the route would never read
            renamed: () => "true",
          },
        }),
        wrongType: this.fromApiRoute("PUT", "/items/:itemId", {
          description: "x",
          params: { itemId: "input" },
          body: {
            // @ts-expect-error `nameChanged` is a string
            nameChanged: () => true,
          },
        }),
        wrongConstant: this.fromApiRoute("POST", "/items", {
          description: "x",
          input: s.object({ name: s.string() }),
          files: { image: "input" },
          body: {
            // @ts-expect-error `source` is "mcp" | "web"
            source: "agent",
          },
        }),
        aFile: this.fromApiRoute("POST", "/items", {
          description: "x",
          input: s.object({ name: s.string() }),
          files: { image: "input" },
          body: {
            source: "mcp",
            // @ts-expect-error a file field is set through files, not body
            image: new File([], "x"),
          },
        }),
      };
    }
  });

  test("input is checked against what body leaves to the model", () => {
    class Mcp extends McpRouter<Routes> {
      routes = {
        missing: this.fromApiRoute("POST", "/items", {
          description: "x",
          // @ts-expect-error `source` is required and nothing fills it
          input: s.object({ name: s.string() }),
          files: { image: "input" },
        }),
        both: this.fromApiRoute("POST", "/items", {
          description: "x",
          // @ts-expect-error `source` is filled by body, so the model may not send it too
          input: s.object({ name: s.string(), source: s.enum(["mcp", "web"]) }),
          files: { image: "input" },
          body: { source: "mcp" },
        }),
        // @ts-expect-error `name` is required and neither input nor body fills it
        noInput: this.fromApiRoute("POST", "/items", {
          description: "x",
          files: { image: "input" },
          body: { source: "mcp" },
        }),
      };
    }
  });
});
