import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { customRequestParser } from "./customRequestParser";

/**
 * The request-param rewrite only touches params typed with a request class
 * (#1445). It used to rewrite the first param of every public controller
 * method, so `lookup(owner: OwnerKey)` with `type OwnerKey = …` became
 * `lookup(owner = new OwnerKey())`, its import a value import, and the module
 * failed to load with "Export named 'OwnerKey' not found".
 *
 * The files live on disk so the transform can follow imports the way it does
 * in an app.
 */

let root: string;

function write(path: string, source: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
}

async function transform(path: string, source: string) {
  write(path, source);
  return customRequestParser(source, { path: join(root, path) });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "gemi-request-parser-"));
  write(
    "app/helpers/owner.ts",
    `export type OwnerKey = { storeId: string } | { customStoreId: number };
export interface OwnerShape { storeId: string }
export enum OwnerKind { Store, CustomStore }
export class Money { constructor(public cents = 0) {} }
`,
  );
  write(
    "app/http/requests/CreateOrderRequest.ts",
    `import { HttpRequest } from "gemi/http";
export class CreateOrderRequest extends HttpRequest<{ sku: string }> {}
`,
  );
  // A subclass of a subclass, re-exported through a barrel.
  write(
    "app/http/requests/UpdateOrderRequest.ts",
    `import { CreateOrderRequest } from "./CreateOrderRequest";
export default class UpdateOrderRequest extends CreateOrderRequest {}
`,
  );
  write(
    "app/http/requests/index.ts",
    `export { default as UpdateOrderRequest } from "./UpdateOrderRequest";
export * from "./CreateOrderRequest";
`,
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const controller = (imports: string, methods: string) => `
import { Controller, HttpRequest } from "gemi/http";
${imports}
export class ExampleController extends Controller {
${methods}
}
`;

describe("customRequestParser: params that are not requests stay as they are", () => {
  test("a type alias, imported type-only (#1445)", async () => {
    const out = await transform(
      "app/http/controllers/A.ts",
      controller(
        `import { type OwnerKey } from "../../helpers/owner";`,
        `  async show(req: HttpRequest) { return this.lookup({ storeId: "s1" }, "o1"); }
  async lookup(owner: OwnerKey, orderId: string) { return { owner, orderId }; }`,
      ),
    );
    expect(out).toContain("lookup(owner: OwnerKey, orderId: string)");
    expect(out).not.toContain("new OwnerKey()");
    expect(out).toContain(`import { type OwnerKey } from "../../helpers/owner";`);
    // The real request param in the same file is still rewritten.
    expect(out).toContain("show(req = new HttpRequest())");
  });

  test("a type alias imported with `import type`", async () => {
    const out = await transform(
      "app/http/controllers/B.ts",
      controller(
        `import type { OwnerKey } from "../../helpers/owner";`,
        `  async lookup(owner: OwnerKey) { return owner; }`,
      ),
    );
    expect(out).toContain("lookup(owner: OwnerKey)");
    expect(out).toContain(`import type { OwnerKey } from "../../helpers/owner";`);
  });

  test("a type alias imported as a plain value import", async () => {
    const out = await transform(
      "app/http/controllers/C.ts",
      controller(
        `import { OwnerKey } from "../../helpers/owner";`,
        `  async lookup(owner: OwnerKey) { return owner; }`,
      ),
    );
    expect(out).toContain("lookup(owner: OwnerKey)");
  });

  test("an interface, imported or declared in the file", async () => {
    const out = await transform(
      "app/http/controllers/D.ts",
      controller(
        `import { type OwnerShape } from "../../helpers/owner";
interface LocalShape { id: string }`,
        `  async a(owner: OwnerShape) { return owner; }
  async b(shape: LocalShape) { return shape; }`,
      ),
    );
    expect(out).toContain("a(owner: OwnerShape)");
    expect(out).toContain("b(shape: LocalShape)");
    expect(out).toContain(`import { type OwnerShape }`);
  });

  test("a type alias declared in the file", async () => {
    const out = await transform(
      "app/http/controllers/E.ts",
      controller(
        `type Key = { id: string };`,
        `  async lookup(key: Key) { return key; }`,
      ),
    );
    expect(out).toContain("lookup(key: Key)");
  });

  test("an enum, and a class that doesn't extend HttpRequest", async () => {
    const out = await transform(
      "app/http/controllers/F.ts",
      controller(
        `import { OwnerKind, Money } from "../../helpers/owner";
class Local {}`,
        `  async kind(kind: OwnerKind) { return kind; }
  async price(money: Money) { return money; }
  async local(value: Local) { return value; }`,
      ),
    );
    expect(out).toContain("kind(kind: OwnerKind)");
    expect(out).toContain("price(money: Money)");
    expect(out).toContain("local(value: Local)");
  });

  test("primitives, unions and arrays", async () => {
    const out = await transform(
      "app/http/controllers/G.ts",
      controller(
        "",
        `  async a(id: string) { return id; }
  async b(n: number, flag: boolean) { return n; }
  async c(v: string | number) { return v; }
  async d(ids: string[]) { return ids; }`,
      ),
    );
    expect(out).toContain("a(id: string)");
    expect(out).toContain("b(n: number, flag: boolean)");
    expect(out).toContain("c(v: string | number)");
    expect(out).toContain("d(ids: string[])");
    expect(out).not.toContain("new ");
  });

  test("a route callback whose param is a type alias", async () => {
    const out = await transform(
      "app/http/routes/api.ts",
      `import { ApiRouter } from "gemi/http";
import type { OwnerKey } from "../../helpers/owner";
export default class Api extends ApiRouter {
  routes = {
    "/a": this.get(async (owner: OwnerKey) => owner),
  };
}
`,
    );
    expect(out).toContain("async (owner: OwnerKey) => owner");
    expect(out).toContain(`import type { OwnerKey }`);
  });
});

describe("customRequestParser: request params are still rewritten", () => {
  test("HttpRequest from gemi/http, also imported type-only", async () => {
    const out = await transform(
      "app/http/controllers/H.ts",
      `import { Controller } from "gemi/http";
import type { HttpRequest } from "gemi/http";
export class H extends Controller {
  async index(req: HttpRequest<{}, { id: string }>) { return req.params; }
}
`,
    );
    expect(out).toContain("index(req = new HttpRequest())");
    expect(out).toContain(`import { HttpRequest } from "gemi/http";`);
  });

  test("a subclass declared in the file", async () => {
    const out = await transform(
      "app/http/controllers/I.ts",
      controller(
        `class RenameRequest extends HttpRequest<{ title: string }> {}
class StrictRename extends RenameRequest {}`,
        `  async rename(req: RenameRequest) { return req; }
  async strict(req: StrictRename) { return req; }`,
      ),
    );
    expect(out).toContain("rename(req = new RenameRequest())");
    expect(out).toContain("strict(req = new StrictRename())");
  });

  test("an imported subclass, type-only import promoted to a value import", async () => {
    const out = await transform(
      "app/http/controllers/J.ts",
      controller(
        `import type { CreateOrderRequest } from "../requests/CreateOrderRequest";
import { type OwnerKey } from "../../helpers/owner";`,
        `  async store(req: CreateOrderRequest) { return req; }
  async lookup(owner: OwnerKey) { return owner; }`,
      ),
    );
    expect(out).toContain("store(req = new CreateOrderRequest())");
    expect(out).toContain(
      `import { CreateOrderRequest } from "../requests/CreateOrderRequest";`,
    );
    expect(out).toContain("lookup(owner: OwnerKey)");
    expect(out).toContain(`import { type OwnerKey }`);
  });

  test("a subclass of a subclass, through a barrel and a default export", async () => {
    const out = await transform(
      "app/http/controllers/K.ts",
      controller(
        `import { UpdateOrderRequest, CreateOrderRequest } from "../requests";`,
        `  async update(req: UpdateOrderRequest) { return req; }
  async create(req: CreateOrderRequest) { return req; }`,
      ),
    );
    expect(out).toContain("update(req = new UpdateOrderRequest())");
    expect(out).toContain("create(req = new CreateOrderRequest())");
  });

  test("an imported subclass in a route callback", async () => {
    const out = await transform(
      "app/http/routes/orders.ts",
      `import { ApiRouter } from "gemi/http";
import { type CreateOrderRequest } from "../requests/CreateOrderRequest";
export default class Orders extends ApiRouter {
  routes = {
    "/orders": this.post(async (req: CreateOrderRequest) => req.input()),
  };
}
`,
    );
    expect(out).toContain("async (req = new CreateOrderRequest()) => req.input()");
    expect(out).toContain(`import { CreateOrderRequest }`);
  });

  test("a name neither declared nor imported is rewritten, as before", async () => {
    const out = await transform(
      "app/http/controllers/M.ts",
      controller("", `  async show(req: GlobalRequest) { return req; }`),
    );
    expect(out).toContain("show(req = new GlobalRequest())");
  });

  test("an import it can't resolve is rewritten, as before", async () => {
    const out = await transform(
      "app/http/controllers/L.ts",
      controller(
        `import { SomeRequest } from "@/does/not/exist";`,
        `  async show(req: SomeRequest) { return req; }`,
      ),
    );
    expect(out).toContain("show(req = new SomeRequest())");
  });
});

describe("gemiPlugin", () => {
  // The symptom from #1445, end to end: Bun loads a controller through the
  // plugin. The fixture's `describeOwner(owner: OwnerKey)` used to come out as
  // `owner = new OwnerKey()` with a value import, and the load failed with
  // "Export named 'OwnerKey' not found".
  test("loads a controller with a type-alias param", () => {
    const script = join(root, "load-controller.ts");
    const plugin = join(__dirname, "plugin.ts");
    const fixture = join(
      __dirname,
      "../vitest/__fixtures__/app/http/controllers/PostController.ts",
    );
    writeFileSync(
      script,
      `import { plugin } from "bun";
import { gemiPlugin } from ${JSON.stringify(plugin)};
plugin(gemiPlugin());
const { PostController } = await import(${JSON.stringify(fixture)});
console.log(String(PostController.prototype.rename).split("\\n")[0]);
`,
    );
    const result = Bun.spawnSync([process.execPath, script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString()).toContain("rename(req = new RenameRequest");
  });
});
