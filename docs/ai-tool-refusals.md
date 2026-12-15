# AI Tool Refusals

A tool that understood the call and says no returns (or throws) a `ToolRefusal`: a code your app defines and a message for the model. The model reads it as a refusal, not a crash, and the client and the store can tell the two apart.

```ts
import { AgentTool, ToolRefusal, s } from "gemi/ai";

export const startBuild = AgentTool.create({
  name: "startBuild",
  description: "Start building the rest of the site",
  inputSchema: s.object({}),
  execute: async (_, ctx) => {
    const project = await Project.find(ctx.context.projectId);
    if (!project.checkInAnswered) {
      return new ToolRefusal("not_at_checkin", "The check-in has to be answered first. Ask the user to pick a hero.");
    }
    return { started: true };
  },
});
```

Throwing it works the same, so code deep under the tool can refuse without threading a value back up:

```ts
if (!record) throw new ToolRefusal("not_found", `There is no record ${id}.`);
```

## The result

The call's `tool-result` is:

```ts
{
  type: "tool-result",
  toolCallId, name,
  status: "error",
  error: { code: "tool_refused", message: "The check-in has to be answered first. …", toolCallId, retryable: false },
  refusal: { code: "not_at_checkin" },
}
```

- **The model** reads `The tool refused this call, so it did not run. Making the same call again gets the same refusal: change what it names, or tell the user.` followed by `Refusal (not_at_checkin): <message>`.
- **The message is shown as written.** `ToolRefusal` is a `ToolError`, so the default `redactError` keeps its message, and it is not logged as a tool failure. An app's own `redactError` still sees it (`info.cause` is the refusal).
- **`Output` is unaffected.** A returned refusal is never an output: `toModel` and `endsRun` don't see one, and the tool's output type in the browser doesn't include it.
- **The code can be typed:** `new ToolRefusal<MyCode>("not_at_checkin", "…")`.
- **Through MCP.** A remote client's model reads the message of a native tool's refusal as an error result, and `route.mcp.remote.onCall` reports the call as `denied` for `refused`, with the code as `refusalReason`. A param binder may refuse a call the same way (see [MCP: a param binder that refuses the call](./mcp.md#a-param-binder-that-refuses-the-call)).
- **Plain objects keep working.** A tool returning `{ refused: { code, message } }` by hand still gets an ordinary `ok` result, exactly as before.

## Ending the run on a repeated refusal

A model that doesn't take no for an answer calls again, gets the same refusal, and can spend every step up to `maxSteps` on it. `endRunOnRepeatedRefusal` on the agent stops that: the same tool refusing with the same code again, in a later step of the same run, ends the run.

```ts
export const builder = Agent.create({
  name: "builder",
  tools: [startBuild, assignWork],
  // `true` ends the run with no closing text.
  endRunOnRepeatedRefusal: (refusal) =>
    refusal.code === "not_at_checkin"
      ? "I couldn't start the build yet: the check-in needs an answer first."
      : true,
});
```

| Answer | Effect |
|---|---|
| a non-empty string | ends the run, with that string as a closing assistant message |
| `true` or `""` | ends the run, with no closing message |
| `false`, `null` or `undefined` | carries on; asked again at the next repeat |

- **Off by default.** Without the option, refusals go back to the model as many times as it asks.
- **What counts as the same.** Same tool name and same refusal code, whatever the input, against a refusal from an *earlier step* of the run. Calls the model makes in parallel in one step were all asked before it read any refusal, so two alike in one step aren't a repeat; the model's next call with that tool and code is. Different codes, or the same code from different tools, don't count.
- **Several repeats in one step.** The function is asked about each distinct tool and code that repeated, in call order, until one answer ends the run. If every answer carries on, the run carries on.
- **Per run, and only the run's own steps.** The count lives in one run and starts from zero in every run: the next user message, and a turn resumed after an approval or a client tool's answer, start fresh. Calls that run when a turn is resumed (an approved call, or one re-entered with its answer) are not counted either: only the calls the model makes in the run's own steps are.
- **How it ends.** Once the step with the repeat has settled, with `finishReason: "stop"`. The closing text is streamed and stored like a reply, and no model call is made for it, as with a tool's [`endsRun`](./ai-tool-ends-run.md). A step that leaves a call pending still ends `awaiting-input`.
- **The function** gets a `RepeatedToolRefusal`: `name`, `code`, `message`, `toolCallId`, `input`, and the run's `context` (typed by `Agent.withContext<Ctx>()`). It may be async. One that throws is logged and ends the run with no closing text.

## Related

- [AI Tools That End the Run](./ai-tool-ends-run.md): `endsRun`, a successful call ending the run.
- [AI Tool Approvals](./ai-tool-approvals.md): a user refusing a call, and `rememberDenials`.
