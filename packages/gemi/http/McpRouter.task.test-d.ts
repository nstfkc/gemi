import { describe, expectTypeOf, test } from "vitest";

import { s } from "../ai/Schema";
import { ApiRouter, type CreateRPC } from "./ApiRouter";
import type { HttpRequest } from "./HttpRequest";
import { McpRouter } from "./McpRouter";

class Api extends ApiRouter {
  routes = {
    "/videos": this.post(async (_: HttpRequest<{ prompt: string }, {}>) => ({ id: "job", done: false })),
  };
}

describe("task on a route tool (#1533)", () => {
  test("start reads the route's answer, and completed carries the tool's", () => {
    class Mcp extends McpRouter<CreateRPC<Api>> {
      routes = {
        projected: this.fromApiRoute("POST", "/videos", {
          description: "x",
          input: s.object({ prompt: s.string() }),
          result: ({ id }) => ({ video: id }),
          task: {
            start: (job) => {
              expectTypeOf(job).toEqualTypeOf<{ id: string; done: boolean }>();
              return job.done ? null : { taskId: job.id };
            },
            get: async (id) => ({ status: "completed", result: { video: id } }),
          },
        }),
        plain: this.fromApiRoute("POST", "/videos", {
          description: "x",
          input: s.object({ prompt: s.string() }),
          task: {
            start: ({ id }) => ({ taskId: id }),
            // @ts-expect-error the tool answers { id, done }
            get: async (id) => ({ status: "completed", result: { video: id } }),
          },
        }),
      };
    }
    expectTypeOf<Mcp>().toExtend<McpRouter<any>>();
  });
});
