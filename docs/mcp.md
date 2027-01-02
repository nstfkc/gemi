# MCP Server

An `McpRouter` exposes API routes as [Model Context Protocol](https://modelcontextprotocol.io) tools, beside [native tools](#native-tools) the app registers itself. Each route tool is a route: a call is dispatched through the route's own middleware as the calling user, so a tool can never do what that user could not do with a direct request. The router's design (addressing, params, files, results) is in the [McpRouter RFC](https://github.com/nstfkc/gemi/blob/main/packages/gemi/rfc/mcp-router.md).

The same tools serve two kinds of caller:

- **Local**: the app's own agents, through the `AgentTool` projection. Nothing to configure beyond the router.
- **Remote**: an external MCP client (Claude.ai and Claude Desktop connectors, Claude Code, the MCP Inspector, the TypeScript SDK) over Streamable HTTP. It is off by default; this page is mostly about turning it on safely.

```ts
// app/http/McpRouter.ts
import { McpRouter } from "gemi/http";

export class AppMcpRouter extends McpRouter<RPC> {
  scopes = {
    "site:read": { description: "Read your site", tags: ["read"] },
    "site:write": { description: "Edit your site", tags: ["write"] },
  };

  routes = {
    "list-pages": this.fromApiRoute("GET", "/pages", { description: "List the site's pages", tags: ["read"] }),
    "delete-page": this.fromApiRoute("DELETE", "/pages/:id", {
      description: "Delete a page",
      params: { id: "input" },
      requiresApproval: true,
      tags: ["write"],
    }),
  };
}
```

## Tool metadata

`fromApiRoute`'s meta takes a `title` for a client to show and `annotations` that override the hints derived from the verb (GET is read-only, DELETE destructive, PUT idempotent), hint by hint:

```ts
"cancel-order": this.fromApiRoute("POST", "/orders/:id/cancel", {
  description: "Cancel an order",
  title: "Cancel order",
  params: { id: "input" },
  annotations: { destructiveHint: true, idempotentHint: true },
}),
```

Hints are advice to the client, never a defence: authorization is the route's middleware.

### A tool's `_meta`

`_meta` is listed as written in the tool's remote `tools/list` entry, as an [`McpEndpoint` tool's](#resources-and-an-mcp-apps-ui) is. Some clients read tool-level `_meta` keys to decide how to call a tool. ChatGPT's Apps SDK, for one, reads `openai/fileParams` to know that an argument is a file the user attached, and then sends it as a file reference instead of asking the model to write base64 or a URL:

```ts
upload_image: this.fromApiRoute("POST", "/media/:orgId/upload", {
  description: "Stores an image so a later tool can use it.",
  params: { orgId: bindOrg },
  files: { image: "input" },
  _meta: { "openai/fileParams": ["image"] },
}),
```

- `fromApiRoute`, `fromApiRouteFor` (shared, or per audience, where an audience's `_meta` replaces the shared one as a whole) and `fromTool` all take it.
- It must be an object; anything else fails the boot. The descriptor keeps a frozen copy (`descriptor._meta`).
- A tool without `_meta` is listed exactly as before.
- It is advice to the client, like `annotations`: it changes no authorization, scope or validation, and an agent in this server (`toAgentTools`) never sees it.
- `openai/fileParams` is the one key gemi also reads: see [Files from ChatGPT](#files-from-chatgpt).
- gemi writes no `_meta` key of its own into a route or native tool's entry today. If a later version does, what you declare wins, key by key.

### Behind a feature flag

`feature` offers a tool only while an [`app/features`](./feature-flags.md) flag is on for the request:

```ts
read_domain: this.fromApiRoute("GET", "/sites/:siteId/domain", {
  description: "The site's custom domain",
  feature: "custom-domains",
  params: { siteId: bindSite },
}),
```

- **Remote callers:** while it is off, `tools/list` leaves the tool out and `tools/call` answers `Unknown tool: read_domain`, the same answer as for a tool the caller's scopes do not reach. It is evaluated per request as the credential's user, so a feature's `when` can target users.
- **Local agents:** `toAgentTools` builds an agent's tools once, so a gated tool stays in the agent's list. A call to it while the feature is off is refused before the route runs, with an error the model reads: `There is no tool named "read_domain".`
- `await registry.available(caller, filter?)` is `list()` narrowed by features. `list()` and `descriptors()` do not apply them, and each descriptor's `feature` names its key.
- **`server.version` does not change** when a feature flips. Tools behind a `when` differ per user, so a version derived from what one caller sees would give two callers of the same server different versions. Clients get the change from `tools/list`, which modern clients cache privately for 60 seconds. If you derive `version` from your tool names, hash every declared tool (`registry.descriptors()`), not just the ones a caller sees.

### Body fields the server fills

Some routes take fields the model should never be asked for. An edit form sends a hidden marker such as `nameChanged: "true"` beside `name`, so the handler knows which fields the user touched, and a route may want a constant such as `source: "mcp"`. If a field like that is in `input`, the model has to fill it. A model that forgets it gets a success answer while nothing was written.

`body` fills those fields on the server, before the route runs. Each entry is a fixed value, or a function of the model's parsed `input` and the call:

```ts
update_item: this.fromApiRoute("PUT", "/items/:itemId", {
  description: "Rename an item",
  input: s.object({ name: s.string().optional() }),
  params: { itemId: "input" },
  body: {
    nameChanged: (input) => (input.name !== undefined ? "true" : undefined),
    source: "mcp",
  },
}),
```

- **The model never sees them.** A field in `body` is not in the tool's input schema. If the model sends a field with that name anyway, it is dropped.
- **Checked like `input`.** Each field must exist in the route's body and have its type, and `input` is checked against the rest of the body: a required field that `body` fills is not required in `input`, and a field in both is a compile error (and a boot error for a router written in JavaScript).
- **A function** gets the model's input fields (not path params or files) and, as its second argument, the whole call, the same one a `params` binder gets: `caller`, `tool`, `input` and the run's `ctx`. It may be async. If it returns `undefined`, the field is left out.
- **Errors:** a function refuses the call the same way a `params` binder does ([A param binder that refuses the call](#a-param-binder-that-refuses-the-call)). If it throws an `McpToolError` or a `ToolRefusal`, the model reads the message and `onCall` reports the call as `denied` for `refused`. Any other throw, including a bare `ToolError`, is a server failure: logged, and the model is told only that the tool failed. Either way the route does not run.
- **Where the fields go:** into the JSON or multipart body, or into the query string of a GET, next to the model's fields. Files are still set through `files`, and path params through `params`.

`body` is for `fromApiRoute`. `fromApiRouteFor` does not take it yet.

### Fields only the tool reads

Some fields belong to the tool, not the route: a record's `name` that a delete tool takes beside its id, so a host's approval window shows more than an id, and that a binder compares with the stored one; or a status tool's `waitSeconds`, which `result` acts on while the route answers at once. `input` must be a subset of the route's body, so such a field has no place there without widening the route's request type for every caller.

`toolInput` declares them:

```ts
delete_item: this.fromApiRoute("DELETE", "/items/:itemId", {
  description: "Delete an item",
  params: {
    itemId: async (req, call) => {
      const item = await Item.find(call.input.itemRef as string);
      if (item.name !== call.input.name) throw new McpToolError("That is not this item's name.");
      return item.id;
    },
  },
  toolInput: s.object({
    itemRef: s.string().describe("The item's id, as list_items gives it"),
    name: s.string().describe("The item's name, as list_items shows it"),
  }),
}),
```

- **Listed with the rest.** The tool's input schema is `input`'s fields, `toolInput`'s and the params' and files' together, for a local agent and a remote client alike. `McpToolInput` types them.
- **Never sent to the route.** They reach `call.input`, so param and file binders, `body` functions (through the call), `result` and `onCall` read them, and they are left out of the body or the query of a GET.
- **One owner per key.** A `toolInput` key the route's body has, or `input` has, is a compile error. One that a param's `as`, an `"input"` param, a file or `body` uses is refused at boot.
- **Must be an `s.object(...)`**, as `input` must.

`toolInput` is for `fromApiRoute`. `fromApiRouteFor` does not take it yet.

### An open output

`output` describes the tool's answer: it is parsed with it, listed as the tool's `outputSchema`, and a remote client gets it as `structuredContent`. A plain `s.object(...)` drops every field it does not declare. A tool that forwards a route's answer and is sure of only a few of its fields declares an open object instead (#1508): the listed fields are checked, every other key is kept as the route answered it, and the schema says `additionalProperties: true`.

```ts
"read-job": this.fromApiRoute("GET", "/jobs/:id", {
  description: "Reads a media job",
  params: { id: "input" },
  output: s.object({ id: s.string(), status: s.string() }, { unknownKeys: "passthrough" }),
}),
```

The parsed type is the listed fields plus `[key: string]: unknown`. Strict structured output has no spelling for an open object, so, like `s.json()`, a schema containing one is sent with `strict: false` (`supportsStrict`); keep a model's own input and output closed. `s.fromJSONSchema` reads `additionalProperties: true` back as an open object.

## One route, several audiences

An app often offers the same route to two kinds of caller that want it said differently: the app's own agent, which works inside one chat and has its resource bound, and a connected app, which names the resource itself and is reached through scopes. `fromApiRouteFor` declares the route once and expands to one tool per audience, to spread into `routes`:

```ts
routes = {
  ...this.fromApiRouteFor("GET", "/pages/:pageId/site", {
    name: "list_pages",
    description: "Lists the site's pages.",
    result: ({ pages }) => pages.map(({ slug, name }) => ({ path: slug, name })),
    audiences: {
      agent: { casing: "camel", tags: ["pages"], params: { pageId: this.chatPage } },
      remote: {
        title: "List a site's pages",
        description: (shared) => `${shared} Name the site by the id list_sites gives.`,
        tags: ["read"],
        params: { pageId: this.remoteSite },
      },
    },
  }),
};
// => listPages (the agent's) and list_pages (the connected app's)
```

- **Shared parts:** everything `fromApiRoute` takes (`description`, `input`, `params`, `files`, `result`, `output`, `tags`, `title`, `annotations`, `_meta`, `requiresApproval`, `feature`) may be written once beside `audiences`.
- **Each audience** may say any of it differently. Its keys replace the shared ones, except `params` and `files`, which are merged field by field (the audience's win), so a shared `"input"` param can stay while an audience binds another. `description` may be a function of the shared one, for an audience that adds a sentence. Without a shared `description`, every audience needs its own.
- **Names:** `name` is the base name. An audience takes it as written, re-cases it with `casing: "camel" | "snake" | "kebab"` (words split at `_`, `-` and before each capital, so write the base in snake_case or camelCase), or gives its own `name`. Two audiences that end up with the same name fail at declaration.
- **Checks:** each audience is checked as the `fromApiRoute` call it stands for, with the shared parts merged in: every path param declared, `input` against the body (and required when the body needs it), file fields declared, and `result`/`output` against the route's answer. The tool names are literals, so a typed `toAgentTools` keeps every tool's input and output type.
- **Nothing else changes:** the audience labels (`agent`, `remote`) mean nothing to gemi. Who sees a tool is still its tags, the router's [scopes](#scopes-which-tools-a-caller-sees) and `toAgentTools`' filters, and the registry sees exactly the tools you would have written out by hand.

## Native tools

Some operations are not one route: a tool that composes several routes, runs a model itself, or reports progress while it works. Register the `AgentTool` you already have with `fromTool`, and it is listed, filtered, scoped and projected beside the routes:

```ts
import { AgentTool, s } from "gemi/ai";
import { McpRouter } from "gemi/http";
import { McpRegistry, mcpCallOf } from "gemi/services";
import { app } from "gemi/foundation";

const buildPage = AgentTool.create({
  name: "buildPage",
  description: "Build a page from a prompt",
  inputSchema: s.object({ prompt: s.string() }),
  outputSchema: s.object({ path: s.string() }),
  async *execute({ prompt }, ctx) {
    yield { progress: 1, total: 2, message: "Drafting" };
    const call = mcpCallOf(ctx)!;
    // Runs the composed route as the same caller, held to its scopes when remote.
    const pages = await app(McpRegistry).execute(call.caller, "list-pages", {}, ctx);
    const draft = await ctx.generate({ provider, instructions: "...", prompt, output: pageSchema });
    // ...
    return { path: "/new" };
  },
});

export class AppMcpRouter extends McpRouter<RPC> {
  routes = {
    "list-pages": this.fromApiRoute("GET", "/pages", { description: "List the site's pages", tags: ["read"] }),
    "build-page": this.fromTool(buildPage, {
      tags: ["write"],
      title: "Build a page",
      // Without `remote`, only the app's own agents get the tool.
      remote: {
        context: ({ caller }) => ({ userId: caller.req.ctx().user.id }),
      },
    }),
  };
}
```

- The `routes` key is the tool's name. The input and output schemas, `requiresApproval`, `timeoutMs` and `async` come from the tool. The meta can set `description` (overrides the tool's), `tags`, `title`, `annotations` (no verb defaults: only what you write), `_meta` (see [A tool's `_meta`](#a-tools-_meta)) and `requiresApproval: true`. `false` on a tool that requires approval fails the boot. A tool whose `requiresApproval` is a function keeps deciding per call, for an agent in this server and for a remote client; the meta's `true` makes it ask every time instead (see [AI Tool Approvals](./ai-tool-approvals.md#through-the-mcp-registry)).
- The tool must be a server tool with a fixed `inputSchema`. A client tool, or one whose schema is resolved per run, fails the boot.
- **For the app's agents** (`toAgentTools`), the tool runs with the run's own `ToolContext`, as if the agent held it directly: its yields are `tool-progress`, `ctx.jobs` starts background jobs, and a `ToolError` reaches the model.
- **For a remote client**, the tool is listed and callable only when the meta has `remote`, and only for scopes that reach it. `requiresApproval` asks through the same elicitation as a route. The tool runs with a `ToolContext` built for the call: `context` is what `remote.context(call)` answers, `body` is `{}`, `runId` is fresh, there is no `threadId`, and `signal` aborts when the client cancels or the tool's `timeoutMs` passes. `ctx.generate` works. `ctx.attachments.put(blob, { showModel: true })` works for an image (see below). The rest of `ctx.attachments`, `generateImage`, `editImage`, `runAgent` and `jobs` throw a sentence saying a remote call has none, because there is no run, thread or attachment store behind it.
- Yields become `notifications/progress`. A yield with a numeric `progress` is sent as it is, a string as the message, and anything else as one step. `remote.progress(value, n)` maps each yield yourself (answer `undefined` to skip one).
- **A native tool is its own authorization.** A route tool goes through the route's middleware, but a native tool runs its own code, so it can do whatever that code does. Before you add `remote`, make sure the tool (or `remote.context`) checks what the caller may do. `call.caller.principal` holds the credential's user and scopes. A route the tool composes through `registry.execute(call.caller, ...)` is still dispatched through that route's middleware and held to the caller's scopes.
- A `ToolError` is an error result the model reads. A `ToolRefusal`, returned or thrown, is one too, and `onCall` reports it as `denied` for `refused` with its code as `refusalReason`. Any other throw is logged and answered "failed on the server". When the tool has an `outputSchema`, its answer is parsed with it and sent as `structuredContent`.
- **Images.** An image the tool shows the model with `ctx.attachments.put(blob, { showModel: true })` reaches a remote client as MCP image content (`{ type: "image", data, mimeType }`, base64), after the answer's text and in the order the tool put them. So one tool serves both audiences: an agent in this server sees the image through its run, a remote client sees it in the tool result. A tool that answers nothing (`undefined`) and shows images is answered with the images alone. `structuredContent` is unchanged. Remotely, the type (`mimeType`, else `blob.type`) must be `image/*`, other types throw a `ToolError`. A `put` without `showModel` still throws, and the record a remote `put` answers names no stored bytes, so `get`, `read` and `file` of its id throw. The images are only sent when the tool succeeds.

```ts
const look = AgentTool.create({
  name: "look",
  description: "Screenshots a page.",
  inputSchema: s.object({ path: s.string() }),
  async execute({ path }, ctx) {
    const png = await screenshot(path); // a Blob
    await ctx.attachments.put(png, { name: "page.png", mimeType: "image/png", showModel: true });
    return `A screenshot of ${path}.`;
  },
});
// remote call → content: [{ type: "text", text: "A screenshot of /about." }, { type: "image", data: "iVBOR…", mimeType: "image/png" }]
```
- `mcpCallOf(ctx)` answers the call (caller, request, tool, input) inside a native tool called through the registry. It answers `undefined` when the agent holds the tool directly, or when the run was not started inside a request.

## A public endpoint on every host

`route.mcp.remote` serves the app's own tools at one URL, to callers who signed in. Some protocols need the other kind: an MCP binding that anyone may call without an account, on every host of a [domain group](./domains.md) (each tenant's subdomain and custom domain), whose tools depend on the host. An `McpEndpoint` is that. It is a route, so it answers wherever its router is mounted, and the request decides everything. Both kinds can live in one app.

```ts
// app/http/mcp/ShopMcp.ts
import { s } from "gemi/ai";
import { HttpRequest, McpEndpoint, McpEndpointError } from "gemi/http";

export class ShopMcp extends McpEndpoint<Shop> {
  // Required: who may call. "anonymous" is the only value, and it has to be written down.
  caller = "anonymous" as const;
  server = { name: "shop", version: "1.0.0", instructions: "This shop's catalog and checkout." };

  // Once per request, before the body is read. null answers 404.
  context(req: HttpRequest) {
    return Shop.forHost(req.domain?.params.shop);
  }

  tools = {
    search_catalog: this.tool({
      title: "Search the catalog",
      description: "Searches this shop's catalog.",
      inputSchema: s.object({ query: s.string() }),
      annotations: { readOnlyHint: true },
      offered: (shop) => shop.hasCatalog,
      rateLimit: "POST /catalog/search",
      run: ({ query }, { context }) => context.search(query),
    }),
    cancel_checkout: this.tool({
      description: "Cancels a checkout.",
      // A JSON Schema is listed as written and not checked: `run` checks the arguments.
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      offered: (shop) => shop.hasCheckout,
      rateLimit: "POST /checkout/:id/cancel",
      run: async (args, { context }) => {
        const reply = await context.cancelCheckout(args.id);
        if (reply.status === 409) throw new McpEndpointError(-32000, "Conflict", { status: 409, data: reply.body });
        return reply.status < 400 ? reply.body : McpEndpoint.result(reply.body, { isError: true });
      },
    }),
  };
}

// app/http/routes/shop/api.ts, the api router of the ":shop" group
"/mcp": this.mcp(ShopMcp).middleware(["rate-limit:120"]),
```

- **Caller.** `caller = "anonymous"` is required, and mounting a class without it fails the boot, so an endpoint open to everyone is always a decision someone wrote. No user is resolved for a call and no credential is read. `route.mcp.remote` still refuses to boot without a resolver.
- **Hosts.** The endpoint answers on every host its router serves, custom domains included, and `call.req.domain.params` is the host's. It has no OAuth metadata, registration or consent paths. GET and DELETE answer 405.
- **Describing the server.** `server` is what `initialize` and `server/discover` say: `name` and `version` (default `"gemi"` and `"1.0.0"`), and, only when set, `title` (what clients show in their connector lists), `description`, `websiteUrl` and `icons` (`[{ src, mimeType?, sizes?, theme? }]`, MCP 2025-11-25's `serverInfo`), plus `instructions` for the model. It can be a function of the request's context instead, resolved per request with the same context the tools get, so each tenant names itself, shows its own logo and tells the model whose catalog it is (`McpServerInfo` is the type):

  ```ts
  server = (shop: Shop): McpServerInfo => ({
    name: "shop",
    version: "1.0.0",
    title: shop.name,
    websiteUrl: shop.url,
    icons: [{ src: shop.logoUrl, mimeType: "image/png", sizes: ["128x128"] }],
    instructions: `The catalog and checkout of ${shop.name}.`,
  });
  ```

  It runs for `initialize`, `server/discover` and every 2026-07-28 result (whose `_meta` carries the `serverInfo`), at most once a request. One that throws fails the request like any other unexpected error (reported, a 500 `Internal error.`): there is no fallback identity.
- **Context and tools per request.** `context(req)` runs once per POST. It answers what the tools work on, `null` for a 404 or a `Response` to answer as it is. Each tool's `offered(context, req)` decides `tools/list` and `tools/call` alike. A call to a tool the host does not offer answers `-32602 Unknown tool`, the same as one that does not exist.
- **Arguments.** An `s` schema is listed as JSON Schema and parses the arguments, and a failure is an error result the model can act on. A JSON Schema object is listed exactly as written and not checked, for a protocol that fixes its schemas in its own document. Either way the arguments must be an object.
- **Results.** An object is `structuredContent`, with the same JSON as text. A string is text. `McpEndpoint.result(body, { isError: true })` is a business outcome (not found, invalid) as an error result, `structuredContent` included. Throw `McpEndpointError(code, message, { status, data, headers })` to answer a JSON-RPC error with that HTTP status instead. Anything else thrown is logged, and the client is only told that the tool failed.
- **Errors and `onRequestFail`.** An unexpected error is handed to the api router's `onRequestFail` (the host group's own when it sets one) with the request, as a controller's throw is, before it is answered: a tool's `run` that throws something other than `McpEndpointError`, and anything else thrown while the message is dispatched (a tool's `offered`, a twin that is not a route), which answers a 500 `Internal error.`. The client's answer is unchanged, and a hook that throws is logged without changing it. An `McpEndpointError`, an unknown tool or method and a malformed request are answers, not failures, and are not reported. A throw in `context(req)` leaves the route like a controller's throw.
- **Transport.** Streamable HTTP, stateless: one JSON response per POST. No session id is issued, no SSE stream is opened and a progress token is ignored. It speaks `initialize`, `ping`, `tools/list` and `tools/call`, `resources/list`, `resources/read` and `resources/templates/list` when it has [resources](#resources-and-an-mcp-apps-ui), plus the 2026-07-28 stateless requests (`server/discover`, `_meta`, the `Mcp-Method` and `Mcp-Name` headers checked against the body). Notifications answer 202, batches 400, a body that is not `application/json` 415, an unknown `MCP-Protocol-Version` 400. `maxBodyBytes` defaults to 1 MiB.

### Resources and an MCP Apps UI

An `McpEndpoint` can serve static resources beside its tools: `resources` maps a URI to `{ name, title?, description?, mimeType, _meta?, offered?, ttlMs?, cacheScope?, read(context, req) }`, where `read` answers the text. A tool's `_meta` is listed in `tools/list` exactly as written. Together they serve an [MCP Apps](https://modelcontextprotocol.io/extensions/apps) UI (`io.modelcontextprotocol/ui`): the tool's `_meta.ui.resourceUri` names a `ui://` resource, the host reads its HTML with `resources/read`, renders it in a sandboxed iframe and hands it the tool's result.

```ts
export class ShopMcp extends McpEndpoint<Shop> {
  caller = "anonymous" as const;

  tools = {
    search_catalog: this.tool({
      description: "Searches the catalog.",
      inputSchema: s.object({ query: s.string() }),
      _meta: { ui: { resourceUri: "ui://shop/product-card.html" } },
      run: ({ query }, { context }) => context.search(query),
    }),
  };

  resources = {
    "ui://shop/product-card.html": {
      name: "product-card",
      mimeType: "text/html;profile=mcp-app",
      _meta: { ui: { csp: { resourceDomains: ["https://cdn.example.com"] } } },
      offered: (shop: Shop) => shop.hasCatalog,
      read: (shop: Shop) => renderProductCard(shop),
    },
  };
}
```

- **Capability.** `initialize` (and `server/discover`) declares `resources` only when the map is not empty. Without resources, `resources/list`, `resources/read` and `resources/templates/list` answer `-32601 Method not found`, as before.
- **`resources/list`** lists the resources this host is offered, each with its `_meta`. `read` does not run for it.
- **`resources/templates/list`** answers `{ resourceTemplates: [] }`: a server that declares `resources` answers it, and only static resources are served.
- **`resources/read`** answers `{ contents: [{ uri, mimeType, text, _meta? }] }`. On a 2026-07-28 request it also carries `ttlMs` and `cacheScope`, which that version requires: a resource's own `ttlMs` (milliseconds, default `60_000`) and `cacheScope` (`"public"` when the contents are the same for every caller, default `"private"`). A static MCP Apps HTML document fits `ttlMs: 3_600_000, cacheScope: "public"`; strict clients (ChatGPT's) refuse a server whose answer lacks them. `server/discover` carries `ttlMs: 60_000, cacheScope: "private"`. A URI that is not in the map, or whose `offered(context, req)` answers false, answers `-32002 Resource not found` with `data: { uri }`, and its `read` does not run.
- **Errors.** `read` (and a `_meta` function) follows a tool's path: an `McpEndpointError` is answered as the JSON-RPC error it names, and anything else thrown (or a `read` that answers no string) is handed to `onRequestFail`, logged and answered with a 500 `Internal error.`.
- **Not served:** subscriptions, `listChanged`, resource templates and prompts.

#### A `_meta` per request

One endpoint often answers on many hosts (a domain group's `:tenant` subdomains, custom domains), and some of a UI resource's `_meta` belongs to the host it was reached on: the `ui.domain` a host derives from the connector's URL, or the one origin the page loads its images from. `_meta` may be a function of the context and the request instead of an object, sync or async:

```ts
import { createHash } from "node:crypto";

resources = {
  "ui://shop/product-card.html": {
    name: "product-card",
    mimeType: "text/html;profile=mcp-app",
    _meta: (shop: Shop, req: HttpRequest) => {
      const url = new URL(req.rawRequest.url);
      const origin = `https://${url.host}`;
      return {
        ui: {
          // Derived from the URL the connector was added with; the format is
          // the host's (Claude's is `<hash>.claudemcpcontent.com`).
          domain: `${createHash("sha256").update(`${origin}${url.pathname}`).digest("hex").slice(0, 32)}.claudemcpcontent.com`,
          csp: { resourceDomains: [origin] },
        },
      };
    },
    read: (shop: Shop) => renderProductCard(shop),
  },
};
```

It runs once a request for each offered resource: for every entry `resources/list` answers, and once for `resources/read`, whose content item carries what it answered. It never runs for a resource the request is not offered. `undefined` leaves `_meta` out. A throw is handled like a throw in `read`; an answer that is not an object is a 500 `Internal error.` too. A plain object keeps working as before.

### Rate limits of a public endpoint

Every limit of a public endpoint is keyed on the client's address, since there is no credential to key it on:

- **The endpoint:** `rateLimit = { limit, window }` on the class, every POST counted once per address. The default is 600 per 60 seconds, and `false` turns it off. The route's own middleware (`rate-limit:120` above) runs too.
- **A tool's twin:** `rateLimit: "POST /catalog/search"` names the REST route the tool is another way into. A call runs the `rate-limit` middleware of that route's list (and any alias built with `RateLimitMiddleware.configure`, whatever `key` it was given), with the route's `routePath` and the caller's address, before the arguments are read. It is the same middleware with the same key, so a tool call and a direct request share one counter, in both directions. Over budget answers JSON-RPC `-32000`, HTTP 429, with `Retry-After`. The route is looked up in the api of the request's host group by its full path without `/api`. A twin that is not there fails every call of the tool with a logged error, never an unlimited run. The rest of the twin's middleware (auth, policies) does not run: the tool is its own authorization.
- **A tool's own budget:** `rateLimit: { limit, window }` on the tool, per address.

### Security notes for a public endpoint

- **A tool is its own authorization.** Nothing runs before `run` but the rate limits and `offered`. Answer only what the host offers to anyone.
- **Do not read the session.** `call.req` is the raw request, cookies included, and gemi resolves no user for it. A tool that looked one up would let a page the user visits act as them. The endpoint takes only `application/json`, so a plain cross-site form cannot post to it, and it sends no CORS headers unless the route sets `.cors()`.
- **No Origin check.** Streamable HTTP's Origin check protects credentials from DNS rebinding. This endpoint reads none, and it answers only on hosts the domain group resolved.
- **Addresses.** Every budget is keyed on `clientAddress(req)`. Behind a proxy, set it up so that is the visitor's address (`trustProxy.clientIpHeader`, [domains](./domains.md#the-clients-address)), or every visitor shares one budget.

## Remote access

Enable the endpoint in `app/config/route.ts`, with at least one caller resolver:

```ts
import { McpApiKeyResolver } from "gemi/services";

export default {
  // api, view, ...
  mcp: {
    router: AppMcpRouter,
    remote: {
      enabled: process.env.MCP_REMOTE === "1",
      url: "https://example.com/mcp",
      resolvers: [
        new McpApiKeyResolver({
          prefix: "ex_mcp_",
          verify: async (key) => {
            const row = await ApiKey.findFirst({
              where: { hash: McpApiKeyResolver.hash(key), revokedAt: null },
              include: { user: true },
            });
            return row && { user: row.user, id: row.publicId, scopes: row.scopes };
          },
        }),
      ],
    },
  },
};
```

- **`enabled`** must be `true` (a boolean) for anything to be mounted.
- **`url`** is the endpoint's canonical URL: its path is where it is served, its host is the only host it answers on, and it is the OAuth `resource` tokens are issued for. `https`, or `http` on `localhost`. No query, fragment or trailing slash, and not `/`.
- **`resolvers`** turn the request's credential into a user. The boot is refused without one, and without `SECRET` (the transport signs what it hands clients).
- **`hosts`**: other hosts (`host[:port]`) the endpoint answers on, besides `url`'s. For a proxy that rewrites `Host`, like a tunnel run as `ngrok http 5192 --host-header=localhost:5192`: set `url` to the public URL (`https://<tunnel>/mcp`), which the OAuth metadata, the `resource` and every endpoint URL advertise, and list the host the app sees (`hosts: ["localhost:5192"]`). Any other host still gets the app's own routes.
- **Behind a proxy `route.domains` trusts**, the host matched is the one that proxy forwards, as for domain routing: with [`trustProxy`](./domains.md#behind-a-proxy) set (and its secret matching, when it has one), `url`'s host and `hosts` are compared with the proxy's host header, not with the `Host` the proxy reached the app on. So the endpoint answers on its public name with no `hosts` entry, and an app serving two sites from one origin (`app.example` and `shop.example`, both forwarded as `Host: origin.internal`) answers `/mcp` and its OAuth metadata (`/.well-known/oauth-*`) only on the site `url` names. A forwarded host no trusted proxy vouches for is ignored: the request is matched by its own `Host`, as it is with no proxy configured. Without `route.domains.trustProxy`, nothing changes: the request's own `Host` is matched.
- **`allowedOrigins`**: browser origins allowed besides the endpoint's own (a web-based inspector, say). Requests with any other `Origin` get 403. Non-browser clients send none and are not affected.
- **`rateLimit`**: each credential's budget at the endpoint, default `{ limit: 600, window: 60 }` requests; `false` turns it off.
- **`server`**: what `initialize` and `server/discover` say about the server, the same `McpServerInfo` an `McpEndpoint` takes: `name` and `version` (default `"gemi"` and `"1.0.0"`), and, only when set, `title`, `description`, `websiteUrl` and `icons` (`[{ src, mimeType?, sizes?, theme? }]`), plus `instructions` for the model. Clients show the title and icon in their connector lists and approval windows, so give it the same ones as the app's `McpEndpoint`. It is one static object (the endpoint is one server per app).
- **`maxBodyBytes`**, **`nonces`**, **`approvalTimeoutMs`**, **`onCall`** (an audit hook), **`onList`** and **`answerNote`** (telling an app about outdated tool lists): see below.
- **`files`**: how remote callers send files (below).
- **`feature`**: serves the endpoint only while this [feature](./feature-flags.md) is on (below).
- **`resources`**: static resources, an MCP Apps UI for route tools (below).

The endpoint is answered ahead of routing, after the global middleware, so no route can shadow it.

### Switching it with a feature flag

`enabled` is read once at boot. To turn the endpoint on and off without a deploy, keep `enabled: true` and add `feature`:

```ts
remote: {
  enabled: true,
  feature: "mcp-remote", // defineFeature({ serverOnly: true }) in app/features
  url: "https://example.com/mcp",
  resolvers: [oauth],
},
```

While the feature is off, the endpoint and its resolvers' endpoints (the OAuth metadata, client registration, authorize, consent, token and revoke) answer as they do with `enabled: false`: the request falls through to the app's routes, usually a 404. The boot still checks `url`, `resolvers` and `SECRET`, so switching the feature on never surfaces a configuration error.

The feature is evaluated only for paths the endpoint can own: its path, paths under it, and `/.well-known/...`. Other traffic never evaluates it. With `feature` set, a custom resolver's `handle()` is also only asked about those paths. The check runs before any credential is read, so there is no user to target. Use the feature as an on/off switch, and declare it `serverOnly` so it stays out of every page's payload.

### Who the caller is

A resolver verifies the credential and answers a principal: `{ user, via, id, scopes }`. Every tool call is dispatched with that `user` on the request context, exactly as if they had signed in, and with nothing else from the client's request: no cookie, and never the bearer token. Route middleware (`auth`, policies, `rate-limit`) decides as it does for the user's own requests. `req.mcpGrant()` answers `{ via, id, scopes, clientId?, context? }` on such a request (and `null` otherwise), for a route that wants a scope check of its own.

`McpApiKeyResolver` handles keys the app issued: a user creates one in the app's settings and pastes it into a client as a bearer token. `McpApiKeyResolver.generate(prefix)` makes a key (show it once), `McpApiKeyResolver.hash(key)` is what to store and look up by. The prefix is required, so a token that is not one of your keys is never looked up, and it makes a leaked key recognisable to secret scanners. A custom resolver implements `McpCallerResolver`; it must build the principal only from a credential it verified.

### OAuth: connecting Claude and other hosted clients

Hosted clients (Claude.ai and Claude Desktop connectors, ChatGPT) connect with OAuth: the user pastes the endpoint URL, signs in to your app in their browser, agrees, and the client gets a token. `McpOAuthServer` is the authorization server for that, and the resolver for its tokens:

```ts
// app/mcp/oauth.ts
import { McpOAuthServer, PrismaMcpOAuthStore } from "gemi/services";
import { McpOAuthClient, McpOAuthCredential, McpOAuthUse } from "@/app/models";

export const mcpOAuthStore = new PrismaMcpOAuthStore({
  clients: McpOAuthClient,
  credentials: McpOAuthCredential,
  uses: McpOAuthUse,
}); // see "The store" below

export const mcpOAuth = new McpOAuthServer({
  store: mcpOAuthStore,
  findUser: (id) => User.findUnique({ where: { id: Number(id) } }),
  consentPath: "/oauth/consent", // optional: your own consent view
});

// app/config/route.ts
mcp: {
  router: AppMcpRouter,
  remote: { enabled: true, url: "https://example.com/mcp", resolvers: [mcpOAuth, apiKeys] },
},
```

What it serves, on the endpoint's host only:

| Path | What |
|---|---|
| `/.well-known/oauth-protected-resource/mcp` (and without `/mcp`) | Protected resource metadata (RFC 9728). A 401 from the endpoint points here. |
| `/.well-known/oauth-authorization-server` | Authorization server metadata (RFC 8414). The issuer is the endpoint's origin. |
| `/mcp/oauth/register` | Dynamic client registration (RFC 7591). |
| `/mcp/oauth/authorize` | Authorization code + PKCE (S256 only). |
| `/mcp/oauth/consent` | gemi's own consent page (GET), and where the decision is posted (POST). |
| `/mcp/oauth/token` | Code and refresh token exchange. |
| `/mcp/oauth/revoke` | Revocation (RFC 7009). |

The endpoints sit under the MCP endpoint's path (`<path>/oauth/...`), so they cannot collide with your routes, and are answered before routing.

- **Tokens** are opaque (`gmcp_at_…`, `gmcp_rt_…`), stored as their SHA-256, and bound to the endpoint's URL as their audience (RFC 8707): a token issued for another resource is refused. Access tokens live an hour (`accessTokenTtl`), refresh tokens 30 days (`refreshTokenTtl`) and rotate on every use. A refresh token or a code used twice revokes the whole grant, since one of the two users is a thief.
- **`findUser(id)`** loads the token's user on every request, by `String(user.id)`, so a deleted user's tokens stop working and routes see current data. Return the same shape `req.ctx().user` has.
- **Scopes** are the router's `scopes`. A client that asks for none gets all of them; scopes the server does not know (`openid`, say) are dropped; a refresh can narrow the scopes but never widen them.
- **Registration** is open, as MCP clients expect, and limited to 20 per address per hour. Redirect URIs must be `https`, or `http` on a loopback address (whose port may vary, RFC 8252). `registration.allowRedirectUri(url)` narrows them further, for example to the clients you support; `registration: false` turns registration off. Client ID metadata documents are not supported yet (`client_id_metadata_document_supported: false`); every current client falls back to registration.
- **Refused credentials** are counted per address at the endpoint: 30 a minute, then 429.

#### Consent

The user agrees on a page served by your app, while signed in to it. Without `consentPath`, gemi serves a plain page: it sends a signed-out user to `auth.signInPath` (or `signInPath`) with `?redirect=` back to the consent page, which your sign-in must follow with a full page load. It names the user, the scopes with their descriptions, and the host the user will be sent to. That host is the one verified fact about the client. Its name is whatever it registered with, and the page says so.

With `consentPath`, the browser is sent to your view (put it behind `auth`, so sign-in comes back to it) as `/oauth/consent?request=…`. Ask the server what to show:

```ts
// in the view's data (behind "auth")
const consent = await mcpOAuth.consent(req.search.get("request"), req.ctx().user);
// null: expired or not valid; show an error and no form.
// Otherwise render consent.client.name (unverified), consent.client.redirectHost,
// consent.scopes and consent.user.label, and a form:
//   <form method="POST" action={consent.form.action}>
//     <input type="hidden" name="request" value={consent.form.fields.request} />
//     <input type="hidden" name="csrf" value={consent.form.fields.csrf} />
//     <button name="decision" value="deny">Deny</button>
//     <button name="decision" value="allow">Allow</button>
//   </form>
```

Serve the page with the headers in `CONSENT_PAGE_HEADERS` (from `gemi/services`), or at least `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`. A consent page that can be framed can be clicked through an overlay.

The decision is accepted only from your own origin (`Origin`, or `Sec-Fetch-Site: same-origin`), only from the user the page was rendered for (the CSRF token is bound to them and to the request), only once, and within ten minutes. The code that comes back expires in two minutes and carries `iss` (RFC 9207).

#### An app context for the grant

A grant that should act for one part of your app, such as the tenant the user picks on the consent page, carries that choice as a `context`. Pass it to `consent` when you render the page:

```ts
const consent = await mcpOAuth.consent(req.search.get("request"), req.ctx().user, {
  context: { tenant: "t_123" },
});
```

The context is signed into the form's `csrf` field, so the form still posts only `request`, `csrf` and `decision`, and the browser cannot change it: a tampered token is refused. Each rendered form carries its own context, so two consent tabs for the same user and client each keep their own choice. When the user allows, the context is stored on the code and then on every token of the grant, refreshed tokens included. Tools see it as `principal.context`, on `call.caller.principal` for a native tool and on `req.mcpGrant()?.context` for a route tool, where it is frozen.

Check that the user may grant it with `acceptContext`:

```ts
export const mcpOAuth = new McpOAuthServer({
  // ...
  consentPath: "/oauth/consent",
  acceptContext: async (context, user, client) =>
    await Membership.exists({ userId: user.id, tenantId: (context as { tenant?: string })?.tenant }),
});
```

It is asked when `consent` renders the page (`false`: `consent` answers `null`) and again when the user allows, because they may have lost access while the page was open. If it answers `false` then, no code is issued and the client gets `access_denied`. A deny is not checked. `context` is `undefined` when the page passed none, so `acceptContext` can also require one.

`acceptContext` is only asked at the consent. It is not asked again when the client refreshes a token or calls a tool, so a grant keeps its context until its refresh family expires or is revoked, even after the user loses access to what it names (removed from the tenant, say). **Authorize `principal.context` against the user in every tool call**, as you would a tenant id from any request, and treat the context as the user's choice, not as proof they may still act there. If `acceptContext` throws at the allow, the request is not spent and the user can submit the form again.

- The context must be JSON. What `JSON.stringify` keeps is what comes back, so a `Date` comes back as a string. It may be at most `MCP_OAUTH_CONTEXT_MAX_BYTES` (2048) bytes as JSON. Anything else makes `consent` throw, because that is a bug in the app, not in the user's request. `undefined` and `null` mean no context.
- It is signed, not encrypted: the browser can read it. Pass an id, not a secret or a whole record.
- Without a context and without `acceptContext`, nothing changes: the form fields, the stored rows and the principal are the same as before.
- With `PrismaMcpOAuthStore`, add the `context Json?` column (below) before you pass one.

#### The store

`McpOAuthStore` keeps clients, codes and tokens. `MemoryMcpOAuthStore` is for development and tests: it forgets everything on restart and is not shared between instances. In production use `PrismaMcpOAuthStore`, which keeps them in three tables of your database, shared by every instance. Add the models to `prisma/schema.prisma` and migrate:

```prisma
// Clients that registered themselves (Claude's connectors, ChatGPT, the Inspector).
model McpOAuthClient {
  clientId                String   @id
  clientSecretHash        String?
  tokenEndpointAuthMethod String
  redirectUris            String[]
  clientName              String?
  clientUri               String?
  createdAt               DateTime @default(now())
}

// Codes ("code"), access tokens ("access") and refresh tokens ("refresh"), by
// their SHA-256; never the value. A family is one user's grant to one client.
model McpOAuthCredential {
  hash          String    @id
  kind          String
  clientId      String
  userId        String // String(user.id)
  scopes        String[]
  resource      String
  familyId      String
  redirectUri   String?
  codeChallenge String?
  context       Json? // the app's context from the consent page, when there is one
  expiresAt     DateTime
  revokedAt     DateTime?
  createdAt     DateTime  @default(now())

  @@index([familyId])
  @@index([userId])
}

// Single-use keys spent: codes, refresh tokens, consent decisions, and the
// approvals of `store.nonces()`.
model McpOAuthUse {
  key       String   @id
  expiresAt DateTime
}
```

On MySQL or SQLite, which have no `String[]`, declare `redirectUris` and `scopes` as `Json`. The model and field names are what the store reads and writes; the tables may be `@@map`ped to other names.

Pass the models, as gemi ORM model classes or as a Prisma client's delegates:

```ts
new PrismaMcpOAuthStore({ clients: McpOAuthClient, credentials: McpOAuthCredential, uses: McpOAuthUse });
new PrismaMcpOAuthStore({ clients: prisma.mcpOAuthClient, credentials: prisma.mcpOAuthCredential, uses: prisma.mcpOAuthUse });
```

- **Single use.** A code, a refresh token and a consent decision are spent by inserting their key into `McpOAuthUse`: the primary key lets one insert in across every instance, so a code or refresh token used twice is caught (and its grant revoked) even when the two uses race on two servers.
- **Revocation.** Revoking a family stamps `revokedAt` on its rows, and a family with any revoked row is revoked, so a token saved after the revocation (a refresh racing it) is refused too.
- **`connectedApps(userId)`** answers the user's live grants, newest first, with the client's (unverified) name and the scopes, for a "Connected apps" screen. **`disconnect(userId, familyId)`** revokes one of them (`false` when it is not the user's). **`revokeUser(userId)`** revokes all of a user's grants, for example when they lose the role the tools need.
- **`prune()`** deletes codes and tokens a day after they expire and spent keys once they expire. Run it from a scheduled job, daily is plenty. A revoked family's revoked rows are kept while any of its rows has not expired, so pruning never brings a revoked grant back.
- **`nonces()`** is a `NonceStore` on the same `McpOAuthUse` table for `route.mcp.remote.nonces` (see [Approval](#approval)). Its keys carry a `nonce:` prefix.

Your own store implements the `McpOAuthStore` interface. `use(key, expiresAt)` must be atomic across instances: insert `{ key, expiresAt }` and answer `true` if the insert went in, `false` on a unique-key conflict. `findCode` and `findToken` answer `null` for a revoked family. `revokeFamily(familyId)` revokes every code and token of the family. `McpOAuthCode` and `McpOAuthToken` have an optional `context` (JSON, see [An app context for the grant](#an-app-context-for-the-grant)). Store it as given and answer it back from `findCode` and `findToken`. A store that drops it still works for an app that never passes a context.

### Resources: an MCP Apps UI for route tools

The remote server serves static resources as an [`McpEndpoint`](#resources-and-an-mcp-apps-ui) does (#1506), so a route tool's result can be drawn by a host that supports [MCP Apps](https://modelcontextprotocol.io/extensions/apps) (ChatGPT, Claude desktop). The tool names the resource in its [`_meta`](#a-tools-_meta), and `resources` maps the URI to its document:

```ts
remote: {
  enabled: true,
  // url, resolvers, ...
  resources: {
    "ui://shop/media.html": {
      name: "media",
      mimeType: "text/html;profile=mcp-app",
      _meta: { ui: { prefersBorder: true, csp: { resourceDomains: ["https://cdn.example.com"] } } },
      ttlMs: 3_600_000,
      cacheScope: "public",
      read: mediaHtml,
    },
    "ui://shop/brand.html": {
      name: "brand",
      mimeType: "text/html;profile=mcp-app",
      // A function of the caller (the grant) and the request.
      read: async (principal, req) => brandHtml(await Org.ofGrant(principal.context)),
    },
  },
},
```

- **Fields.** `name`, `title?`, `description?`, `mimeType`, `_meta?` (an object, or a function of the principal and the request answering one or `undefined`), `ttlMs?`, `cacheScope?`, and `read`: the text, or a function of the principal (its `user`, `scopes`, `clientId`, the grant's `context`) and the request. The key must be a URI. A malformed resource fails the boot.
- **Capability.** `initialize` and `server/discover` declare `resources` only when the map is not empty. Without resources, `resources/list`, `resources/read` and `resources/templates/list` answer `-32601 Method not found`, as before.
- **Methods.** `resources/list` lists every resource with its `_meta` (`read` does not run). `resources/templates/list` answers `{ resourceTemplates: [] }`. `resources/read` answers `{ contents: [{ uri, mimeType, text, _meta? }] }`, and on a 2026-07-28 request the resource's `ttlMs` (default `60_000`) and `cacheScope` (default `"private"`); both lists carry `ttlMs: 60_000, cacheScope: "private"`. A URI not in the map answers `-32002 Resource not found` with `data: { uri }`. A `read` or `_meta` function that throws, or answers the wrong type, is logged and answered `-32603 Internal error.` (500).
- **Same gate as a tool call.** Every resource request is authenticated by the resolvers, spends the credential's [rate limit](#remote-access) and, on a 2026-07-28 request, has its `Mcp-Method` and `Mcp-Name` (the URI) checked. An unauthenticated read gets 401.
- **No scope of its own.** Every authenticated caller lists and reads every resource: the document is static UI, and the data comes from the tool call, which its scopes gate.
- **Not a tool call.** `onCall` is not told of resource requests, so its log stays a log of tool calls.

### Skills: instructions loaded when needed

`server.instructions` is read on every connection and has to stay short. A skill is a folder of instructions (a `SKILL.md` and the files it refers to) that a client with MCP's skills extension (`io.modelcontextprotocol/skills`, Claude has it) loads only when it needs it. `skills` answers the ones a caller is offered (#1533):

```ts
remote: {
  enabled: true,
  // url, resolvers, ...
  skills: (caller) => [
    {
      name: "import-products",
      description: "How to import a seller's products from a website or a file. Use it before import_products.",
      files: { "SKILL.md": importing, "references/fields.md": fields },
    },
  ],
},
```

- **`name`** is lower-case letters, digits and single hyphens, at most 64. **`description`** (at most 1,024 characters) is all the client reads before it loads the skill, so say what it is for and when to use it.
- **`files`** maps a path in the skill to its text. `SKILL.md` is required. Without YAML frontmatter it is served with one gemi writes from `name` and `description`; one that has it (for `license` or `metadata`) must give the same two there. At most 512 files and 16 MiB.
- **Methods.** `skills/list` and `skills/get` answer each skill's frontmatter and its files' URIs (`skill://import-products/SKILL.md`), sizes and SHA-256 digests, and `resources/read` serves the files. `server/discover` declares the extension and the `resources` capability.
- **Per caller.** `skills` is asked on each of those requests with the remote caller (`caller.principal`: its user, scopes and grant `context`), so it can follow the scopes as the tool list does. It should be quick. A skill the caller is not offered is not found (`-32602`).
- **Only for 2026-07-28 clients.** An older client sees neither the capability nor the methods, so keep what every client must know in `server.instructions`.
- A throw, or a skill no client could load, is logged and answered `-32603 Internal error.` `onCall` is not told of skill requests.

### Scopes: which tools a caller sees

`McpRouter.scopes` maps scope names to tools by `tags` and by `names`. A remote caller lists and calls only the tools its scopes reach; any other tool answers as if it did not exist. A router without `scopes` has a single scope, `"mcp"`, that reaches every tool.

#### Asking for a scope the grant lacks

A connection keeps the scopes the user gave it. After a deploy that adds a scope, someone who connected before does not see the new tools and is never asked. `askForScope: true` on a tool (#1540) shows it to them and asks when it is called:

```ts
scopes = {
  "shop:read": { description: "Read your shop", tags: ["read"] },
  "shop:write": { description: "Change your shop", tags: ["write"] },
};
routes = {
  "add-product": this.fromApiRoute("POST", "/products", {
    description: "Adds a product",
    tags: ["write"],
    askForScope: true,
  }),
};
```

- **Listed.** The tool is in `tools/list` with `securitySchemes` (also in `_meta`), which names the scopes that reach it. Its name, description and schema are then visible to every connected client. `onList` gets it too.
- **Called without the scope, it does not run,** and the user is not asked for an approval. The client is told which scopes to sign in for: those the grant has, and the first of the router's `scopes` that reaches the tool. Claude and other clients get what the MCP authorization spec says, HTTP 403 with `WWW-Authenticate: Bearer … error="insufficient_scope"`. ChatGPT gets an error result with the same challenge in `_meta["mcp/www_authenticate"]`. What the client then does is its own: Claude documents that it asks the user and repeats the call.
- **Only for a credential that can be asked again,** which is one whose resolver has a `challenge`, such as `McpOAuthServer`. An API key sees and calls what it did before. Your own resolver's `challenge(context, { scope })` should name `scope` when it is given.
- A tool behind a `feature` that is off, or that no scope reaches, stays unknown.
- `onCall` reports the call as `denied` for `insufficient-scope`.

Without `askForScope`, a tool out of reach answers as if it did not exist, as above. Set it on tools you are happy to show.

A tool may also need a scope for some calls only. Throw an `McpToolError` with `scope` from a param binder, a `body` function or a native tool, and a tool with `askForScope` asks for that scope the same way:

```ts
const { caller } = call;
if (input.size === "4k" && caller.kind === "remote" && !caller.principal.scopes.includes("shop:large")) {
  throw new McpToolError("4K needs another permission.", { scope: "shop:large" });
}
```

Where it cannot be asked for (no `askForScope`, an API key, a scope the grant has or the router does not declare), the error is an ordinary refusal and the model reads its message. A binder runs after the user's approval, so check what you can before. On a call that asked for progress, the 403 is possible only until the first progress message, and for a second at most; after that the client gets the error result.

### Approval

A tool with `requiresApproval: true` asks the user before it runs, through the client's elicitation. Accepting the question is the yes; declining or closing it is a no. With a 2026-07-28 client the call answers `input_required` and the client retries with the answer; the retry is signed, bound to the credential, the tool and its exact arguments, expires in ten minutes, and is accepted once. With an older client the question goes over the call's response stream. A client that cannot elicit cannot call the tool, and a declined approval answers an error result; the route never runs.

The question is `Allow "<title>" to run? <description>` and the arguments as JSON. A tool whose consequence depends on the call says it in its own words with `approvalMessage` (#1509), a function of the call's parsed input and the call (`caller`, `req`, `tool`), on a route meta or a `fromTool` meta:

```ts
"make-video": this.fromApiRoute("POST", "/videos", {
  description: "Makes a video",
  input: s.object({ model: s.string(), seconds: s.number() }),
  requiresApproval: true,
  approvalMessage: ({ model, seconds }) =>
    `This makes a ${seconds} second video with ${model} and uses ${creditsFor(model, seconds)} credits.`,
}),
```

It runs only when the user is about to be asked (not for the retry that carries the answer), and its text replaces the whole question (cut at 4,000 characters). It may answer `null` for a call that needs no question (#1515): that call runs without one, so a tool asks only for the calls that matter (a cost over a limit, a delete of many). It fails closed: a throw, or an answer that is not a non-empty string (or `{ message, state }`, below), refuses the call, which does not run; the client is told the question could not be prepared, the error is logged, and `onCall` reports `outcome: "error"` with it. Only a tool that can ask may have one (`requiresApproval: true`, or a native tool that requires approval); any other is refused at boot.

A client that cannot ask (a modern one whose request declares no `elicitation`, a legacy one that did not at `initialize`) is refused by default. A tool that should ask where it can, and still work on a host that cannot, sets `approvalUnavailable: "run"` (#1515, `"refuse"` is the default): the call then runs without a question. `onCall` tells the cases apart: such a call, and one whose message answered `null`, are `outcome: "ok"` with `approved: false` and `approvalAsked: false`; a call the user answered has `approvalAsked: true`. With `"run"`, `approvalMessage` is not called for a client that cannot ask, so a slow or failing one does not hold up a call nobody is asked about (#1517). Everywhere else an `approvalMessage` that throws refuses the call. With `"refuse"` it is still called for such a client, because an answer of `null` lets the call run. An in-process agent does not read it: its approvals are the chat's. A native tool whose `requiresApproval` is a function is asked only when the function answers `true` for the call; answered `false`, it runs without a question, for any client ([AI Tool Approvals](./ai-tool-approvals.md)).

The question has no fields, so what the user presses is their answer (#1548). `approvalCheckbox: true` adds an "Approve" box that must be ticked as well, for a call that deserves a second step. Some clients draw the box beside their own accept button, and a user who accepts and misses it has not approved: the call does not run.

#### Keeping what the question said

The question often states something that was looked up, such as a price. A modern client brings the user's yes in a second request, up to ten minutes later, and looking it up again then may find something else than the user approved. Answer `{ message, state }` instead of a string (#1542), and the approved call reads `state` as `call.approvalState`:

```ts
"make-image": this.fromApiRoute("POST", "/images", {
  description: "Makes an image",
  input: s.object({ prompt: s.string() }),
  // The server's field: what the user approved, else what the plan allows now.
  body: {
    resolution: async (_input, call) =>
      (call.approvalState as Quote | undefined)?.resolution ?? (await quoteFor(call.req)).resolution,
  },
  requiresApproval: true,
  approvalMessage: async (_input, call) => {
    const quote = await quoteFor(call.req); // { resolution: "1K", credits: 12 }
    return { message: `This ${quote.resolution} image uses ${quote.credits} credits. Make it?`, state: quote };
  },
}),
```

- It is on the call wherever a hook gets one: a `body` function, a param or file binder, `credentials`, `result`, `task.start`, and a native tool's `remote.context`. It is typed `unknown`, and it is the same for a client that is asked within one request.
- It is absent when nobody was asked: the message was `null`, the client cannot ask (`approvalUnavailable: "run"`), or an in-process agent made the call. Handle that case.
- It is signed, so the client cannot change it, and bound to the credential, the tool and the arguments like the rest of the approval. It is **not** encrypted: the client can read it, so put nothing secret in it.
- It is JSON of at most 1 KB. A larger one, or one that is not JSON, refuses the call before the user is asked, as a throw does.

#### Answering a call nobody can be asked about

A client that cannot elicit may still have a way to ask: one with MCP Apps can draw a card from the tool's result. `approvalUnavailable` may be a function (#1526) that decides per call, called only when the client cannot be asked and once the arguments have parsed. It gets the parsed input and the call, whose `client` is what the client declared about itself (`name`, `version`, `capabilities`, as `onCall` gets it):

```ts
"make-video": this.fromApiRoute("POST", "/videos", {
  description: "Makes a video",
  input: s.object({ model: s.string(), seconds: s.number() }),
  _meta: { ui: { resourceUri: "ui://shop/confirm.html" } },
  requiresApproval: true,
  approvalMessage: ({ model, seconds }) => `This uses ${creditsFor(model, seconds)} credits.`,
  approvalUnavailable: ({ model, seconds }, { client }) => {
    const extensions = client?.capabilities.extensions as Record<string, unknown> | undefined;
    if (!extensions?.["io.modelcontextprotocol/ui"]) return "run";
    return {
      result: { status: "needs-confirmation" },
      _meta: { quote: { credits: creditsFor(model, seconds) } },
    };
  },
}),
```

- **`"run"`** runs the route without a question, as the string does.
- **`{ result, _meta? }`** is the call's answer, and the route does not run. `result` is sent as a route's is (text, and `structuredContent` when the tool has an `output`, which it must then match), with `isError: false`. `_meta` goes to the client beside it, for what the model should not be given; gemi's own `serverInfo` key wins over one in it. `onCall` reports `outcome: "denied"`, `reason: "approval-required"`.
- **A throw refuses the call.** An `McpToolError` (or a `ToolRefusal`) reaches the model with its message, and `onCall` with its `reason` as `refusalReason` (`denied`, `refused`). That is how the function refuses a client it has no other way to ask. Any other throw, an answer of another shape, or a `result` the tool's `output` does not describe is logged, the client is told only that the call did not run, and `onCall` reports `outcome: "error"`.
- `approvalMessage` is not called for such a client, so a call that needs no question is the function's to answer `"run"` for.
- The confirmation is then the app's. If the card confirms by calling another tool, make sure the model cannot call that tool on its own, or it can approve for the user.

#### Remembering approvals

The one-time approvals are remembered in `nonces`, in this process by default. With more than one instance, pass a shared store: `RedisNonceStore` from `gemi/ai`, or, without Redis, one on your database. `mcpOAuthStore.nonces()` keeps them in the OAuth store's `McpOAuthUse` table; `new PrismaNonceStore(model, { prefix })` from `gemi/ai` keeps them in any model with `key String @id` and `expiresAt DateTime`. Both spend a nonce by inserting it as the primary key, so two instances handed the same approval cannot both run it. Delete expired rows from time to time (`mcpOAuthStore.prune()`, or `nonces.prune()`).

```ts
remote: { /* ... */ resolvers: [mcpOAuth], nonces: mcpOAuthStore.nonces() },
```

 Older clients' approvals wait on the instance that asked, so they need sticky routing per session; without it the answer reaches another instance and the call fails closed.

### Progress and cancellation

A route reports progress with `req.reportProgress({ progress, total?, message? })`, which answers `false` when nobody is listening. When the client asked for progress, the response is a stream of `notifications/progress` followed by the result. When the client closes the stream or sends `notifications/cancelled`, the dispatched request's `signal` aborts.

### Tasks: work that goes on after the call

A route that starts long work (a video, an import, a build) answers at once, and the model then has to ask a second tool how it is going. A client that supports MCP's tasks extension (`io.modelcontextprotocol/tasks`, Claude does) can follow the work itself. Give the tool a `task` (#1533):

```ts
"make-video": this.fromApiRoute("POST", "/videos", {
  description: "Makes a video",
  input: s.object({ prompt: s.string() }),
  result: (job) => ({ status: job.status, video: job.url }),
  task: {
    // The route has started the work and answered `job`. null: nothing to follow.
    start: (job) => (job.status === "running" ? { taskId: job.id, pollIntervalMs: 5000 } : null),
    get: async (id, caller) => videoTask(await VideoJob.of(caller.req.ctx().user, id)),
    cancel: async (id, caller) => videoTask(await VideoJob.stop(caller.req.ctx().user, id)),
  },
}),
```

```ts
function videoTask(job: VideoJob | null): McpTaskState<{ status: string; video: string | null }> | null {
  if (!job) return null; // "Task not found"
  if (job.status === "running") return { status: "working", statusMessage: `${job.percent}% drawn` };
  if (job.status === "stopped") return { status: "cancelled" };
  if (job.status === "refused") return { status: "completed", error: job.reason };
  return { status: "completed", result: { status: job.status, video: job.url } };
}
```

- **Only for a client that declares the extension**, on a 2026-07-28 request. Every other client, and an in-process agent, is answered as if `task` were not there, so keep the tool that reads the progress for them. `server/discover` declares the extension when any tool has a `task`.
- **`start(data, call)`** runs after the route has answered 2xx, in place of `result`: the route's middleware, the tool's scopes and its approval have all run as ever. It answers `{ taskId, pollIntervalMs?, ttlMs?, statusMessage? }`, or `null` for a call with nothing to follow (it is done already, or was turned down), which is then answered as without tasks. A throw is a failed call, logged, as a `result`'s is.
- **`get(taskId, caller)`** answers where the work is, an `McpTaskState`:

  | `status` | With |
  |---|---|
  | `working` | |
  | `input_required` | `inputRequests`: `{ [key]: { message, requestedSchema } }`, each asked of the user once. Never use a key twice in a task. Needs an `update`, and a client that can elicit. |
  | `completed` | `result`: what the tool answers without tasks (after its own `result`), held to its `output`. Or `error`: a failed call the model reads, as an `McpToolError`'s message. |
  | `failed` | `message`: the server could not carry the work out. |
  | `cancelled` | |

  Each may also give `statusMessage`, `pollIntervalMs`, `ttlMs` and `updatedAt`. `null` is "Task not found".
- **`update(taskId, answers, caller)`** is handed the user's answers, `{ [key]: { action, content? } }`. Check `content`, and ignore a key that is not open: the client may send an answer twice.
- **`cancel(taskId, caller)`** stops the work and answers its state, which need not be `cancelled` yet. Without it a cancel is acknowledged and the work goes on.
- **The task is yours.** gemi stores nothing, so a restart or another instance answers the same. The client is given a longer id with yours in it, signed with `SECRET` and bound to the credential and the tool. The id of another credential, a forged one, and one whose tool the credential no longer reaches are all "Task not found". A user who disconnects and connects again has a new credential, and the old one's tasks are not found. Whether the user may still see the work is for `get` to check, as in a route.
- **`taskId`** is visible ASCII without spaces, at most 512 characters. Keep it short, a UUID say: some clients take at most 128 characters for the whole id.
- A hook that throws is logged and answered `-32603 Internal error.`
- Each `tasks/*` request is authenticated and spends the credential's rate limit, so leave `pollIntervalMs` at seconds.

`onCall` reports the start, each `tasks/get` that finds the work finished, and each `tasks/cancel`; see [`task`](#auditing-calls) on the event.

### Files

A remote client has no attachment store, so a file input is `{ name, mimeType, data }` with base64 `data`, at most `files.maxBytes` (10 MiB by default). Fetching an `https` `url` instead is opt-in, and goes only through [`safeFetch`](./outbound-http.md):

```ts
remote: { /* ... */ files: { maxBytes: 5 * 1024 * 1024, fetchUrls: { allow: ["cdn.example.com"] } } },
```

Tools with a required bound (non-`input`) file are not offered remotely: a binder needs the agent run's tool context, and a remote call has none.

#### Files from ChatGPT

ChatGPT sends a file the user attached in the chat as its own object, `{ download_url, file_id, mime_type?, file_name? }`, for the `"input"` file fields a tool names in `_meta["openai/fileParams"]`, and it only accepts a tool whose schema for such a field declares those four properties and requires exactly `download_url` and `file_id`. Other clients send gemi's `{ name, mimeType, data | url }`. One endpoint serves both, so the schema is chosen per client:

- **Which client.** ChatGPT's client names itself `openai-mcp` (`clientInfo.name` on `initialize` or in a 2026-07-28 request's `_meta`, or its `User-Agent`, `openai-mcp/1.0.0`). That client is listed OpenAI's file object for the named fields; every other client, and every field not named, keeps gemi's. The name only picks a schema: it grants nothing, so a client claiming it only gets a schema it cannot fill.
- **Reading it.** `download_url` is fetched through [`safeFetch`](./outbound-http.md), as a `url` is: `https` only, public addresses only, at most `files.maxBytes`, with `files.fetchUrls`' options when set and `safeFetch`'s defaults otherwise. Naming the field in `openai/fileParams` is the app's consent to fetch it, as `fetchUrls` is for `url`. The type is `mime_type`, else the response's `Content-Type`, else `application/octet-stream`; the name is `file_name`, else the URL's last path segment, else the `file_id` with an extension from the type.
- **A file that was not attached.** ChatGPT's client may also send such a field gemi's own `{ name, mimeType, url }` (when `files.fetchUrls` is on) or `{ name, mimeType, data }` (#1543), for a picture that is already at a public URL. The listed schema does not show it, because OpenAI's reference allows only its own object there, so tell the model in the tool's `description`: "For an image at a public URL, send image as { name, mimeType, url }."
- **Optional files** (`this.optionalFile("input")`) stay optional: not in `required`, and `null` sends none.
- The transport sets `fileParams: "openai"` on the remote `McpCaller`; a transport of your own can set it the same way.

#### Optional files

A body field the route can go without (`logo?: File`) may be declared with `this.optionalFile(...)`, around `"input"` or a binder, so the tool can change other fields without an upload:

```ts
"update-item": this.fromApiRoute("PUT", "/items/:itemId", {
  description: "Rename an item, and optionally replace its logo",
  input: s.object({ name: s.string() }),
  params: { itemId: "input" },
  files: { logo: this.optionalFile("input") },
}),
```

- **`this.optionalFile("input")`:** a local model may name an attachment or send `null`. A remote caller's `logo` is left out of the tool's `required`, and may be a file object, `null`, or left out. `null` or left out sends no file to the route.
- **`this.optionalFile(binder)`:** the binder's `undefined` sends no file instead of refusing the call. A remote caller has no tool context to run the binder with, so remotely the field is not in the input schema and no file is sent, and the tool is still offered remotely.
- It is accepted only on an optional body field: on a required one it is a type error, since the route would refuse a call without a file. A plain `"input"` or binder on an optional field works as before, with the file required.

### Errors

A `McpToolError` thrown by a route is the tool's answer: the client gets its message as an `isError` result, which the model can read and act on. Any other error answers a generic error result, and the details stay in the server log.

#### A param binder that refuses the call

A plain param binder (a function in `params` that reads nothing of the model's, such as the workspace a credential acts for) may decide the call must not run. Throw an `McpToolError` and the call is refused with your words:

```ts
params: {
  tenantId: async (req) => {
    const tenant = await tenantOf(req);
    if (!tenant.allowed) {
      throw new McpToolError("This connection can no longer read this workspace. Reconnect it.", {
        reason: "not-allowed",
      });
    }
    return tenant.id;
  },
},
```

- The model reads the message as written, and the route is not dispatched. Write it for the model: it is the app's own text, and the model may relay it to the user.
- `onCall` reports the call as `denied` for `refused`, with the error's `reason` as `refusalReason`. The reason is for your log and is never sent to the client.
- A `ToolRefusal` (see [tool refusals](./ai-tool-refusals.md)) thrown from a binder is refused the same way, its `code` as the reason.
- Nothing else passes. Any other throw from a plain binder, a bare `ToolError` included, is still a server failure: it is logged, and the model reads only `"<tool>" failed on the server.`
- A model-facing param's resolver (`this.param({ bind })`) is unchanged: a `ToolError` it throws is passed on for the model to correct its input, and is reported as an `error`.

`new McpToolError(message, status)` still works. The second argument may instead be `{ status?, reason?, scope?, cause? }`.

### Auditing calls

`onCall` is told about every remote tool call once it has been answered: the ones that ran, the ones that failed, and the ones that were refused. Use it for an audit log.

```ts
remote: {
  enabled: true,
  url: "https://example.com/mcp",
  resolvers: [mcpOAuth],
  onCall: async (call) => {
    await McpCallLog.create({
      data: {
        userId: call.user.id,
        clientId: call.clientId, // the OAuth client, or null for an API key
        credentialId: call.credentialId, // the OAuth grant (family) or the API key's id
        tool: call.tool,
        argumentKeys: Object.keys((call.arguments ?? {}) as object), // not the values
        outcome: call.outcome, // "ok" | "error" | "denied"
        reason: call.reason ?? null,
        durationMs: Math.round(call.durationMs),
      },
    });
  },
},
```

| Field | What |
|---|---|
| `user`, `via`, `credentialId`, `clientId`, `scopes` | Who called, from the resolver's principal. `credentialId` is the OAuth grant (one user's consent to one client) or the API key's id, never the secret. `clientId` is `null` for an API key. |
| `tool`, `arguments` | The tool's name and the arguments as the client sent them, file data included. Keep only what you need. |
| `outcome` | `ok`, `error` (invalid arguments, a `McpToolError`, a route that answered 4xx or 5xx, a timeout, a crash) or `denied`. |
| `reason` | For `denied`: `unknown-tool` (out of the credential's scopes, behind a feature that is off, or not there), `approval-declined` (the user said no), `approval-cancelled` (they closed the question without answering, or the client ended the call), `approval-unconfirmed` (they accepted without ticking the box of a tool with `approvalCheckbox`), `approval-timeout` (an older client's user did not answer within `approvalTimeoutMs`; a 2026-07-28 client that never answers makes no call to report), `approval-unavailable` (the client cannot ask), `approval-invalid`, `approval-replayed`, `approval-required` (it needs an approval it does not have; also a call an `approvalUnavailable` function [answered itself](#answering-a-call-nobody-can-be-asked-about)), `forbidden` (the route answered 401 or 403), or `refused` (the app refused the call: a param binder threw an `McpToolError`, or a native tool a `ToolRefusal`; see [above](#a-param-binder-that-refuses-the-call)), or `insufficient-scope` (the client was [asked for the scope](#asking-for-a-scope-the-grant-lacks)). |
| `refusalReason` | For `refused`: the `McpToolError`'s `reason`, or the `ToolRefusal`'s `code`, when there is one. Never sent to the client. |
| `message`, `status`, `error` | What the client was told, the route's error status, and, for an unexpected failure, what was thrown (logged; the client is only told the tool failed). |
| `approved` | Whether the user approved this call. |
| `approvalAsked` | Whether the user was asked (#1515). `false` with `approved: false` and `outcome: "ok"` on a `requiresApproval` tool is a call that ran without a question: its `approvalMessage` answered `null`, or the client cannot ask and the tool says `approvalUnavailable: "run"`. |
| `task` | For a call about a [task](#tasks-work-that-goes-on-after-the-call) (#1533): `{ id, method, status }`, with your own id. `method` is `tools/call` (the start), `tasks/get` (it is finished) or `tasks/cancel`; the last two have no `arguments`. A client may read a finished task again, and each time is reported. |
| `durationMs` | How long the call took to answer. For a legacy client that includes the wait for the user's approval. |
| `client` | The MCP client as it described itself (#1510): `{ name?, version?, capabilities }`, from a modern request's `io.modelcontextprotocol/clientInfo` and `/clientCapabilities`, or from a legacy `initialize` (kept by the session). Absent when it sent none. `name` and `version` are cut at 200 characters, and capabilities over 4 KB of JSON keep only their keys. Client-supplied and unauthenticated: log it, never authorize by it. The same value is on a remote `McpCaller` (`call.caller.client`), for a binder, `result` or `approvalMessage`. |
| `req` | The endpoint's `HttpRequest`, for headers or `clientIp(req)`. |

- It is awaited before the answer is sent, and it never changes the answer: a hook that throws is logged and the call is answered as it would have been.
- A modern client's first call to a `requiresApproval` tool is answered `input_required` and is not reported. The retry carrying the user's answer is the call, and it is reported once. A user who never answers leaves no event.
- Only `tools/call`, and the `tasks/*` requests above, are reported. `tools/list` has [its own hook](#clients-with-an-outdated-tool-list), and a request refused before it reaches a tool (no credential, an unknown method, a rate limit) is not reported.

### Clients with an outdated tool list

Some clients keep the tool list they fetched when the user connected. ChatGPT, for one, keeps names, descriptions, schemas and `_meta` until the user presses "Refresh tools", so after a deploy that changes the tools it goes on calling with the old ones. Two hooks (#1528) let an app notice and say so: `onList` is told which tools a credential was listed, and `answerNote` adds a line to a call's answer.

```ts
remote: {
  // ...
  onList: async ({ credentialId, tools }) => {
    await McpToolList.upsert({
      where: { credentialId },
      create: { credentialId, hash: hashOf(tools) },
      update: { hash: hashOf(tools) },
    });
  },
  answerNote: async ({ credentialId, scopes }) => {
    const listed = await McpToolList.findUnique({ where: { credentialId } });
    if (!listed || listed.hash === currentHash(scopes)) return null;
    return "This connection's tool list is out of date. Ask the user to press Refresh tools in the connector's settings.";
  },
},
```

`hashOf` and `currentHash` are the app's: hash the fields you care about. gemi keeps no fingerprint of its own. The tools a credential is listed depend on its scopes and on the features they sit behind, so compare with what that credential would be listed now (`registry.descriptors()` and `registry.scopesFor(name)`), not with every declared tool.

**`onList`** is called once per answered `tools/list`, in both protocol eras. Its event has `user`, `via`, `credentialId`, `clientId`, `scopes`, `client` and `req`, as `onCall`'s does, and `tools`: the descriptors the answer lists, in order. It is awaited before the list is sent, so a call that follows at once sees the write. It never changes the answer: a throw is logged and the list is sent.

**`answerNote`** is asked once for each `tools/call` that is answered with a tool result: one that ran, one that failed (gemi's own "Invalid arguments" included, which is what a call made with an old schema often gets) and one that was refused with a result.

- It gets `onCall`'s event without `durationMs`, and runs before `onCall`. The answer waits for it, so keep it quick.
- A non-empty string is added as one more text item at the end of `content`. The answer's own content, `structuredContent`, `isError` and `_meta` stay as they are. `null`, `undefined` or `""` changes nothing.
- It is not asked for an `input_required` answer (the call is not over) or for a JSON-RPC error, which has no `content`: a tool the credential cannot see or that no longer exists, say.
- A throw, or an answer that is not a string, is logged and the answer is sent without a note.
- The model reads the note. `client` and `arguments` come from the client, so do not copy them into it unchecked.

### Protocol versions

The endpoint speaks both MCP eras on one URL: the stateless 2026-07-28 revision (`server/discover`, request metadata, `input_required`), and 2025-03-26 to 2025-11-25 (an `initialize` handshake and an `Mcp-Session-Id`). Legacy session ids are signed and bound to the credential that opened them, so nothing is stored per session and `DELETE` answers 405. `GET` (a standalone event stream) answers 405 too: the server sends nothing outside a call.

### Security notes

- The endpoint answers only on the configured host, which defeats DNS rebinding, and refuses foreign `Origin`s. Behind a proxy, the request must reach the app with the public `Host` (most proxies keep it); one that rewrites it to an internal name makes the endpoint answer nothing.
- Credentials are read from the `Authorization` header only: never the query string, never the session cookie, so a page the user visits cannot ride their browser session into the endpoint.
- Rate limits are keyed on the credential, at the endpoint and for routes' own `rate-limit` middleware, not on the address: every user of a hosted client shares its addresses.
- Tool annotations and descriptions are shown to models; do not put secrets in them.

### Trying it

```bash
npx @modelcontextprotocol/inspector
```

Choose "Streamable HTTP" and enter the endpoint URL. With an API key, add an `Authorization: Bearer <key>` header; with `McpOAuthServer`, use the Inspector's OAuth flow, which registers, sends you to the consent page and exchanges the code. In Claude Code: `claude mcp add --transport http example https://example.com/mcp --header "Authorization: Bearer <key>"`.
