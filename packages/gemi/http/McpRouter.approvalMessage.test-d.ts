/**
 * `approvalMessage` (#1509) is typed by the tool's input: what the model sends
 * a route tool, or a native tool's own input. It does not change what is
 * inferred from `input`.
 */
import { describe, expectTypeOf, test } from "vitest";
import { AgentTool } from "../ai/Agent";
import { s } from "../ai/Schema";
import { ApiRouter, type CreateRPC } from "./ApiRouter";
import { HttpRequest } from "./HttpRequest";
import type { McpCallContext, McpClientInfo } from "../services/mcp/McpRegistry";
import { McpRouteDeclaration, McpRouter } from "./McpRouter";

class Api extends ApiRouter {
  routes = {
    "/videos/:folderId": this.post(async (_: HttpRequest<{ seconds: number; model: string }, {}>) => ({
      id: "v1",
    })),
  };
}

const sketch = AgentTool.create({
  name: "sketch",
  description: "Draw",
  inputSchema: s.object({ subject: s.string() }),
  requiresApproval: true,
  async execute() {
    return "ok";
  },
});

describe("approvalMessage", () => {
  test("a route tool's is handed the model's input and the call", () => {
    class Mcp extends McpRouter<CreateRPC<Api>> {
      routes = {
        make_video: this.fromApiRoute("POST", "/videos/:folderId", {
          description: "Makes a video",
          input: s.object({ seconds: s.number(), model: s.string() }),
          params: { folderId: "input" },
          requiresApproval: true,
          approvalMessage: (input, call) => {
            expectTypeOf(input).toEqualTypeOf<{ seconds: number; model: string; folderId: string }>();
            expectTypeOf(call).toEqualTypeOf<McpCallContext>();
            return `This makes a ${input.seconds} second video.`;
          },
        }),
        sketch: this.fromTool(sketch, {
          approvalMessage: async (input) => {
            expectTypeOf(input).toEqualTypeOf<{ subject: string }>();
            return `Draw ${input.subject}?`;
          },
        }),
      };
    }
    expectTypeOf(new Mcp().routes.make_video).toEqualTypeOf<
      McpRouteDeclaration<
        "POST",
        "/videos/:folderId",
        { seconds: number; model: string; folderId: string },
        { id: string },
        readonly []
      >
    >();
  });

  test("an approvalUnavailable function is typed by the input, and its answer is checked (#1526)", () => {
    class Mcp extends McpRouter<CreateRPC<Api>> {
      routes = {
        make_video: this.fromApiRoute("POST", "/videos/:folderId", {
          description: "Makes a video",
          input: s.object({ seconds: s.number(), model: s.string() }),
          params: { folderId: "input" },
          requiresApproval: true,
          approvalUnavailable: (input, call) => {
            expectTypeOf(input).toEqualTypeOf<{ seconds: number; model: string; folderId: string }>();
            expectTypeOf(call.client).toEqualTypeOf<McpClientInfo | undefined>();
            return call.client ? { result: { status: "confirm" }, _meta: { card: 1 } } : "run";
          },
        }),
        sketch: this.fromTool(sketch, {
          approvalUnavailable: async (input) => {
            expectTypeOf(input).toEqualTypeOf<{ subject: string }>();
            return { result: input.subject };
          },
        }),
        bad: this.fromTool(sketch, {
          // @ts-expect-error "refuse" is not an answer: throw an McpToolError
          approvalUnavailable: () => "refuse",
        }),
      };
    }
    expectTypeOf(new Mcp().routes.make_video).toEqualTypeOf<
      McpRouteDeclaration<
        "POST",
        "/videos/:folderId",
        { seconds: number; model: string; folderId: string },
        { id: string },
        readonly []
      >
    >();
  });

  test("may answer a state beside the question, read as unknown (#1542)", () => {
    class Mcp extends McpRouter<CreateRPC<Api>> {
      routes = {
        make_video: this.fromApiRoute("POST", "/videos/:folderId", {
          description: "Makes a video",
          input: s.object({ seconds: s.number() }),
          params: { folderId: "input" },
          body: {
            model: (_, call) => {
              expectTypeOf(call.approvalState).toEqualTypeOf<unknown>();
              return String(call.approvalState);
            },
          },
          requiresApproval: true,
          approvalMessage: async ({ seconds }) => ({ message: `${seconds} seconds?`, state: { model: "a" } }),
        }),
        sketch: this.fromTool(sketch, {
          // @ts-expect-error a state needs a question
          approvalMessage: () => ({ state: 1 }),
        }),
      };
    }
    void Mcp;
  });

  test("answers a string", () => {
    class Mcp extends McpRouter<CreateRPC<Api>> {
      routes = {
        make_video: this.fromApiRoute("POST", "/videos/:folderId", {
          description: "Makes a video",
          input: s.object({ seconds: s.number(), model: s.string() }),
          params: { folderId: "input" },
          requiresApproval: true,
          // @ts-expect-error a number is not a question
          approvalMessage: () => 40,
        }),
      };
    }
    void Mcp;
  });
});
