# AI Tool Approvals

A server tool can ask the user before it runs. The run then ends `awaiting-input` with the call pending, the chat shows it, and the user's `approve(call, true | false)` comes back as the next turn. `requiresApproval` decides when that happens: never (the default), always, or per call.

```ts
import { AgentTool, s } from "gemi/ai";

// Always asks.
export const refundOrder = AgentTool.create({
  name: "refundOrder",
  description: "Refund an order in full",
  inputSchema: s.object({ orderId: s.string() }),
  requiresApproval: true,
  execute: async ({ orderId }) => refunds.create(orderId),
});
```

## Deciding per call

Give `requiresApproval` a function, sync or async, and it decides for each call from the call's input and the run:

```ts
export const drawPictures = AgentTool.create({
  name: "drawPictures",
  description: "Draw pictures for the page (costs credits)",
  inputSchema: s.object({ prompts: s.array(s.string()) }),
  requiresApproval: async (input, ctx) => {
    const settings = await AccountSettings.for(ctx.context.userId);
    return !settings.alwaysAllowPictures;
  },
  execute: async ({ prompts }, ctx) => draw(prompts, ctx),
});
```

- **`false` runs the tool now**, in the same run, like a tool that never asks: no pending call, no second turn, and nothing waits for a browser to be attached. **`true` asks**, exactly as `requiresApproval: true` does.
- **It fails closed.** Only `false` skips the question. A function that throws asks (the error is logged), and so does one that answers anything else, `undefined` included.
- **What it is given.** `input` is the call's parsed input, typed by `inputSchema`; a call whose input fails validation goes back to the model and never reaches the function. `ctx` is a `ToolApprovalContext`: `context` (the run's `AgentContext`), `body` (the app's request body fields, client-controlled as in `ToolContext.body`), `runId`, `threadId`, `toolCallId`, `step`, `depth` and `signal`. Read the user from `context`, not from `body`.
- **When it runs.** After the input is validated and before the call is signed, so an approval still covers exactly the call that was asked about. A `stop()` does not wait for a function that never settles.
- **An answer stands.** Answering a pending call does not call the function again: the user was asked, and their yes or no applies even if the setting changed in between.
- **Each call on its own.** Two calls in one step are decided separately, so one can run while the other waits.
- **Keep it free of side effects.** It may be called more than once for one call (an MCP client's call, below, evaluates it before asking and again when it runs).

A sub-agent's tool works the same way. A call that asks escalates to the parent run like any other pending call (or is refused under `onPending: "deny"`); a call answered `false` runs inside the sub-run.

`tool.requiresApproval` still reads as a boolean: `true` for a function as well, meaning "may ask". The function itself is `tool.approvalPredicate`. Places that only need "may it ask" treat a function as yes: a voice call leaves such a tool out, as it does any tool with `requiresApproval`.

## Showing a preview

`approvalPreview` computes what the user sees before they decide: a dry run, such as the SQL a write would run and how many rows it changes.

```ts
export const executeWrite = AgentTool.create({
  name: "executeWrite",
  description: "Run an UPDATE or DELETE",
  inputSchema: s.object({ sql: s.string() }),
  requiresApproval: true,
  approvalPreview: async ({ sql }, ctx) => {
    const dryRun = await dryRunWrite(sql); // runs it in a transaction and rolls back
    return { sql, affectedRows: dryRun.count, sample: dryRun.rows.slice(0, 20) };
  },
  execute: async ({ sql }, ctx) => runWrite(sql),
});
```

```tsx
// The page: the preview is on the pending call.
{chat.pending.map((call) =>
  call.name === "executeWrite" ? (
    // call.preview is { sql: string; affectedRows: number; sample: ... } | undefined
    <WriteApproval key={call.toolCallId} preview={call.preview} onAnswer={(ok) => chat.approve(call.toolCallId, ok)} />
  ) : null,
)}
```

- **When it runs.** Once for each call that goes pending, after the input is validated and `requiresApproval` said to ask, with the same `input` and `ctx` (`ToolApprovalContext`) as a `requiresApproval` function. Not for a call that runs without asking, and not under `onPending: "deny"`.
- **Where it goes.** The value is the pending call's `preview`: on the `awaiting-input` frame, in `useChat`'s `pending`, and in the stored `AgentMessage.pending`, so it is still there after a reload. It is sent and stored as JSON (a `Date` becomes its ISO string). `undefined` means no preview.
- **Its type.** `preview` is typed by what the tool's `approvalPreview` returns (awaited), the way `input` is typed by its schema: narrow the pending call on `name` and `preview` needs no cast. In the browser (`useChat`, `readThread`) it is typed in its JSON form, as it arrives: a `Date` is a `string`, `undefined` members are optional or gone, and `toJSON` is honoured (see [Tool data in the browser is JSON](#tool-data-in-the-browser-is-json)). A tool without `approvalPreview` has `preview?: never`. A hand-written `ToolShapes` map types it from an optional `preview` member of each tool, and as `unknown` without one. Return one type, sync or async: a function declared as returning `A | Promise<B>` infers `B` from the promise and then fails against `A`. With type arguments written out (`AgentTool.create<Name, Input, Output, Progress, Ctx>`), pass the preview type as the sixth, or `preview` is typed `never`.
- **Display only.** The signature covers the input, not the preview, so approving approves the call. The data can change between the preview and the click: `execute` should re-check what it relies on, for example that the write still changes the number of rows the preview showed.
- **A preview that throws**, or runs past the tool's `timeoutMs`, is logged, and the call is still asked, without `preview`.
- It needs `requiresApproval` (`true` or a function), and is refused on client tools.

### Tool data in the browser is JSON

Everything a tool hands the browser travels as JSON: a pending call's `preview`, a result's `output`, and what a generator tool yields (`progress`). So the client types them as `Jsonify<T>` of the server's type, which is what `JSON.parse(JSON.stringify(value))` gives:

```ts
approvalPreview: async ({ userId }) => ({ userId, expiresAt: new Date(), note: undefined as string | undefined }),

// In the browser, on chat.pending, narrowed to this tool:
// call.preview is { userId: string; expiresAt: string; note?: string } | undefined
new Date(call.preview.expiresAt); // parse it back where a Date is needed
```

- A `Date`, or anything with a `toJSON()`, is what `toJSON()` returns (`string` for a `Date`). A member whose `toJSON()` may answer `undefined` is optional, and gone when it always does.
- Object members that are `undefined`, functions or symbols are dropped; a member that may be `undefined` (or is `void`) is optional. In arrays they are `null`.
- At the top level `undefined` stays: a tool returning `Foo | undefined` is `Jsonify<Foo> | undefined` in the browser, and one returning nothing (`void`) is `undefined`.
- Class instances are read as their public members, getters included. At run time only own enumerable properties are written (an `Error` arrives as `{}`), so give such a type a `toJSON` if it crosses.
- `Map` and `Set` arrive as `{}`, and a `bigint` cannot be sent (`never`).
- A type that is JSON already is unchanged, so most tools see no difference.
- This applies to `useChat` (`messages`, `pending`, `onToolResult`, `onToolProgress`, `initialMessages`, `initialPending`), to the route's `AgentRouteRPC` tools and to `readThread`. `input` is left as its schema types it. Server-side code (hooks, `ToolShapesOf`, `AgentToolShapes`) keeps the tool's own types, since it gets the values themselves.
- Every thread store hands back JSON: the database store parses what it stored, and `MemoryAgentStore` stores a JSON copy of each message, so `readThread` returns the same thing in dev and tests as in production.
- `Jsonify` and `JsonToolShapes` are exported from `gemi/ai` and `gemi/ai/client` for code that types the same data by hand. A component that takes a preview or an output as a prop types it as the client form, for example `preview: Jsonify<WritePreview>`, or reads it off `chat.pending`.

## While the answer is sent

`useChat` keeps a call in `pending` until the server takes the answer, so a request that fails does not lose the question:

```tsx
{chat.pending.map((call) => (
  <ApprovalCard
    key={call.toolCallId}
    call={call}
    disabled={call.answering}
    onAnswer={(ok) => chat.approve(call.toolCallId, ok)}
  />
))}
{chat.error && <p>{chat.error.message}. Try again.</p>}
```

- **One reply, several questions** (#1380). When a reply asks two things (two approvals, an approval and a form), each card stays open until it is answered. Answering one carries the reply on (the model sees that answer and is told the other is still waiting on the user) and leaves the other card in `pending`, to answer later, in any order. Answering both in the same tick sends them as one turn, as before. To close the rest, answer them (`approve(id, false)`) or send a new message, which refuses every open card as before.
- **While the request is in flight**, the answered call has `answering: true` (plus the other questions of the same sub-agent run, if it came from one: that run's tool is re-entered once). The reply's other cards stay answerable. `status` stays `awaiting-input` while any card is held, a reply streaming included.
- **Questions of other turns** (parallel turns, `ifBusy: "parallel"`) are not touched: each call carries the `turn` that asked it, and answering one turn's question leaves another turn's card as it is, to answer in any order. An answer given while another turn's answer streams goes out beside it (`ifBusy: "parallel"`), without cutting it. A failed run (`error`) keeps other turns' cards too. Calls without a `turn` (from an older server) settle together.
- **When the server takes it** (a 2xx), the calls leave `pending` and the stream shows what happened to them, as before.
- **When it fails** (a network error or a non-2xx), the calls are back to plain pending (`answering` absent), the failure is in `error` and `onError`, and calling `approve`/`answer` again sends the answer again, including from inside `onError`. No thread re-read or remount is needed. Since the calls are back, `status` is `awaiting-input`, not `"error"`: show the retry message from `chat.error`, not from `status === "error"`.
- **When the server took it and the stream then fails** (the connection drops after the 2xx), the answered calls stay gone: the server has the answer and the run goes on there (`reattach` picks it up). `error` is set, and `status` is `"error"` unless other cards are still held.
- **The same answer again while it is in flight** (a double click) sends nothing and resolves with the request already going out.
- **Another card answered while an earlier answer is going out or its reply streams** waits in the chat until that reply ends, then goes out with the history it left (#1380). It keeps `answering: true` meanwhile, also when the running reply asks something new and its `awaiting-input` frame restates the card. A second click on it is the answer already waiting, `stop()` puts it back to plain pending without sending it, and a new message sent meanwhile settles it: only cards still held and still marked go out. Nothing on the server overlaps and nothing is cut, in a stateless chat too. An answer to another turn's card doesn't wait: it goes out beside (#1355).
- **The same card answered the other way while it is in flight** is not sent. It is reported like an answer to a call the chat no longer holds: `error` and `onError` get `invalid_tool_result` with that `toolCallId`. Disabling a card while `call.answering` avoids it.
- Answers given in the same tick still go out as one turn, and the same call answered twice in that tick is sent once, with the first answer.
- **`stop()`** while an answer is in flight puts the calls back to plain pending. If the answer had reached the server, answering again is refused like any stale answer (`invalid_tool_result`).
- `answering` is client state: `initialPending` drops it, so a `pending` persisted mid-request does not mount stuck. The type is `ChatPendingToolCall` (from `gemi/ai/client`), a `PendingToolCall` with an optional `answering`.

## Who approved a call

A call that runs because a person approved it gets `ctx.approval`:

```ts
execute: async ({ sql }, ctx) => {
  // { approved: true, at: "2026-10-28T09:14:03.120Z", by: "user:42", reason?: "..." }
  await AuditLog.create({ sql, approvedBy: ctx.approval?.by, approvedAt: ctx.approval?.at });
  return runWrite(sql);
},
```

- `by` is the run's subject the answer was verified against (`runOwner`, so `user:<id>` by default), `null` for an anonymous run. `at` is when the server accepted the answer. `reason` is what the client sent with the answer, if anything.
- `ctx.approval` is absent for a call that never asked, including one whose `requiresApproval` function answered `false`, so a tool can tell "the user approved this" from "it was allowed to run". It is also absent when an approved tool that escalated a sub-agent's question is re-entered on a later turn.
- The same record is on the call's `ToolResultPart` as `approval`: on the tool's result when it was approved, on the `denied` result (`approved: false`) when it was refused. The stored thread says who decided and when.
- `onToolResult` on the controller sees every tool result, with `approval` on these, and the call's `input` as its third argument. See [AI Controller Hooks](./ai-controller-hooks.md). In stateless mode read the record there rather than from what the client posts back.

```ts
hooks = defineAgentHooks({
  async onToolResult(result, ctx, call) {
    if (result.status === "denied" && result.approval) {
      // call.input is what the refused call asked for: { previewId: "pv_42" }
      await AuditLog.create({ tool: call.name, input: call.input, refusedBy: result.approval.by });
    }
  },
});
```

## Not asking again after a refusal

A model that is refused often asks for the same call again a step later. With `rememberDenials`, the run remembers what the user refused and answers a repeat itself:

```ts
const agent = Agent.create({
  name: "editor",
  provider,
  tools: [publishPage],
  rememberDenials: true,
});
```

- **`true`** matches a later call of the same tool with the same input (as the tool's schema parsed it, whatever the key order). **`"name"`** matches any later call of the same tool. **`false`** (the default) asks every time.
- A matching call is not asked: it gets a `denied` result with `cause: "denied-earlier"` and the earlier refusal's `reason`, and the model is told the user already declined it. It has no `approval` record, since nobody answered it.
- A tool's own `rememberDenials` wins over the agent's, so `rememberDenials: false` on one tool keeps it asking.
- The memory lasts for the run, which is one turn: the refusal arrives on the turn that answers the approval, and a repeat in that turn is refused. The user's next message starts a new run that asks again.
- The run lists its refusals as `run.denials`, and the controller's hooks read them as `ctx.denials` (`{ toolCallId, name, input, approval }` each), whatever the setting.

## Through the MCP registry

A native tool registered with `fromTool` keeps its function:

- **An agent in this server** (`toAgentTools`) gets it as is: the function decides per call, with the run's own context.
- **A remote MCP client** is asked through elicitation only when the function answers `true`. It is called with the call's parsed arguments and a context built by the meta's `remote.context(call)` (a fresh `runId`, `body: {}`). Answered `false`, the call runs without a question, even for a client that cannot elicit. A modern client's retry that carries the user's answer is not decided again.
- **The meta's `requiresApproval: true`** overrides the function: the tool asks every time, and the function is not called. `requiresApproval: false` on a tool with a function is refused at boot, as for `true`.

`McpRegistry.approvalRequired(caller, name, args)` answers the same question for a transport of your own. `execute` holds a remote call to the function's answer unless it is passed `approved: true`.

A route exposed with `fromApiRoute` takes `requiresApproval: true` or `false` only.

## After a reload

The question outlives the page that was watching when it was asked. The assistant message that ended `awaiting-input` keeps the open calls in `pending`, signatures and `path` included, so a page opened later (a reload, a second tab, another instance) can answer them without a live run to attach to.

Hand the thread to `useChat` as usual:

```tsx
// The app's route, server-side.
const initialMessages = await new ChatController().readThread(threadId);

// The page.
const chat = useChat("/chat", { threadId, initialMessages });
// chat.status === "awaiting-input", chat.pending holds the call,
// and chat.approve(call.toolCallId, true) answers it.
```

- `readThread` answers the messages typed by the controller's agent, in their JSON form (`AgentMessage<JsonToolShapes<AgentToolShapes<typeof agent>>>[]`, also spelled `ThreadMessage<typeof agent>[]`), which is what the route's `initialMessages` takes, so no cast is needed. A controller that picks its agent per request is typed by `A`, the agent it is declared with; declare the widest one. Like any typed message, it is not an untyped `AgentMessage[]`, and it does not fit a route whose agent has fewer tools; a controller whose agent is not known (`AgentController`) answers `AgentMessage<any>[]`.
- `useChat` starts with the calls that are still open in `initialMessages`, and `setMessages` takes them from the messages it is given, so a re-read thread also drops a question another tab answered. `openPending(messages)` (from `gemi/ai/client`) is the same read for code outside the hook.
- A call that has a result since (answered, refused by a later turn, closed as `interrupted`) is not handed back, and the turn that answers or refuses the calls takes them off the message.
- The signatures are bound to the turn's owner (`runOwner`). Anyone else holding the thread sees the question but cannot answer it.
- Two tabs answering the same call: the first wins. The second gets `invalid_tool_result`, its turn runs nothing, and the model is not called again.
- A stateless chat restored from the app's own storage has no stored copy: persist `pending` beside `messages` and `cursor` and pass it as `initialPending`.
- The thread store must keep the whole message, as it already must for `usage` and `outputTruncated`.

## Every held call and its state

`pendingCalls(messages)` (from `gemi/ai` or `gemi/ai/client`) lists every call the thread held for the client, open or settled, in the order they were made. Use it to render a thread's cards, or to decide on the server what comes next, without re-deriving it from the transcript.

```ts
import { pendingCalls } from "gemi/ai";

const messages = await new ChatController().readThread(threadId);
for (const call of pendingCalls(messages ?? [])) {
  // call.state: "open" | "answered" | "refused" | "superseded" | "rejected" | "closed"
  // call.messageId: the assistant message that asked; call.turn: its turn
  // call.settledBy: the user message of the turn that settled it
  // call.settledTurn: the turn that settled it
  // call.pending (open): the calls to answer; call.result (settled): the result
}
```

- `answered`: a question's or client tool's output came back, or an approval was approved (`result` is then the tool's own result, `ok` or `error`).
- `refused`: an approval the client refused.
- `superseded`: a later turn went on without answering it. Its result is `denied`/`refused`, and `settledBy` is the message that went on.
- `rejected`: a turn answered it and the server did not accept the answer (a bad or expired signature, a rewritten input, an output that failed the tool's schema). The call is refused, as before.
- `closed`: it ended another way, such as a stop or an interrupted run.
- `settledBy` is absent for a turn of answers alone, which adds no message. `settledTurn` is set either way: for answers alone it is the turn they carried on.
- An approval whose tool's sub-agent asked a question of its own is one entry, under the host tool's id, with the question's `kind` while it is open and once that answer settles it.
- An approved tool that runs as a background job is `answered` from the approval on; its `result` goes from `running` to the job's `ok` or `error`.
- In a stateless chat the history, `held` included, comes from the browser. Use `pendingCalls` there for display, and decide on the server from the server's own copy (`onToolResult`, the store).

The turn that settles a held call records this on its result, as `ToolResultPart.held` (`{ kind, state, messageId?, turn?, at }`), so the stored thread says it. Results stored before gemi set `held` are read from the transcript: an approval record says `answered` or `refused`, a result the tool produced (`ok`, `error`, `running`) says `answered`, and a refusal with no record says `superseded`, by the next user message. A question's or client tool's plain result from then is listed only when its tool is named in `kinds`:

```ts
pendingCalls(messages, { kinds: { askColour: "question", pickFile: "client" } });
```

## Related

- [MCP Server](./mcp.md): approval by elicitation for remote clients.
- [AI Tools That End the Run](./ai-tool-ends-run.md): `endsRun`, ending the run after a successful call.
- [AI Server Turns](./ai-server-turns.md): answering pending approvals from server code.
- [Mobile Clients](./mobile-clients.md): `approve` on iOS and Android.
