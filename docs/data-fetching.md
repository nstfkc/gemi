# Data Fetching

gemi ships a small set of typed hooks for talking to your API routes from the
client, plus a server-side facade for priming that data during SSR. Every hook is
fully type-safe: the endpoint path, its params, its search input, and its response
shape are all inferred from your API routes through the type augmentation `gemi/client`
ships. You never write a raw `fetch` or hand-annotate a response type.

All hooks and components below come from `gemi/client`:

```tsx
import { useQuery, usePost, useMutate } from "gemi/client";
```

> **Note:** Some app-level docs mention `useGet`. The real query hook is
> **`useQuery`** — that is what `gemi/client` exports. Use `useQuery` everywhere.

## Reading data: `useQuery`

`useQuery` reads a `GET` endpoint. The first argument is the endpoint path (typed
against your `GET:` routes); the optional second argument carries `params` and
`search`; the optional third argument is config.

```tsx
import { useQuery } from "gemi/client";

export default function Todos() {
  const { data } = useQuery("/todos");

  return (
    <ul>
      {data.map((todo) => (
        <li key={todo.id}>{todo.title}</li>
      ))}
    </ul>
  );
}
```

### Suspense (the default)

By default a query with no cached data **suspends** the route segment it renders
in: the component doesn't render until the data is there, so `data` is
non-nullable and there is no loading branch to write. Every route segment is
wrapped in a `Suspense` + error boundary by the router, and a view module can
export its own UI for both:

```tsx
// app/views/Todos.tsx
export default function Todos() {
  const { data } = useQuery("/todos"); // suspends until resolved
  return <ul>…</ul>;
}

// Shown while the segment's queries (or its chunk) load.
export function Loading() {
  return <TodosSkeleton />;
}

// Shown when a query throws — receives { error, resetErrorBoundary }.
export function Error({ error, resetErrorBoundary }) {
  return <button onClick={resetErrorBoundary}>Retry</button>;
}
```

Treat `Loading` as effectively required for any view whose queries can
suspend: without it the fallback is `null`, which on a streamed hard load
means a blank region until the segment's data arrives.

How it composes with the rest of the framework:

- **Initial page load streams.** The server sends the shell — layout chrome,
  every segment's `Loading` export in place — as soon as the route handlers
  finish, then resolves each query's api handler in-process and streams the
  finished segments (data included) into the document as they land. The page
  completes at the speed of the *slowest* query, not the sum: every query the
  first render pass reaches starts immediately and in parallel, wherever it
  sits in the tree. Crawlers are served the fully settled document instead,
  and a route can request that treatment for *everyone* — JS-disabled
  visitors included — with the `"no-stream"` middleware directive (see the
  middleware docs). `Query.prefetch` is **not required** for streaming — see
  "Avoiding server waterfalls" below for when it still earns its keep.
- **Hydration doesn't flash the fallback.** A production shell announces every
  chunk the current route's views will import with `<link rel="modulepreload">`,
  so the browser fetches the whole layout → view → component chain in parallel
  with the client entry. Without those hints it discovers them one `import()`
  at a time, and on a real network each boundary shows its `Loading` export in
  place of content the server already rendered — collapsing the page height and
  restoring it a round trip later. Client-side navigation announces the target
  route's chunks the same way, so a transition doesn't re-pay that chain either.
- **Navigation** — the router commits navigations inside a transition, so when
  the next page's queries suspend, the previous page stays on screen
  (`Link[data-pending]` / `useRouteTransition()` report it) until they resolve.
  Entering a freshly mounted layout commits the layout and shows the suspended
  leaf's `Loading` export instead.
- **Prefetching** — data that arrives any other way — `Query.prefetch` on the
  server, a `<Link prefetch>` route payload — lands in the same cache and wakes
  a suspended query immediately, without waiting on its own request.
- **Stale data never suspends.** A query with cached data always renders it and
  revalidates in the background (`staleTime` semantics are unchanged).
- **Variant changes don't re-suspend.** With `keepPreviousData` (the default),
  changing a query's `search` or `params` keeps the previous variant's rows
  rendered while the new one loads in the background — no fallback flash, no
  `startTransition` at the call site — and the pending window is reported as
  `loading: true` for pager UI. Set `keepPreviousData: false` to restore
  suspend-into-the-fallback on variant change (e.g. tab-like switches where
  stale rows would mislead). If the new variant's fetch *fails* during the
  window, the failure throws into the segment's error boundary as usual — the
  previous rows don't mask it.
- **Errors throw.** With suspense on, an HTTP failure throws a `QueryError`
  (with `status`, `body`, `path`) into the segment's error boundary instead of
  being returned. Resetting the boundary clears the stored errors and retries.

Opting out restores the `loading`/`error` flags — per query, with
`{ suspense: false }` (and `lazy: true` implies it):

```tsx
const { data, loading, error } = useQuery("/todos", {}, { suspense: false });

if (loading) return <p>Loading…</p>;
if (error) return <p>Something went wrong.</p>;
```

Use the opt-out when the loading state itself is UI you want to control inline,
or when the data legitimately may never exist (an anonymous visitor's
`/auth/me`). Pagination, search, and filters do **not** need it: a variant
change under suspense keeps the previous rows on screen and reports
`loading: true` (see "Variant changes don't re-suspend" above).

### Params and search

```tsx
const searchParams = useSearchParams();

const { data } = useQuery("/admin/content/translations", {
  search: {
    limit: searchParams.get("limit") || "25",
    page: searchParams.get("page"),
    query: searchParams.get("query") || "",
  },
});
```

- `params` fills dynamic URL segments (e.g. `/users/:id` → `{ params: { id } }`).
  If omitted, `useQuery` inherits the current route's params automatically.
- `search` becomes the query string. Each distinct search combination is cached
  and revalidated independently.
- When `params` or `search` change, the query runs again for the new inputs. The
  cache key is the resolved path plus the search with its keys sorted and
  `null`/`undefined` ones dropped, so the same inputs are one cache entry
  whatever object or key order they arrive in, and every component reading
  them shares it.

The `data` shape and the accepted `search` keys are both inferred from the endpoint,
so a typo in a param or a wrong field type is a compile error.

### Return shape

`useQuery` returns:

| field | description |
| --- | --- |
| `data` | The response body, typed from the endpoint. Non-nullable under suspense (the default); `undefined` until first load with `suspense: false` / `lazy: true`. |
| `loading` | `true` while a request is in flight. Under suspense (the default) a query never renders without data, so this is `false` in steady state — it flips to `true` during a variant change's pending window: with `keepPreviousData` on, changing `search`/`params` keeps the previous variant's rows rendered and reports the new variant's in-flight fetch here. This is the flag pager UI consumes. With `suspense: false` it is the plain in-flight flag, `true` from the first render until the first load settles. |
| `error` | Error record if the request failed, otherwise `null`. Under suspense a failure only *throws* (a `QueryError`, into the segment's error boundary) when there is no data to show for the requested variant — a background revalidation that fails while that variant's data is on screen keeps rendering the data and returns the `error` here instead. A variant change whose fetch fails still throws, even though the *previous* variant's rows are on screen during the pending window. With `suspense: false` it is always returned, never thrown. |
| `isReconnecting` | `true` while the query sits on an error its `retry` policy retries (no answer, a `timeout`, a `5xx`, …), through the retry's own request, until a retry succeeds or the retries run out. Always `false` under suspense. Use it for a "Reconnecting…" hint. |
| `refetch()` | Force a fresh fetch of the current variant. |
| `mutate(fn?)` | Optimistically update the cached data (see below), or refetch when called with no argument. |
| `trigger()` | Kick off the fetch for a `lazy` query. |
| `prefetch()` | Fetch once, eagerly, without subscribing to loading state (e.g. on hover). Joins the in-flight request a suspending read would otherwise start. |
| `version` | Timestamp that changes every time the cache receives data from the server, including a refetch that returns an identical payload and prefetched data adopted on navigation. |

> The exported `QueryResult<T>` type is the inferred **data** type for endpoint
> `T` (i.e. the type of `data`), not the whole hook return.

### Config (third argument)

```tsx
const { data } = useQuery("/feed", {}, {
  suspense: true,          // default; false restores the loading/error flags
  fallbackData: [],        // initial data before the first fetch
  keepPreviousData: true,  // keep the previous variant's data on screen while a new one loads (default true)
  refreshInterval: 5000,   // poll every 5s
  retry: 3,                // background retries of a failed query — suspense: false only
  retryDelay: (n) => 1000 * 2 ** (n - 1), // wait before retry n (default: 1s, 2s, 4s, capped at 30s, jittered)
  timeout: 10_000,         // abort a request with no answer after 10s; a retryable failure (default: none)
  revalidateOnFocus: false, // revalidate when the tab comes back to the foreground
  focusThrottleInterval: 5000, // minimum gap between two focus revalidations
  staleTime: 5000,         // how long cached data stays fresh (default 5000ms)
  lazy: false,             // when true, no fetch until trigger()/refetch(); implies suspense: false
  refetchUntil: (d) => (d.active ? 2000 : 0), // poll while it returns a delay (see below)
});
```

`keepPreviousData` governs what a variant change (a new `search`/`params`
combination) renders while the new variant loads. Under suspense it keeps the
previous variant's rows on screen and reports the window as `loading: true` —
no `startTransition` needed at the call site (see "Variant changes don't
re-suspend"). With `suspense: false` it substitutes the previous variant's
`data` while `loading` is `true` instead of handing you `undefined`. Either
way, set it to `false` to drop the previous data the moment the variant
changes.

`staleTime` controls when reading the cache triggers a background revalidation.
Once cached data is older than `staleTime`, the next component that mounts and
reads it kicks off a silent refetch. Raise it for data that rarely changes
(`staleTime: 60_000`) to stop it being re-requested on every navigation, or set
`staleTime: 0` to always revalidate. `Infinity` disables age-based revalidation
entirely — `mutate()` and `refetch()` still fetch, since those are explicit.

`revalidateOnFocus` refetches when the tab comes back to the foreground — the
user switching windows, returning from another tab, or unlocking the device.
It is off by default, and the refetch is always silent: what's on screen keeps
rendering (no `loading` flip, no fallback) until the new data lands.

Three things keep it from firing more than it should:

- **`staleTime`** — a quick tab-out-and-back costs nothing; only data older
  than its freshness window goes back to the wire.
- **A return actually has to have happened.** `focus` also fires for things
  that never left the page (dismissing an `alert` or a file picker, closing
  devtools), so a revalidation is only owed when the window lost focus or the
  tab was hidden first.
- **`focusThrottleInterval`** (default 5000ms) — the minimum gap between two
  focus revalidations of the same query. Clicking in and out of an embedded
  iframe (a payment form, a video) blurs and focuses the window every time, and
  the handler runs for *every* mounted query, so without this a dashboard under
  `staleTime: 0` would fire a request per query per click.

A `lazy` query only becomes eligible once something has explicitly fetched it —
`trigger()`, `refetch()` or `mutate()`. `prefetch()` deliberately does not
count: it is "fetch once" for data the user may never look at.

### Polling until something is done: `refetchUntil`

`refetchUntil(data, duration)` polls while it returns a delay in ms: once data
lands, the query refetches that long later and asks again; `0` stops.
`duration` is the delay it returned last (`0` at first), for backoff:

```tsx
const { data: job } = useQuery("/jobs/:jobId", { params }, {
  refetchUntil: (job) => (job.status === "running" ? 2000 : 0),
});

// Backoff: 1s, 2s, 4s, … capped at 30s.
useQuery("/exports/:id", { params }, {
  refetchUntil: (d, duration) =>
    d.ready ? 0 : Math.min(duration ? duration * 2 : 1000, 30_000),
});
```

The predicate is read from the current render after every commit, so it can
depend on props and state as well as the data. No mirror ref is needed:

```tsx
const { data: pictures } = useQuery("/pages/:pageId/pictures", { params }, {
  refetchUntil: (p) => (p.drawing.length > 0 || post.building ? 2000 : 0),
});
```

- When the state it reads makes it return a delay again, a stopped poll
  restarts; when it returns `0`, a pending poll is cancelled.
- A re-render with the same data keeps a pending poll's timer, so frequent
  renders never push the next refetch back.
- Nothing is scheduled while the poll's refetch is on the wire, while the query
  is loading or failed, or while a [`live`](./broadcasting.md) channel is open.

Since it runs on every render of the component, keep it pure and cheap.

### Failed queries and retries

With `suspense: false` a failed query returns its `error` and may retry in the
background. Under suspense the error throws into the segment's error boundary
instead, and resetting the boundary is the retry.

Only failures another attempt might fix are retried: no answer at all (offline,
a dropped connection), `408`, `429` and any `5xx`. Every other `4xx` — `400`,
`401`, `403`, `404`, `410`, `422`, … — is returned once and never retried,
because sending the same request again gets the same answer. That is what lets
`useUser()` sit on a public page: the anonymous visitor's `401` from
`/auth/me` is one request, not a poll.

- **`retry`** (default `3`) — how many times in a row a retryable failure is
  retried. `false` or `0` turns retries off, `true` removes the cap, and a
  function `(failureCount, error) => boolean` decides alone, so it can also
  retry a status the default never does. `failureCount` is 1 after the first
  failure.
- **`retryDelay`** — the wait before each retry, in ms, or
  `(failureCount, error) => ms`. The default backs off exponentially with
  jitter: each wait is a random point in the upper half of the step — 0.5–1s,
  1–2s, 2–4s, … capped at 30s — so tabs that failed together (a server blip
  hits every open tab at once) do not all retry in the same instant. A
  `retryDelay` you set is used exactly, without jitter.
- **`Retry-After`** — when the failed response carries one (a `429` or `503`),
  the retry waits exactly that long, whatever `retryDelay` says. It is also on
  the error, in ms, as `error.retryAfter`. The retry still counts toward
  `retry`.

`error` is a `QueryError` (`status`, `body`, `retryAfter`) when the server
answered, including with a non-JSON error page (`body` is then `null`), and the
browser's `TypeError` when it did not. `isRetryableQueryError(error)` from
`gemi/client` is the default's test, for building your own `retry`:

```tsx
import { isRetryableQueryError, QueryError } from "gemi/client";

useQuery("/jobs/:id", { params: { id } }, {
  suspense: false,
  // A job that doesn't exist *yet* 404s: keep looking for a while.
  retry: (n, error) =>
    (error instanceof QueryError && error.status === 404 && n < 10) ||
    (isRetryableQueryError(error) && n <= 3),
  retryDelay: 2000,
});
```

**`timeout`** (unset by default) is how long a request may wait for its
answer, headers and body, in ms. On a weak network a request can hang with no
answer at all, and without a timeout it never fails, so `retry` never runs.
Past the timeout the request is aborted and fails with a `RequestTimeoutError`
(`name: "TimeoutError"`, `url`, `timeout`), which counts as a network failure:
`isRetryableQueryError` is `true` for it and `retry` retries it. When several
mounted readers of the same query and `search` set a timeout, the smallest
applies, also to a request already on the wire (counted from when that reader
renders); a reader without one never removes another's. `isReconnecting`
reports the retries:

```tsx
const { data, isReconnecting } = useQuery("/inbox", {}, {
  suspense: false,
  timeout: 8_000,
  retry: true,
});
// {isReconnecting && <p>Reconnecting…</p>}
```

A run of retries ends at the first success. Unmounting every reader of the
query cancels a pending retry. When the browser comes back `online`, a query
whose last failure its policy would retry is fetched again, silently, with a
fresh run of retries. `revalidateOnFocus` and `refetch()` fetch a failed query
like any other.

### Abandoned requests are aborted

When the last mounted reader of a variant lets go of it — its `search` or
`params` changed again before the answer landed, or the component unmounted —
the request still on the wire is aborted. The abort is not a failure: no
`error` is stored, the retry policy never sees it, whatever data was cached
stays, and the variant simply fetches again the next time something reads it.
A variant another component still renders is never aborted, and neither is a
request nobody had mounted yet (a hover `prefetch()`).

The server sees the disconnect on `req.signal`, so a slow handler can stop:

```ts
// app/http/controllers/SuggestionController.ts
async next(req: HttpRequest) {
  const res = await fetch(MODEL_URL, { method: "POST", body, signal: req.signal });
  return await res.json();
}
```

### App-wide defaults: `queryConfig`

Set defaults for every `useQuery` once, where the roots are created. A call
site's config still wins:

```ts
const queryConfig = { staleTime: 30_000, retry: 2, revalidateOnFocus: true };

// app/config/route.ts — the server render
view: { rootRouter: RootViewRouter, root: createRoot(RootLayout, { queryConfig }) },

// app/client.tsx — the browser
init(RootLayout, { queryConfig });
```

Pass the same value to both, so the server render and hydration agree.

Accepted keys: `suspense`, `staleTime`, `keepPreviousData`, `retry`,
`retryDelay`, `timeout`, `mutationTimeout` (the default `timeout` of
mutations), `onMutationError` (see
[One handler for every failed mutation](#one-handler-for-every-failed-mutation-onmutationerror)),
`refreshInterval`, `revalidateOnFocus`, `focusThrottleInterval`
(and the deprecated `retryIntervalOnError`). `lazy`, `fallbackData` and
`refetchUntil` are call-site only. `useUser()` ignores these and reads
`queryConfig.user` instead — see Authentication.

### Optimistic updates with `mutate`

The `mutate` returned by `useQuery` has two forms:

```tsx
const { data, mutate } = useQuery("/todos");

// 1. Optimistically REPLACE the cached data with what the callback returns,
//    then refetch from the server in the background.
mutate((todos) => [...todos, { id: "tmp", title: "New" }]); // append an item
mutate((todos) => todos.filter((t) => t.id !== id));        // remove an item
mutate((todos) => todos.map((t) => (t.id === id ? next : t))); // update an item

// 2. Refetch from the server (no optimistic update) by calling with no args.
mutate();
```

The callback's return value **replaces** the cached value — it is not merged or
appended, so you return the full next value (spread the existing data yourself when
you want to keep it). It must keep the same shape as the current data: return an
object when the data is an object, an array when it's an array. After the optimistic
write, `mutate` always refetches so the cache reconciles with the server.

Passed straight to an event handler — `onClick={mutate}` — `mutate` receives the
event, not data. An event is ignored and the call is a plain refetch, the same as
`mutate()`. Prefer `refetch` for that, which says what it does.

`mutate(fn)` on a query whose data hasn't loaded yet (including a `lazy` query) has
nothing to update optimistically, so it falls through to a refetch rather than doing
nothing.

To update a query from **outside** the component that owns it, use `useMutate`.

## Several queries at once: `useMultipleQuery`

A component that reads more than one query uses `useMultipleQuery` instead of
several `useQuery` calls. Each key takes the arguments `useQuery` takes, as a
tuple `[path, options?, config?]`:

```tsx
import { useMultipleQuery } from "gemi/client";

function ProductPage({ categoryId }: { categoryId: number }) {
  const { data, loading, error, mutate, refetch } = useMultipleQuery({
    products: ["/products", { search: { sort: "price" } }],
    category: ["/categories/:categoryId", { params: { categoryId } }],
    stock: ["/stock", {}, { refetchUntil: (s) => (s.syncing ? 2000 : 0) }],
  });

  data.products; // typed from GET /products
  data.category; // typed from GET /categories/:categoryId
}
```

Why not n `useQuery` calls: a suspending `useQuery` throws before the next one
runs, so n of them fetch **one after the other** and render about 2n + 1 times. With
`suspense: false` they fetch in parallel but render once per answer. `useMultipleQuery`
sends every request in the same render and commits all keys together:

| n queries | `useQuery` × n | `useMultipleQuery` |
|---|---|---|
| suspense (default) | 2n + 1 renders, requests in sequence | 3 renders, requests in parallel |
| `suspense: false` | n + 1 renders | 2 renders |

(3 under suspense is what a single `useQuery` takes too: the suspended attempt,
React's prerender of the suspended tree, and the commit.)

What it returns:

| Field | Value |
|---|---|
| `data` | `{ [key]: data }`, each typed from its route. Non-nullable for a key that suspends, `T \| undefined` for one that doesn't. |
| `loading` | `true` while at least one key is loading (including a key whose `params`/`search` changed and is loading behind its previous data). |
| `loadingByKey` | `{ [key]: boolean }`, each key's own loading flag: show one key's spinner apart from the others without a second hook. |
| `error` | `{ [key]: error \| null }`. Under suspense a key's error throws to the error boundary instead, as with `useQuery`. |
| `mutate` | `{ [key]: mutate }`, `useQuery`'s `mutate` for that key. |
| `refetch` | `{ [key]: () => void }`. |

How it behaves:

- **Same cache as `useQuery`.** A key and a `useQuery` of the same path, params and
  search share one request and one cached value, and `mutate`, `useMutate`,
  `updates` and `useSetQueryData` reach both.
- **Under suspense** every key without data starts its request in the render, and
  the component suspends once until all of them answered (or one failed: its error
  goes to the boundary).
- **With `suspense: false`** the answers of keys loading for the first time are
  held back until every such key answered, then all of them commit together. After
  that, each key's updates (a `mutate`, a revalidation, a poll) render as they land.
  Their requests start in the render too, never waiting for the commit: next to
  suspending keys they go out in the same round.
- **Mixing suspending and non-suspending reads** (one key on a spinner, the rest
  behind the segment's `Loading`): either one call with per-key `suspense`, or two
  hooks with the **`suspense: false` hook first**. A suspending hook throws before
  the next hook runs, so a non-suspending hook after it only starts once the
  suspending reads answered: two request rounds on a cold load.
- **Config:** a key's third element is its `useQuery` config; a second argument
  applies config to every key (`useMultipleQuery(queries, { suspense: false })`).
  Resolution is key config → second argument → app `queryConfig` → defaults.
  `lazy` is not accepted: a query fetched on `trigger()` doesn't load with the
  others, so give it its own `useQuery`.
- **Changing args:** when a key's `params` or `search` change, only that key
  refetches. With `keepPreviousData` (the default) it keeps showing its previous
  data meanwhile, with `loading: true`. Keys can be added or removed between
  renders.
- **SSR:** prefetched data (`Query.prefetch`) is read per key exactly like
  `useQuery`; a suspense key without it logs the same missing-prefetch warning. On a
  streaming render a `suspense: false` key without prefetched data starts its
  request in the request's store (as does a `suspense: false` `useQuery`) and
  renders loading; its answer streams into the client cache, so the browser
  doesn't fetch it again.
- **A query that depends on another's answer** can't be a key of the same call:
  every key is read in the same render. Read it in a child component that gets the
  first answer as a prop, or in its own `useQuery`.

## Paged lists: `useInfiniteQuery`

A "load more" list — pages appended as the user scrolls — is `useInfiniteQuery`.
Its pages live in the same query cache as everything else: page 1 is a plain
`useQuery` for the path and `search` you pass, and every further page is the same
path with the page cursor added to the search, cached as its own variant.

```tsx
import { useInfiniteQuery } from "gemi/client";

const PAGE_SIZE = 48;

function Products({ orgId, query }: { orgId: string; query: string }) {
  const { items, hasMore, fetchNextPage, isFetchingNextPage, loading } =
    useInfiniteQuery(
      "/app/:orgId/products",
      { params: { orgId }, search: { query: query || null } },
      {
        getNextPage: (lastPage, pages) =>
          lastPage.length === PAGE_SIZE ? pages.length + 1 : null,
        getKey: (product) => product.publicId,
      },
    );

  return (
    <>
      <Grid products={items} dimmed={loading} />
      {hasMore && (
        <button onClick={fetchNextPage} disabled={isFetchingNextPage}>
          Load more
        </button>
      )}
    </>
  );
}
```

The third argument takes:

| option | description |
| --- | --- |
| `getNextPage(lastPage, pages)` | Required. The next page's cursor — a page number or a string cursor — or `null`/`undefined`/`false` when there is none. `hasMore` is whether it returned one. |
| `pageParam` | The search key the cursor is sent under. Default `"page"`. |
| `getItems(page)` | A page's rows, for a page that is an object (`(page) => page.rows`). Defaults to the page itself when it is an array. |
| `getKey(item)` | An item's identity. With it, a row that shifts across a page boundary — something was created or deleted between two offset-based fetches — is shown once, at its first position. |
| everything else | `useQuery`'s config (`suspense`, `staleTime`, `keepPreviousData`, `revalidateOnFocus`, …), applied to page 1. |

It returns `pages` (every loaded page, in order), `items` (the pages' rows,
flattened and de-duplicated), `hasMore`, `fetchNextPage()`, `isFetchingNextPage`,
`loading` and `error` (page 1's, as `useQuery` reports them, or the failed next
page's), and `refetch()` (every loaded page).

What that buys:

- **Page 1 behaves exactly like `useQuery`.** It suspends, it renders from a
  `Query.prefetch` of the same path and `search` during SSR, and a `search`/`params`
  change keeps the previous rows on screen under `keepPreviousData`. The first page
  is requested **without** the page param, so `Query.prefetch("/app/:orgId/products",
  { params, search: { query } })` in the view handler is all SSR needs. Later pages
  are only ever loaded in the browser.
- **A new `params` or `search` starts over from page 1.** The pages already loaded
  for the old search stay cached, but the list asks for one page again rather than
  resuming a page count whose earlier pages belong to another filter.
- **Later pages load in the background** — they never suspend. `fetchNextPage()` is a
  no-op while one is loading or when there is none, and retries a page that failed.
- **Every page is an ordinary cache variant**, so `useMutate`'s search predicate (below)
  updates and refetches all of them at once.

On the server, read the page with [`paginate`](./orm.md#paginate), which turns the raw
`?page=`/`?limit=` into integers that are always safe to bind — a `?page=1e300` cannot
overflow the query's `OFFSET`:

```ts
import { paginate } from "gemi/orm";

async list(req: HttpRequest) {
  const { take, skip } = paginate(
    { page: req.search.get("page"), perPage: req.search.get("limit") },
    { perPage: 48, maxPerPage: 100 },
  );
  return await Product.findMany({ take, skip, orderBy: { createdAt: "desc" } });
}
```

## Reusing endpoints on the server: the `Query` facade

The `Query` facade (`gemi/facades`) runs one of your API route handlers **on the
server**, so you can reuse an endpoint's logic inside a view or layout handler
([Views and Layouts](./views-and-layouts.md)) instead of duplicating it. It returns
the handler's result for you to use directly, and stores it so the matching client
`useQuery` starts with the data already in cache — no loading flash.

```typescript
import { Query } from "gemi/facades";

"/dashboard": this.view("Dashboard", async () => {
  // Reuse the `/todos` API handler here and use its result as view props.
  // The same data is cached for the client's useQuery("/todos").
  const todos = await Query.instant("/todos");

  return { todos };
}),
```

- `Query.instant(path, options?)` runs the endpoint, **waits for it**, and returns
  the data — use its return value in the handler. The response cannot start until
  it resolves, so its data is always part of the first paint. It also stores the
  result for the client.
- `Query.prefetch(path, options?)` starts the endpoint immediately — in parallel
  with the handlers and every other prefetch — without blocking the response on
  it. If it resolves before the render needs it, the data ships in the document
  payload; otherwise it streams in behind the shell.

### Data the handler already has: `Query.prefill`

`Query.instant` and `Query.prefetch` run the route's handler. When the view
handler has already resolved the data itself, for example an app that renders a
page from a declarative description and runs each declared query under its own
access rules, `Query.prefill(path, options, data)` hands it to the page under
the query's key, and the route is not run:

```typescript
import { Query } from "gemi/facades";

"/:collection": this.view("Collection", async (req) => {
  const { collection } = req.params;
  const search = { sort: "title", limit: 10 };
  // Resolved here, as this request's user.
  const records = await listRecords(collection, search);

  Query.prefill("/records/:collection", { params: { collection }, search }, records);
  return {};
}),
```

```tsx
// Same key, same cache entry: rendered on the server, hydrated, no request.
const { data: records } = useQuery("/records/:collection", {
  params: { collection },
  search: { limit: 10, sort: "title" },
});
```

- The key is the path with its `params` applied, plus the `search`. Search keys
  are sorted and `null`/`undefined` ones dropped on both sides, so the order
  they are written in does not matter.
- `data` is typed as the route's answer. The route still has to exist: it is
  what the client calls when the query refetches, when it is invalidated, and
  when its `params` or `search` change to a key that was not prefilled.
- The data lives in the request it was prefilled in, and nowhere else: another
  request never sees it. Check access before you prefill, as the route does for
  its own answer.
- The first registration of a key wins. A key already prefetched or prefilled
  in the request is left as it is.
- Like `Query.prefetch`, it cannot be called from an API request.

#### Avoiding server waterfalls

`Query.prefetch` is a performance tool, not a requirement. The streaming render
starts every query it can *reach* in its first pass — a `useQuery` in the page
component, or ten components deep, all start immediately and in parallel. The
render can't reach a query in two cases, and those are where a prefetch turns a
sequential waterfall back into a parallel fetch:

1. **Nested under another suspending query.** A layout's query suspends its
   children, so a child's query is only discovered — and only *started* — once
   the layout resolves. Prefetching the child's query starts it at request time
   instead.
2. **Conditionally rendered on fetched data.** `{data.hasReports && <Reports />}`
   can't be seen until `data` arrives.

You don't have to spot these yourself: in dev, a query that started late logs a
hint once it resolves, with the delay it paid and the payload size. But
"discovered late" does not automatically mean "should be prefetched" — weigh
the hint against two things:

- **Priming still costs bandwidth on client navigation.** The navigation
  payload streams (the envelope commits at handler speed, so priming no longer
  *delays* anything), but every prefetched query is still re-run and streamed
  into every navigation payload for the route — including navigations where
  the client already holds the data and would have served it from cache.
  Prime small reads; leave a heavy collection to `useQuery`'s
  cache-then-revalidate. The hint reports the resolved size so you can judge
  the trade directly.
- **The query may not belong on the route at all.** A query behind a closed
  popover or hidden tab that mounts unconditionally runs on every page load —
  the fix is `{ lazy: true }` + `trigger()` when it opens, not an earlier
  fetch of data nobody sees.

A handler that deliberately primes nothing can declare it with
`Query.noPrefetch()`, which silences the hints for that route. (A query whose
*params* depend on another query's *result* is inherently sequential — compose
the two in one api handler instead.)

Both take the same `{ params, search }` options as `useQuery`, and the stored data
is matched to the client query by path + search key. The stored data is adopted on
every client-side navigation, not just the initial server render, so a layout that
prefetches its endpoints keeps serving them from the payload without the browser
re-requesting them over `/api`. Data currently being fetched — including the
refetch behind an optimistic `mutate()` — is left alone rather than overwritten.

> **Gotcha:** The `Query` facade can only be used from a **view/page request**, not
> from an API request — calling it during an API request throws.

A prefetch belongs to the handler that queues it, so a prefetch in a layout handler
runs when the client enters that layout and not on every navigation inside it — see
[layout handlers do not re-run on every
navigation](./views-and-layouts.md#layout-handlers-do-not-re-run-on-every-navigation).
Prefetch from the view handler when a route needs the data fetched every time it is
navigated to.

## Writing data: mutations

For `POST`/`PUT`/`PATCH`/`DELETE`, the [`Form`](./forms.md) component is the
recommended way to send mutations — it wires up inputs, CSRF, and validation-error
display for you. When you need to trigger a mutation imperatively (outside a form), use
the typed hooks `usePost`, `usePut`, `usePatch`, `useDelete`, and `useUpload`.

```tsx
import { usePost } from "gemi/client";

function CreateTodo() {
  const { trigger, loading, error, data } = usePost("/todos");

  async function onClick() {
    await trigger({ title: "Buy milk" });
  }

  return (
    <button onClick={onClick} disabled={loading}>
      Add
    </button>
  );
}
```

These hooks return:

| field | description |
| --- | --- |
| `trigger(input?, call?)` | Fire the request. `input` may be a typed JSON body or a `FormData`; `call` is `{ params?, onSuccess?, onError? }` for this call alone (see [Route params per call](#route-params-per-call) and [Several requests at once](#several-requests-at-once-concurrency)). Resolves to the response body, or `undefined` when there is none (see below). A failed request does not reject. |
| `trigger.formData(fd)` | Convenience for submitting a `FormData`. |
| `data` | The response body after success. |
| `error` | A `MutationError` on failure (see below). |
| `loading` | `true` while in flight. |
| `pending` | How many requests from this hook are on the wire. |
| `cancel()` | Abort the in-flight request (every one in flight, in parallel mode). |
| `formData` | A mutable `FormData` accumulator used when `trigger()` is called with no input. |

Options mirror the query hooks — `{ params, search }` in the second argument (e.g.
`usePatch("/todos/:id", { params: { id } })`), and a config object (`onSuccess`,
`onError`, `onCanceled`, `autoInvalidate`, `concurrency`, `updates`, `invalidates`, `timeout`) in the third.
`timeout` (ms, default `queryConfig.mutationTimeout`, otherwise none) aborts a
request with no answer in time; `onError` and `error` get a
`RequestTimeoutError`. A mutation is never sent again on its own. `<Form>`
takes the same `timeout` prop.
`updates` writes the answer into other queries without a refetch; see
[Writing a mutation's answer into a query](#writing-a-mutations-answer-into-a-query-updates).

### Route params per call

The hook's `params` are fixed when it is created. When the item is picked at
click time, such as a button on each row of a list, pass the params to `trigger`
instead:

```tsx
import { usePost } from "gemi/client";

function ProductList({ storeId, products }) {
  const { trigger } = usePost(
    "/stores/:storeId/products/:productId/pictures",
    { params: { storeId } },
    { concurrency: "parallel", invalidates: ["/products/:productId"] },
  );

  return products.map((product) => (
    <button
      key={product.id}
      onClick={() => trigger({ prompt: "on a table" }, { params: { productId: product.id } })}
    >
      Draw a picture of {product.name}
    </button>
  ));
}
```

- The call's `params` are merged over the hook's, which are merged over the
  current route's: the call wins, and the params it doesn't name come from the
  hook. They apply to that call only; the next call starts from the hook's again.
- They are typed from the route: only its param names compile.
- They also fill `:param` segments in that call's `invalidates` keys and
  `updates` paths, so the queries refreshed are the ones for the item the call
  was about.
- `loading`, `error` and `data` are still per hook. Use `concurrency: "parallel"`
  when calls for different items may overlap, so each one resolves its own
  answer; in the default latest-wins mode a newer call for another item
  supersedes the older one.
- `useUpload`'s `trigger(file, { params })` takes them too.

### What `trigger` resolves to

`trigger` returns `Promise<T | undefined>`. It resolves to the response body on a
2xx, and to `undefined` when there is no body to hand back:

- a non-2xx response or a network failure — reported through `onError` and
  `error`, exactly as before;
- a `cancel()`;
- a request superseded by a newer `trigger` from the same hook.

`useMutation` and `useUpload` declare that type. `usePost`, `usePut`, `usePatch` and `useDelete`
declare `Promise<T>`, with `T` the route's answer, so TypeScript doesn't force the check on them;
their `trigger` still resolves `undefined` in the cases above.

A failed request does not reject, so `onClick={() => trigger()}` and `<Form>` never produce an
unhandled rejection. Narrow the result before reading from it:

```tsx
const { trigger } = usePost("/todos");

async function onClick() {
  const todo = await trigger({ title: "Buy milk" });
  if (!todo) return; // failed, cancelled or superseded; `onError` has the error
  console.log("created", todo.id);
}
```

`useUpload`'s `trigger` follows the same contract.

### Several requests at once: `concurrency`

By default a mutation hook is **latest-wins**: when a `trigger` starts while
another is in flight, the older one's answer is dropped. Its `onSuccess` and
`onError` don't run, it writes no `data` or `error`, and its `trigger` resolves
`undefined`. That is right for a form or an edit, where the newer submit
replaces the older one. The older request is not aborted, only ignored.

When the requests are independent jobs, such as two pictures drawn on two
different nodes, pass `concurrency: "parallel"`. Every call then stands on its
own:

```tsx
import { usePost } from "gemi/client";

function DrawButton({ pageId, path, prompt, onDrawn, onFailed }) {
  const { trigger, pending } = usePost(
    "/pages/:pageId/images",
    { params: { pageId } },
    { concurrency: "parallel" },
  );

  return (
    <button
      onClick={() =>
        trigger(
          { path, prompt },
          {
            onSuccess: (page) => onDrawn(path, page),
            onError: (error) => onFailed(path, error),
          },
        )
      }
    >
      Draw {pending > 0 ? `(${pending} drawing)` : ""}
    </button>
  );
}
```

| | `"latest"` (default) | `"parallel"` |
| --- | --- | --- |
| `trigger`'s promise | the body for the newest call; `undefined` for a superseded one | each call's own body, or `undefined` when it failed or was cancelled |
| hook `onSuccess`/`onError` | the newest call only | every call |
| per-call `trigger(input, { onSuccess, onError })` | the newest call only, after the hook's | every call, after the hook's |
| `loading` | the newest call is in flight | any call is in flight (`pending > 0`) |
| `data` | the newest call's body | the body of the last call to succeed |
| `error` | the newest call's error, cleared when a new call starts | the outcome of the last call to settle: a failure sets it, a success clears it, and starting a call leaves it alone |
| `cancel()` | aborts the newest call | aborts every call in flight; `onCanceled` runs once |

In parallel mode the hook-level `data` and `error` are a summary, not a record
of each job: with two calls in flight, a success on one clears the other's
error. Read each call's outcome from its own callbacks or its promise.

No mode aborts a request because a newer one started. Unlike an abandoned
`useQuery` fetch (see [Abandoned requests are aborted](#abandoned-requests-are-aborted)),
a mutation is a write the user asked for, so only `cancel()` stops it.

### Errors

`onError` receives, and `error` holds, a `MutationError`: the `error` field of the
response body with the response's `status`, or the `Error` the browser raised. Every
refusal is an object with a `kind`, its `message` and its `status`:

| what happened | value | guard |
| --- | --- | --- |
| A `ValidationError` (400) | `{ kind: "validation_error", messages, status }`, keyed by field | `isValidationError` |
| A form-level error: an app's own `RequestBreakerError`, or any 4xx with a message and no kind | `{ kind: "form_error", message, status }` | `isFormError` |
| No signed-in user, `AuthenticationError` (401) | `{ kind: "authentication", message, status: 401 }` | `isAuthenticationError` |
| `AuthorizationError` (401) | `{ kind: "authorization", message, status: 401 }` | `isPermissionError` |
| `InsufficientPermissionsError` or a policy denial (403) | `{ kind: "permission", message, status: 403 }` | `isPermissionError` |
| A missing or stale CSRF token (403) | `{ kind: "csrf", message, status: 403 }` | `isCsrfError` |
| A missing record, file or route (404) | `{ kind: "not_found", message, status: 404 }` | `isNotFoundError` |
| `RateLimitMiddleware` or `RateLimiter.enforce` refused it (429) | `{ kind: "rate_limit", message, status: 429, retryAfter? }` (`retryAfter` in ms) | `isRateLimitError` |
| The server failed (500; under `gemi dev` the message is the exception's) | `{ kind: "server_error", message, status: 500 }` | `isServerError` |
| A failed `useUpload` whose body was not JSON | `{ kind: "server_error", message, status }` | `isServerError` |
| The answer was not JSON (a proxy's error page) | a `SyntaxError` | `isServerError` |
| No answer at all: offline, DNS, CORS | a `TypeError` | `isNetworkError` |

```tsx
import { usePost, isPermissionError, isValidationError } from "gemi/client";

const { trigger, error } = usePost("/todos", {}, {
  onError(error) {
    // Matches `new AuthorizationError("You can't add todos here")` too.
    if (isPermissionError(error)) toast(error.message);
  },
});

const titleErrors = isValidationError(error) ? error.messages.title : [];
```

`mutationErrorKind(error)` answers which guard matches — `"validation"`, `"form"`,
`"authentication"`, `"permission"`, `"csrf"`, `"not_found"`, `"rate_limit"`,
`"server"`, `"network"` or `"unknown"` — for a `switch` over all of them.

#### Messages to show: `error.list()` and `error.field(name)`

Every error the hooks hand over (`error`, and the value `onError` receives, on
`useMutation` and its shorthands, `useUpload` and `<Form onError>`) carries two
helpers, so you don't flatten `messages` by hand:

```tsx
const { trigger, error } = usePost("/todos", {}, {
  onError(error) {
    toast(error.list("Could not add the todo.")[0]);
  },
});

const titleErrors = error?.field("title") ?? []; // ["Required"]
```

- `error.list(fallback?)` is the failure in words, as a list that is never empty: a
  validation error's messages, every field's in the order the server sent them; the
  `message` of any other error the server meant for a person (a form error, a refusal,
  a route's typed error with a `message`); otherwise `[fallback]`. A server error (its
  message is the exception's under `gemi dev`), an answer that was not JSON and no
  answer at all give the fallback. `fallback` defaults to
  `"Something went wrong. Try again."`.
- `error.field(name)` is a validation error's messages for one field, and `[]` for
  any other field or error.

The helpers are non-enumerable, so `toEqual`, a spread and `JSON.stringify` see the
same object as before. The type is `WithMutationErrorHelpers<MutationError | E>`;
`MutationError` itself has no helpers, so a value you build by hand still fits it. A
route's typed error whose body has a `list` or `field` key keeps its own value under
that key, without the helper.

The code behind the helpers is not in your entry chunk: it loads when the first
mutation hook on the page mounts, and a request that fails before it has arrived
waits for it (one small chunk, normally there long before any answer). If it cannot
be loaded, usually after a deploy, the error is handed over without the helpers;
`init`'s chunk-load recovery reloads the page as for any other chunk.

`mutationErrorList(error, fallback?)` and `mutationErrorField(error, name)` do the
same for any value: an error you kept, or a `useQuery` `QueryError`, whose body they
read.

```tsx
import { mutationErrorList, useQuery } from "gemi/client";

const { error } = useQuery("/todos", {}, { suspense: false });
if (error) return <p>{mutationErrorList(error, "Could not load your todos.")[0]}</p>;
```

The guards read `kind`, so a refusal thrown with a message of its own is classified
like the default one. A server older than 0.85 sent most refusals as a bare string;
the client wraps those into the same object, using the response's status, so a new
client works against an old server during a rolling deploy. A cancelled request is
not an error: `onCanceled` runs and `error` stays `null`.

#### One handler for every failed mutation: `onMutationError`

A mutation that fails with no `onError` shows the user nothing for most failures:
`<ValidationErrors>` and `<FormError>` render theirs, but a 500, a refusal or a lost
connection only ends the spinner. `queryConfig.onMutationError` catches those in one
place, for every `<Form>`, `useMutation` (and its shorthands) and `useUpload`:

```tsx
// app/client.tsx
init(RootLayout, {
  queryConfig: {
    onMutationError(error, { method, path }) {
      toast(error.list("That didn't work. Try again.")[0]);
    },
  },
});
```

- It runs only when the call has no `onError`: not on the hook or the `<Form>`, nor
  on that `trigger`. A call with one keeps full control. A component that shows the
  hook's `error` itself passes `onError: () => {}` to opt out.
- `error` is what `onError` would have got, `error.list()` included. `path` is the
  request's path without `/api`, with its params and search.
- Not for a `validation_error` or a `form_error`, also outside a `<Form>`: read those
  from the hook's `error`.
- Not for a cancelled or superseded request, nor for an `onSuccess` that throws: the
  save went through.
- With [`onAuthenticationError`](./authentication.md#a-session-that-ends-while-the-page-is-open)
  set, an `authentication` refusal goes there. It comes here only when that hook does
  not act on it (the session turned out to be alive, or the page is the sign-in page),
  after its check of about a second.
- gemi's own `useSignIn`, `useSignOut` and the other auth hooks are mutations too, and
  have no `onError`.
- It never runs on the server, so `init` is enough; `createRoot` does not need it.

#### A route's own typed errors

A handler that answers `HttpResponse.error(status, body)` or `httpError(status, body)`
(see [Controllers → Typed errors](./controllers.md#typed-errors-httpresponseerror))
adds `body` to its route's error type: `onError` and `error` are `MutationError | E`,
where `E` is each `body` with `status` added. `<Form onError>` and `useUpload` get the
same type. Narrow it by its `kind`, or by status with `isHttpError`:

```tsx
import { usePost, isHttpError } from "gemi/client";

const { trigger } = usePost("/shared-lists/:id/import", {}, {
  onSuccess(result) {
    navigate(`/catalogs/${result.catalogId}`); // no `Response` in the type
  },
  onError(error) {
    if (isHttpError(error, 410)) toast(error.message); // error.kind is "gone"
    // or: if (!(error instanceof Error) && error.kind === "gone") ...
  },
});
```

`isHttpError(error, status)` checks the status alone at run time, so a gemi refusal
with the same status (a 404 `not_found`, a 429 `rate_limit`) passes it too. Pick a
status gemi doesn't answer with, or check `kind` as well. A route with no typed
errors keeps `MutationError` alone. `useQuery` is unchanged: its `error` is still a
`QueryError` whose `body` is the JSON.

When you drive mutations from the `Form` component instead of calling `trigger`
directly, validation and form errors are unpacked for you into `ValidationErrors` /
`FormError`. See [Forms](./forms.md).

### File uploads: `useUpload`

`useUpload` posts files with progress tracking (via `XMLHttpRequest`):

```tsx
import { useUpload } from "gemi/client";

function Avatar() {
  const { trigger, progress, state, cancel } = useUpload("/avatar");

  return (
    <input
      type="file"
      onChange={(e) => trigger(e.target.files)}
    />
  );
}
```

It returns `state`, a `progress` number (0–1), `trigger(fileListOrFile, { params }?)`, and
`cancel()`. `state` is `"uploading"` from the moment `trigger` is called, `"done"`
once the upload succeeds, `"error"` when it fails, and back to `"idle"` after a
`cancel()`. `progress` stays put when the browser cannot tell the upload's size.

`trigger` resolves with the response body, or `undefined` when there was no file, the
upload failed (reported through `onError`) or it was cancelled. A cancel is not an
error: `onCanceled` runs and `onError` does not. See [File Storage](./file-storage.md)
for the server side.

### Downloading files: `fetchBlob` and `fetchText`

Routes served by [`this.stream(...)` or `this.file(...)`](./routing.md#streaming-and-range-requests) answer bytes, not JSON, so `useQuery` cannot read them. `fetchBlob` and `fetchText` can, and their paths are typed from your api the same way `useQuery`'s are: only `GET` paths backed by a stream or file route compile, and a path with `:params` requires `params`.

```tsx
import { fetchBlob, mutationErrorList } from "gemi/client";

async function download(pageId: string) {
  try {
    const { blob, filename } = await fetchBlob("/pages/:pageId/post/image", {
      params: { pageId },
      search: { format: "png", scale: 2 },
    });
    const file = new File([blob], filename ?? "post.png", { type: blob.type });
    // save or share `file`
  } catch (error) {
    toast(mutationErrorList(error, "The picture couldn't be made.")[0]);
  }
}
```

They are plain async functions, not hooks, so you can call them from an event handler.

- **Options:** `params`, `search` (an object, where `null` and `undefined` values are left out, or a `URLSearchParams`), `signal`, and `init` for anything else `fetch` takes (`headers`, `cache`, `credentials`). The request is always a `GET` to `/api` + the path.
- **Result:** `{ blob, filename, response }` from `fetchBlob`, `{ text, filename, response }` from `fetchText`. `filename` is the name in the response's `Content-Disposition` (the UTF-8 `filename*` form first, then `filename`), or `null` when there is none. A stream route's `name` ends up there.
- **Errors:** a non-2xx response rejects with the same `QueryError` (`status`, `body`, `retryAfter`) that `useQuery` throws. `body` is the parsed JSON error, or `null` when the body was not JSON, so `mutationErrorList(error, fallback)`, `mutationErrorField` and `isRetryableQueryError` work on it. A network failure rejects with the browser's `TypeError`, and an aborted `signal` with its `AbortError`.
- **Loading:** the request code loads on the first call, so a route that never downloads a file does not carry it. If that chunk cannot be loaded the call rejects with the load error.

The paths come from the `FileRPC` interface, which `gemi.d.ts` fills in from your `ApiRouter` (`CreateFileRPC` from `gemi/http`). While it is empty, for example in a package without the app's types, any path compiles.

## Saying what a mutation changes: `invalidates`

A mutation can name the queries it makes out of date. Every mounted `useQuery`
(and `useMultipleQuery`, `useInfiniteQuery`) reading one refetches when the
mutation succeeds, with no `mutate()` or `refetch()` at the call site:

```tsx
import { usePost } from "gemi/client";

const { trigger } = usePost(
  "/records/:collection",
  { params: { collection: "posts" } },
  { invalidates: ["/records/:collection", "/setup-progress"] },
);
```

`invalidates` is accepted by `useMutation`, `usePost`/`usePut`/`usePatch`/
`useDelete` and `useUpload`. A key is one of:

| Key | Matches |
| --- | --- |
| `"/records/posts"` | every search variant of that path |
| `"/records/posts?status=draft"` | that one variant |
| `"/records/*"` | every query whose path starts with `/records/` |

- `:param` segments are filled from the call's `params`, the mutation's and the route's,
  so `"/records/:collection"` above is `"/records/posts"`.
- A matching query that is on screen refetches now, in the background: its data
  stays on screen until the new answer lands. One that is cached but not
  mounted is marked stale and refetches the next time it is read, even under
  `staleTime: Infinity`.
- A query matched by several keys refetches once.
- Nothing is invalidated when the mutation fails.

### From the server: `Query.invalidate`

The handler often knows better than the caller what it wrote. `Query.invalidate`
names the keys in the answer, and the mutation hook that made the request
honours them, together with its own `invalidates`:

```typescript
import { Query } from "gemi/facades";

async create(req: HttpRequest<{ title: string }, { collection: string }>) {
  const record = await saveRecord(req.params.collection, await req.input());
  // Computed from what was written.
  Query.invalidate(`/records/${req.params.collection}`, "/setup-progress");
  return record;
}
```

- The keys have the same three forms, with the params already applied (the
  server does not know the client's route).
- They travel in the `x-gemi-invalidate` response header. Calls add up, and the
  header is honoured whatever the status, since the handler names what it
  changed before it answers.
- Only the tab that made the request sees the header. To refresh other tabs or
  users, use a `live` query or [broadcasting](./broadcasting.md).

### From anywhere on the client: `useInvalidate`

For a change that did not come from a mutation hook, such as an event on a
stream or a chat turn that wrote data:

```tsx
import { useInvalidate } from "gemi/client";

const invalidate = useInvalidate();

// Later, in a handler or an effect:
invalidate("/setup-progress", "/records/*");
```

## Updating queries from elsewhere: `useMutate`

`useMutate` returns a function to update **any** query's cache by path — useful
after a mutation to reflect the change without a round-trip:

```tsx
import { useMutate } from "gemi/client";

const mutate = useMutate();

// After creating a todo:
mutate({ path: "/todos" }, (todos) => [newTodo]);
```

The signature is `mutate({ path, params?, search? }, fn?)`, with the same
replace-then-refetch semantics as `useQuery`'s `mutate`.

### Every search variant of a path

`search` names one variant — the one a `useQuery` with that exact `search` reads.
After a create or a delete, the stale data is usually spread over many: every
filter the user tried, every page of a `useInfiniteQuery`. Pass a predicate
instead, and the call applies to every cached variant of the path it accepts:

```tsx
// A product was deleted: drop it from every cached list, pages included.
mutate(
  { path: "/app/:orgId/products", params: { orgId }, search: () => true },
  (products) => products.filter((p) => p.publicId !== deleted.publicId),
);

// A product was created: refetch every unfiltered variant.
mutate({
  path: "/app/:orgId/products",
  params: { orgId },
  search: (search) => !search.has("query"),
});
```

The predicate receives each variant's search as `URLSearchParams`. The update
(when given) is applied to every matching variant right away, and each is marked
stale. Only the variants something is rendering refetch now; the rest refetch
the next time they are read — even under `staleTime: Infinity`, and bypassing the
browser's HTTP cache — so a path with dozens of cached searches does not put
dozens of requests on the wire.

## Writing a mutation's answer into a query: `updates`

When a mutation answers with data another query holds, write it straight into
that query's cache instead of refetching. `updates` on `useMutation`,
`usePost`/`usePut`/`usePatch`/`useDelete` and `useUpload` lists the queries the
answer goes into:

```tsx
import { usePost } from "gemi/client";

// The answer is the assets query's data: written as is.
const move = usePost(
  "/pages/:pageId/assets/entries/move",
  { params: { pageId } },
  { updates: [{ path: "/pages/:pageId/assets", params: { pageId } }] },
);

// The answer is part of it: `data` builds the next value.
const create = usePost("/todos", {}, {
  updates: [
    {
      path: "/todos",
      search: (search) => !search.has("query"),
      data: (created, todos) => [...todos, created],
    },
  ],
});
```

Each entry is `{ path, params?, search?, data? }`:

- `path`, `params` and `search` name the query the way `useMutate` does: `search`
  is one variant (an object) or a predicate over every cached variant of the path.
  `params` are merged over the current route's, as `useQuery` merges them.
- Without `data`, the answer is written as is. That only type-checks when the
  answer is the path's data. `data(answer, current)` is typed from the path and
  returns the next value; it is skipped for a variant with nothing cached.

The write happens on a 2xx only, before `onSuccess`, and a request superseded in
`"latest"` mode writes nothing. **Nothing is refetched**: the written variant
counts as freshly fetched (its `staleTime` starts again), and a GET for it that
was already on the wire is dropped when it lands, so it cannot put the older data
back. A value written to a single variant that is not cached yet seeds it, so a
query mounted later reads it without a request; a predicate only reaches variants
that are cached.

### `useSetQueryData`

The same write, by hand, for when the data is not the answer of one mutation
hook:

```tsx
import { useSetQueryData } from "gemi/client";

const setQueryData = useSetQueryData();

setQueryData({ path: "/pages/:pageId/assets", params: { pageId } }, assets);
setQueryData(
  { path: "/todos", search: () => true },
  (todos) => todos.filter((todo) => todo.id !== removed.id),
);
```

A value replaces the variant's data (and seeds it when nothing is cached); a
function updates what is cached and skips a variant with nothing cached.

The cache writes, here and in `updates`, load with the mutation hooks' other code
when the first hook (or `useSetQueryData`) mounts, so they are not in your entry
chunk. A `setQueryData` call made before they have arrived, during the first render
for instance, is written once they have, in call order.

`useMutate` and `useSetQueryData` differ in what they trust: `useMutate` writes
an optimistic guess and refetches to reconcile it, `useSetQueryData` and
`updates` write data the server already answered with and do not refetch. When
the server derives values the answer doesn't carry (counts, totals), use
`useMutate` or refetch instead.

## Type safety

The network layer is type-safe end to end: the framework infers each route's input and
response types from your `api.ts` / `view.ts` routers and applies them to `useQuery`,
the mutation hooks, `Form`, and `ViewProps` / `LayoutProps` automatically. You get
autocomplete for valid paths and params and typed response data, with no manual wiring.

This is backed by an augmentation of the `RPC` and `ViewRPC` interfaces that reads your
`api.ts` and `view.ts` routers. Since 0.56 it ships inside the package and is referenced
by `gemi/client` and `gemi/facades`, so importing from either is the whole of the wiring
— there is nothing to install and nothing to regenerate. The types are derived from your
routers by the compiler, so they follow a route the moment you add one.

> Upgrading from 0.55 or earlier? Delete your app's root `gemi.d.ts` and its
> `"./node_modules/gemi/gemi.d.ts"` entry in `tsconfig.json`'s `types` — leaving them is
> not a no-op. See [UPGRADE.md](../UPGRADE.md).

### Jumping from a path to its handler

The path in `useQuery("/reports")` names a handler as precisely as a call names a
function, but the connection is made by conditional types rather than by a symbol, so
go-to-definition has nothing to follow and stops at the string. gemi ships a TypeScript
language service plugin that closes that gap. Add it to your `tsconfig.json`:

```json
{
  "compilerOptions": {
    "plugins": [{ "name": "gemi/ide/typescript-plugin" }]
  }
}
```

Go to definition on a route path then jumps to the code behind it — the controller
method for `this.get(HomeController, "index")`, the callback for an inline handler, the
right method of a `resource()` for the verb you are using, and for a view path both the
component and the handler feeding it. Hovering a path names the route and its handler.
It works on any typed path: `useQuery`, `useMutation`, `useMutate`, `Form`'s `action`,
`Link`'s `href`, and on wrappers you write over them.

> **VS Code** ships its own copy of TypeScript and ignores `plugins` unless told to use
> the workspace's: run **TypeScript: Select TypeScript Version → Use Workspace Version**
> once per project. Editors that drive `tsserver` over LSP — Neovim, Emacs, Helix,
> JetBrains — read `tsconfig.json` directly and need nothing extra.

## Related

- [Forms](./forms.md) — the `Form` component and validation display.
- [Views and Layouts](./views-and-layouts.md) — server props vs. client queries.
- [Controllers](./controllers.md) — writing the endpoints these hooks call.
- [File Storage](./file-storage.md) — handling `useUpload` on the server.
