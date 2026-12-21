# HTTP client extraction foundation

`extractHttpApi(ts, { file, exportName }, { cwd })` reads a router class or
instance through an in-memory TypeScript probe using that router's own
`CreateRPC` and its raw-output companion (which preserves status before body
projection). It never imports or executes application modules. The model is
internal, with no public CLI.

Routes are sorted by their exact RPC key before types are named. GET input is
query data; the other supported verbs carry body input. Path parameter syntax
is recorded separately from the declared `HttpRequest` params type, including
optional and catch-all segments. Declared key mismatches emit warnings when
params have a fixed set of keys. Empty
objects, default `Record<string, never>` and unknown request shapes normalize
to `none`; arbitrary `any` and nonempty inputs remain JSON/type shapes. Nested,
group and resource paths are resolved by `CreateRPC`, not duplicated here.
Agent and voice entries are excluded. `CreateFileRPC` file/stream routes are
explicitly deferred, as are uploads, authentication, built-in auth
routes and app-level stale-build enforcement.

The shared AI `TypeMapper` is reused without changing its output. This is not a
complete HTTP wire schema: Date and bigint currently become raw JSON with
location-specific warnings (Date needs a future ISO-8601 mapping; bigint needs
a serialization policy). A top-level void/undefined response is explicitly
`void`; a 204 response is also `void`, while a plain 200 JSON null response is
`null`. Response unions containing void/undefined are diagnosed and kept as raw
JSON. With older gemi installations the extractor uses the app's web RPC
types and warns when a top-level null could also mean a 204. A null-only
response then falls back to raw JSON, and nullable unions keep their web type.
When a web RPC route is missing from the raw-output map, the
extractor warns and keeps raw JSON. Routes that only throw or return typed
errors keep their `never` success type.
Tuples, recursive types and other unsupported shapes retain the mapper's warnings.
Unknown/any response types are deliberately raw JSON. The HTTP mapper retains
individual string, number and boolean literals as a `literal` value alongside the
primitive kind, including error status/kind, without changing AI generator
output. For a union of objects, one shared field must have distinct values
that are all strings or all booleans. Otherwise the extractor warns and keeps
raw JSON.
Renderers must honor these literal constraints. Type-name collisions
produce warnings; final namespace/function naming remains deferred. Typed errors
describe `CreateRPC`'s client error body, including its status, not the raw envelope.
`CreateRPC` itself erases some wire information (for example response headers,
success statuses and raw Response branches alongside typed data). This model
cannot recover that information or validate runtime serialization.

Run the focused and AI output regression tests from `packages/gemi`:

```sh
bun --bun x vitest run bin/http-client/extract.test.ts bin/ai-client/generate.test.ts
```

The internal renderers generate Swift and Kotlin objects, string enums and
unions tagged by a string or boolean. A raw JSON field uses `JSONValue` in
Swift and `JsonElement` in Kotlin. If a union variant has no named native
model, the whole union uses the raw JSON type.

The checked-in notes fixture covers a PATCH and a POST, including two typed
errors, a boolean-tagged response, and optional and nullable fields. Required
singleton fields have constructor defaults and are always encoded. The native
tests check the JSON on the wire, including explicit nulls and omitted optional
fields.

Pass a client name as the last argument to either internal renderer to emit a
client alongside the models. `httpCalls` in `calls.ts` decides what it holds, so
both platforms get the same names:

| Route | Swift | Kotlin |
| --- | --- | --- |
| `GET /notes`, an array | `api.notes.list(search: .init(page: 2))` | `api.notes.list(GETNotesInput(page = 2.0))` |
| `GET /notes/:id` | `api.notes.get(id: "42")` | `api.notes.get("42")` |
| `POST /notes` | `api.notes.create(.init(title: "Milk"))` | `api.notes.create(POSTNotesInput(null, "Milk"))` |
| `PUT /notes/:id` | `api.notes.update(id: "42", body)` | `api.notes.update("42", body)` |
| `PATCH /notes/:id` | `api.notes.patch(id: "42", body)` | `api.notes.patch("42", body)` |
| `DELETE /notes/:id` | `api.notes.delete(id: "42")` | `api.notes.delete("42")` |

A `GET` without a trailing parameter is `list` when it answers an array and `get`
otherwise. A function is named from its own route, so adding a route never renames
another function. Each static segment is a namespace. One that collides after
casing, or with a function name, is numbered with a warning: `/notes/list` is
`api.notes.list2`. Function names are reserved even where no such route exists.

A route needs static segments and at most one trailing required string `:param`.
Its input is an object, its response a JSON value, and each typed error declares
one HTTP status. Any other route is left out with a warning: other path shapes,
uploads, and empty (`void` or `null`) or raw responses. Models keep the
extractor's route-key names, and a Kotlin rejection adds `Exception` to the
generated error type.

Construct the client over a transport whose base URL includes `/api`:
`Api(client: GemiHTTPClient(baseURL: url))` in Swift, `Api(GemiHttpClient(url))` in
Kotlin. The Swift target stays internal while the public API for #1280 is being
designed. Both transports default to cookie-free sessions. To supply cookies or
customize networking, inject a configured URLSession or OkHttpClient.

Search values are strings, numbers, booleans and enums. A null is left out, keys are
sorted, and a whole number is written `2`, not `2.0`. A route reads them as strings,
as it does from the web client. A path parameter is sent as one path segment.
`send` accepts a POST, PUT or PATCH without a body, and refuses a GET or HEAD with
one before sending.

Swift callers can catch `GemiHTTPError` and read `httpStatus`, and Kotlin callers
can catch `GemiHttpException` and read `status`, for any server refusal. Kotlin
transport failures use `IOException`. A refusal that decodes as the route's typed
error, with the response's own status, is thrown as that type: `PATCHNotesIdError`
in Swift, and in Kotlin `PATCHNotesIdErrorException` with the decoded value in
`error`. Any other refusal keeps its HTTP status and body. Both native end-to-end
suites call the fixture handlers through the normal API dispatcher.

From `packages/gemi`, run
`bun --bun x vitest run bin/http-client/render.test.ts` to check both generated
files against the route. Set `GEMI_UPDATE_FIXTURES=1` to regenerate them.
