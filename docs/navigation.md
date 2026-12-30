# Navigation

gemi has a client-side router that renders your views without full page reloads.
This page covers the tools for moving between routes and reading the current
location: the `Link` component, the `useNavigate` hook, the location hooks
(`useParams`, `useSearchParams`, `useLocation`, `useRoute`), the pending-navigation
hooks, and the two kinds of redirect — the client `Redirect` component and the
server-side `Redirect` **facade** (with an important gotcha).

Everything except the facade is imported from `gemi/client`:

```tsx
import { Link, useNavigate, useParams, useSearchParams } from "gemi/client";
```

## `Link`

`Link` renders an `<a>` that navigates client-side. `href` is typed against your
view routes, and if the route has dynamic segments you must pass `params`:

```tsx
import { Link } from "gemi/client";

<Link href="/about">About</Link>
<Link href="/users/:id" params={{ id: user.id }}>Profile</Link>
<Link href="/search" search={{ q: "shoes", page: "2" }}>Results</Link>
```

- `params` — fills dynamic segments; inherits the current route's params if omitted.
  Pass plain values: each one is percent-encoded into its segment, so `{ id: "a/b" }`
  links to `/users/a%2Fb`. A wildcard (`:path*`) keeps its `/`s.
- `search` — query-string values; keys are typed to the target view's input where
  available.
- `hash` — appends a `#fragment`.
- `active` — force the active state.
- `prefetch` — warm the target route before it is clicked; see below.

An absolute `http(s)://` `href`, such as a URL on another subdomain from
`useDomain().url(...)`, renders a plain anchor that the browser loads in full.
`useNavigate` treats an absolute URL the same way. See
[Subdomains & Custom Domains](./domains.md#linking-across-hosts).

Clicks the browser should own are left to it, as with a plain anchor:
`target="_blank"` (or any `target` other than `_self`), cmd/ctrl/shift/alt-click,
a non-primary button, and `download`. Your own `onClick` runs first; calling
`event.preventDefault()` in it cancels the client-side navigation.

`Link` sets `data-active` when its target matches the current URL, and
`data-pending` while a navigation to it is in flight — style against these:

```tsx
<Link className="data-[pending=true]:opacity-50" href="/about">
  About
</Link>
```

## Prefetching

A navigation fetches the target route's page data, stylesheets and component
chunks, and the visitor waits for it. `prefetch` does that work earlier, so the
click commits from cache instead of a request. It is **off unless you ask for
it**:

```tsx
<Link href="/about" prefetch="hover">
  About
</Link>
```

Pick when it happens:

| strategy   | fires                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------- |
| `hover`    | the pointer arrives, or on touch or keyboard focus                                           |
| `intent`   | the pointer is held ~100ms, so a cursor crossing a nav bar doesn't warm every link it passes |
| `viewport` | the link scrolls into view (200px ahead of it)                                               |
| `render`   | the link renders                                                                             |

Strategies combine. The pairing that earns its keep is a bulk strategy plus an
interactive one — `viewport` warms the link on the way past, and `intent` warms
it again on approach if the payload has since gone stale:

```tsx
// Hoisted: an inline array literal is a new value on every render, which
// defeats the memo on Link.
const PREFETCH = ["viewport", "intent"] as const;

<Link href="/pricing" prefetch={PREFETCH}>
  Pricing
</Link>;
```

`prefetch` also accepts `false`, so it can be driven by a variable:

```tsx
<Link href="/pricing" prefetch={isMetered ? false : "hover"}>
  Pricing
</Link>
```

### What it costs

A prefetch **runs the route's handlers on the server** — it is a real request
for real data, just early. With `viewport` or `render` on a list page that
multiplies backend work by the number of links on screen. Prefetch requests
carry a `Purpose: prefetch` header so you can tell them apart in logs and rate
limiters, and skip side effects that should only happen on a genuine visit:

```typescript
"/posts/:id": this.view("Post", async () => {
  if (Request.header("purpose") !== "prefetch") {
    await recordView(params.id); // don't count a page nobody opened
  }
  return { /* … */ };
}),
```

gemi keeps the cost bounded on its side: prefetching stands down on metered
connections (`Save-Data`) and very slow ones (`2g`), links pointing at the
current path are skipped, at most 12 payloads are retained at a time, and each
one expires after 10 seconds.

### Staleness

A prefetched payload can be committed up to 10 seconds after it was fetched, and
it is committed wholesale — including into the `useQuery` cache. Writes through
`useMutation` (and `Form`, `usePost`, `usePut`, `usePatch`, `useDelete`,
`useUpload`) drop every warmed payload on success, so your own mutations can't
be undone by a stale prefetch. Data changed elsewhere is only bounded by the
10-second window; on a page where that matters, leave `prefetch` off.

### `usePrefetch`

For warming a route outside of a link — the next step of a wizard, the page a
form submit will land on — `usePrefetch` returns the same machinery as a
function. It takes a typed path with `params` / `search` / `locale`:

```tsx
import { usePrefetch } from "gemi/client";

function Wizard({ step }) {
  const prefetch = usePrefetch();

  useEffect(() => {
    prefetch("/checkout/:step", { params: { step: String(step + 1) } });
  }, [step]);
}
```

It honours the same guards as the `prefetch` prop, and is a no-op during SSR.

## What a page knows of your routes

A page is sent the routes of its own router, not the whole route table: the
routes beside it, those of the routers and layouts around it, and the index page
of each router directly inside them. With them come the chunk, stylesheet and
preload lists of their views. The children of a `this.layout(...)` count as a
router, so splitting a large app into routers and layouts is what keeps its pages
small.

Left out of those are the routes behind a guard or a `.feature()` flag that the
page itself is not behind, wherever it was set: on the route, or on a router or
layout around it. A public page does not name `/admin`, and a member's page does
not name the one beside it with `.middleware("role:admin")`. Any middleware counts
as a guard except gemi's own that decides nothing about the visitor: `cache`,
`cors`, `csrf`, `rate-limit`, `body-limit` and the same-site bounce. A refusal in a handler is not
visible to the router, so a route that is only refused there is named.

The rest arrives when it is needed:

- **Early, from the links on the page.** Once the browser is idle, the router
  asks the server in one request (`GET /__gemi__/routes.json`) about the `Link`s
  it cannot place. The answer is routes only: no handler runs and no chunk is
  loaded. A click then loads the page's chunks beside its data, as it does for a
  route the page already had. Skipped on metered and very slow connections.
- **With the click.** A navigation to a route the page does not know yet asks
  for the page's data as usual, and the answer brings the routes of that router.
  The view's chunks start after that answer instead of beside it.

The guards and flags before a route decide whether a visitor is told early about
it, so the early request runs them. A refusal is silent. None of this is access
control: it only keeps names out of the page, and the guard is what refuses the
visit.

Routes that come from a [`this.dynamic(...)`](./routing.md#routes-that-are-data--thisdynamic)
have a version. When a navigation is answered with another one, because the site
was published in the meantime, the page forgets the routes it had and takes the
new ones.

A link to a `this.file(...)` route, a `.static()` page or a path under `/api`
loads the document.

## `useNavigate`

For programmatic navigation, `useNavigate` returns `{ push, replace }`. Both take a
typed path and the same options as `Link` (`params`, `search`, `hash`, `shallow`,
`locale`):

```tsx
import { useNavigate } from "gemi/client";

function Toolbar() {
  const { push, replace } = useNavigate();

  return (
    <>
      <button onClick={() => push("/dashboard")}>Dashboard</button>
      <button onClick={() => push("/users/:id", { params: { id: "42" } })}>
        Open user
      </button>
    </>
  );
}
```

`push` adds a history entry; `replace` swaps the current one. Pass `shallow: true` to
update the URL (typically search params) without re-running the view's data load. A
common pattern is navigating after a successful form submit:

```tsx
const { push } = useNavigate();

<Form action="/admin/user" onSuccess={() => push("/admin/users")}>
```

## Scroll position

The router sets the window's scroll once per navigation, after the new page has
rendered:

- `push` and `replace` (a `Link`, `useNavigate`, a redirect) start at the top, or
  at the element whose `id` the URL's `#hash` names;
- back and forward return to where that history entry was left. Positions are
  kept per entry, so two entries with the same URL each keep their own, and in
  `sessionStorage`, so a reload restores the page's position too;
- a `shallow` navigation keeps the position: the page on screen stays.

The browser's own restoration is switched off (`history.scrollRestoration =
"manual"`) because it would scroll before the restored page is on screen.

## Reading the current location

### `useParams`

Returns the dynamic route params for the active route as a plain object, decoded
(`{ id: "a/b" }` on `/users/a%2Fb`; see [Routing](./routing.md)):

```tsx
import { useParams } from "gemi/client";

const params = useParams(); // e.g. { id: "42" } on /users/:id
```

### `useSearchParams`

Returns a mutable search-params helper for reading and updating the query string.
Reads with `.get(key)`; stage changes with `.set(...)` / `.delete(...)` and commit
them by calling `.push()`:

```tsx
import { useSearchParams } from "gemi/client";

function Pagination() {
  const searchParams = useSearchParams();
  // `Number.isFinite` first: `?page=1e400` is `Infinity`, which `Math.trunc`
  // returns unchanged and `Math.max` happily keeps — and it would go straight
  // back into the URL through `goTo` below.
  const asked = Number(searchParams.get("page"));
  const page = Number.isFinite(asked) ? Math.max(1, Math.trunc(asked)) : 1;

  function goTo(next: number) {
    searchParams.set("page", String(next));
    searchParams.push(); // navigate with the updated query string
  }
  // …
}
```

Truncate a page number where you read it, rather than trusting the query string: it holds
whatever the last link, or a hand edit, left there, and the value is incremented and sent back
to the server, where a fractional page arrives multiplied — as a fractional `skip`, which the
ORM refuses. The server-side counterpart is `paginate` from `gemi/orm` (see
[ORM](./orm.md#querying)); it belongs to the query layer, so on the client the whole of the job
is the line above.

`.set` accepts either `(key, value)` or an object of updates, and the value may be a
function of the current value. `.push("hard")` forces a full data reload; the default
`.push()` (soft) updates shallowly. This is the idiomatic way to drive filtered lists
and pagination together with `useQuery` (see [Data Fetching](./data-fetching.md)).

### `useLocation`

Returns the current location: `{ pathname, search, hash, state, locale, key }`.
`pathname` is the resolved URL without its locale segment (`/users/7/ai`), on a
direct load and after a client navigation alike.

```tsx
import { useLocation } from "gemi/client";

const { pathname, search, locale } = useLocation();
```

### `useRoute`

Returns the matched route's template as `pathname` (`/users/:userId/ai`, not
`/users/7/ai`) and a typed `startsWith` helper — useful for highlighting nav
sections and breadcrumbs. It is the template on a direct load and after a client
navigation alike; use `useLocation().pathname` for the resolved URL. On the `404`
view, which matched no route, it is the requested path.

```tsx
import { useRoute } from "gemi/client";

const { pathname, startsWith } = useRoute();
const inAdmin = startsWith("/admin");
```

## Pending navigation

While a client navigation is loading data, you can show a progress indicator.

### `useIsNavigationPending`

Returns a boolean that is `true` while any navigation is in flight:

```tsx
import { useIsNavigationPending } from "gemi/client";

function TopBar() {
  const pending = useIsNavigationPending();
  return pending ? <Spinner /> : null;
}
```

### `useNavigationProgress`

Returns a numeric progress value for the active navigation — wire it to a progress
bar:

```tsx
import { useNavigationProgress } from "gemi/client";

function ProgressBar() {
  const progress = useNavigationProgress();
  return <div style={{ width: `${progress}%` }} className="bar" />;
}
```

## Redirects

There are two distinct redirect tools. Pick by **where** you are redirecting from.

### Client-side: the `Redirect` component

Rendered inside a React tree, the `Redirect` component from `gemi/client` navigates
as soon as it mounts. Use it to bounce out of a view based on client state:

```tsx
import { Redirect } from "gemi/client";

export default function Dashboard() {
  const { user, loading } = useUser();
  if (loading) return null;
  if (!user) return <Redirect href="/auth/sign-in" action="replace" />;
  return <RealDashboard />;
}
```

It accepts the same `href` / `params` / `search` as `Link`, plus `action`
(`"push"` or `"replace"`, default `"replace"`).

### Server-side: the `Redirect` facade

To redirect **before** a page renders — from a view/layout handler, a controller,
or middleware — use the `Redirect` facade from `gemi/facades`:

```typescript
import { Redirect } from "gemi/facades";

"/dashboard": this.view("Dashboard", async () => {
  const user = await Auth.user();
  if (!user) {
    Redirect.to("/auth/sign-in", { search: { next: "/dashboard" } });
  }
  return { /* … */ };
}),
```

`Redirect.to(path, options?)` takes a typed view path with `params` / `search`, plus
`status` / `permanent` (`307` by default, `308` when permanent; an explicit
`status` wins). There is also `Redirect.external(url, status?)` for
off-site URLs.

> **Gotcha — never wrap the `Redirect` facade in try/catch.** The facade works by
> **throwing** a special error, which the framework catches higher up to perform the
> redirect (conceptually like Next.js's `notFound()`). If you call it inside a
> `try/catch`, your `catch` swallows that throw and the redirect silently breaks.
> Keep `Redirect.to(...)` / `Redirect.external(...)` out of any `try` block. For the
> same reason, code after a `Redirect.to(...)` call is unreachable — it never
> returns.

## During a deploy

A client-side navigation fetches the target's data from the server, and while a deploy rolls out that server may run another release than the page. When the build that answered differs from the page's own, or a view chunk will not load, the router loads the target URL in full instead of rendering it, at most once per URL every 30 seconds. See [Deploys and mixed builds](./configuration.md#deploys-and-mixed-builds).

## Related

- [Routing](./routing.md) — how paths, params, and groups are defined.
- [Views and Layouts](./views-and-layouts.md) — what each route renders.
- [Data Fetching](./data-fetching.md) — pairing `useSearchParams` with `useQuery`.
- [Authentication](./authentication.md) — guarding routes with the `Redirect` facade.
