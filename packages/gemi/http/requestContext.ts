import { AsyncLocalStorage } from "node:async_hooks";
import type { HttpRequest } from "./HttpRequest";
import { Metadata } from "./Metadata";
import type { ByteRange } from "./range";
import { RequestState } from "./requestState";
// Type-only: `services/router` imports from `http`, so a runtime import here
// would be circular.
import type { ServerQueryStore } from "../services/router/ServerQueryStore";

export interface CreateCookieOptions {
  maxAge?: number;
  expires?: Date;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax";
  path?: string;
  domain?: string;
  partitioned?: boolean;
}

export function createCookie(
  name: string,
  value: string,
  options: CreateCookieOptions = {},
) {
  return [
    `${name}=${value}`,
    options.maxAge ? `Max-Age=${options.maxAge}` : "",
    options.httpOnly ? "HttpOnly" : "",
    options.secure ? "Secure" : "",
    options.sameSite ? `SameSite=${options.sameSite}` : "SameSite=Strict",
    options.path ? `Path=${options.path}` : "Path=/",
    options.domain ? `Domain=${options.domain}` : "",
    options.expires ? `Expires=${options.expires.toUTCString()}` : "",
    options.partitioned ? "Partitioned" : "",
  ]
    .filter((i) => i !== "")
    .join("; ");
}

const requestContext = new AsyncLocalStorage<Store>();

/**
 * What a route's request context takes over from the global middleware list's
 * (see `runGlobalMiddleware`): the user, so one the list resolved is not
 * looked up a second time, and the request state the list set (#887).
 */
export interface CarriedContext {
  user: any;
  state?: RequestState;
}

/**
 * Headers `setStatus` refuses (#1456): the connection's and the body's framing,
 * which gemi and the server own, and the ones that have a call of their own
 * (`setCookie`, `Redirect`).
 */
const RESERVED_STATUS_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "content-encoding",
  "content-range",
  "content-type",
  "set-cookie",
  "location",
]);

/**
 * Whether a view's page may answer with `status`: a 2xx with a body, a 4xx or
 * a 5xx. Not 1xx, a redirect (`Redirect`), or 204, 205 and 304, which carry no
 * body.
 */
function isPageStatus(status: number) {
  return (
    Number.isInteger(status) &&
    status >= 200 &&
    status <= 599 &&
    !(status >= 300 && status <= 399) &&
    status !== 204 &&
    status !== 205
  );
}

class Store {
  cookies: Set<string> = new Set();
  headers: Headers = new Headers();
  /**
   * The status this view request's own page answers with (#1456), set by
   * `setStatus`. `null`: 200.
   */
  status: number | null = null;
  /**
   * Every server-side query of this request — prefetched or discovered during
   * the streaming render. Assigned by the view router (or lazily by the
   * `Query` facade); `null` for api requests, which must not query themselves.
   */
  serverQueries: ServerQueryStore | null = null;
  user: any = null;
  csrfHmac: string | null = null;
  locale: string | null = null;
  metadata = new Metadata();
  /**
   * The parsed `Range` of the in-flight request, picked up by
   * `FileStorage.read()` so a range reaches the storage backend without every
   * handler having to thread it through by hand.
   *
   * Only populated inside a `this.stream()` route, and cleared once that route
   * returns: a `FileStorage.read()` in an ordinary handler must never start
   * silently returning partial bytes.
   */
  rangeRequest: ByteRange | null = null;

  /**
   * This request's `session_id`, once read or minted.
   *
   * The cookie itself cannot answer for it. `setCookie` appends a *serialized*
   * `Set-Cookie` string to `cookies`, so a value written during this request is
   * not readable back out of it, and `req.cookies` still holds only what the
   * browser sent. Anything needing the id in the same request that mints it —
   * feature-flag bucketing, most obviously — has to read it from here.
   */
  sessionId: string | null = null;

  /**
   * This request's feature-flag evaluations, computed once.
   *
   * One map per request is what keeps a handler and the SSR payload from
   * disagreeing: a percentage rollout evaluated twice would be consistent
   * anyway — the bucketing is deterministic — but an attribute hook reading a
   * clock, or a `now`-based rule, would not be. Anything the page renders and
   * anything the server branched on have to be the same answer.
   */
  featureEvaluations: Map<string, unknown> | null = null;
  /** The context those evaluations were made against, built at most once. */
  featureContext: unknown = null;
  /** Bucket memo, shared across every flag evaluated for this request. */
  featureBuckets: Map<string, number> | null = null;

  /**
   * What `waitUntil` was handed and has not settled yet. Public only because
   * `req.ctx()`'s declared type spells this class out, which a private field
   * cannot be part of; nothing outside the store should touch either.
   */
  pendingWork = new Set<Promise<void>>();
  ended = false;

  constructor(public req: HttpRequest) {}

  /**
   * Keeps this request open until `work` settles: the api router holds
   * `onRequestEnd` and `destroy()` back until then, so code in `work` still
   * finds `user`, headers and cookies here.
   *
   * For work that outlives the response on purpose. An agent run is the
   * reason it exists: a client that disconnects has not stopped the run, and
   * its next tool call still reads the user who started it. Ignored once the
   * request has ended — there is nothing left to hold open.
   *
   * Only api routes honour this. A view request ends regardless, so work
   * handed to its store — a run started in a view loader — finds no user.
   */
  waitUntil(work: PromiseLike<unknown>) {
    if (this.ended) {
      return;
    }
    const settled = Promise.resolve(work).then(
      () => {},
      () => {},
    );
    this.pendingWork.add(settled);
    void settled.then(() => this.pendingWork.delete(settled));
  }

  /** Whether anything handed to `waitUntil` is still running. */
  hasPendingWork() {
    return this.pendingWork.size > 0;
  }

  /**
   * Settles once everything handed to `waitUntil` has, including work added
   * while waiting — a run can start another before it ends.
   */
  async whenIdle() {
    while (this.pendingWork.size > 0) {
      await Promise.all(Array.from(this.pendingWork));
    }
  }

  setLocale(locale: string) {
    this.locale = locale;
  }

  renderMeta() {
    return this.metadata.render();
  }

  setCSRFHmac(hmac: string) {
    this.csrfHmac = hmac;
  }

  setCookie(name: string, value: string, options: CreateCookieOptions = {}) {
    this.cookies.add(createCookie(name, value, options));
  }

  /**
   * A cookie set with a `domain` or `path` is only cleared by a deletion that
   * names the same ones.
   */
  deleteCookie(name: string, options: Pick<CreateCookieOptions, "domain" | "path"> = {}) {
    this.cookies.add(createCookie(name, "", { ...options, maxAge: -1 }));
  }

  setHeaders(name: string, value: string) {
    this.headers.set(name, value);
  }

  /**
   * The status a view route's page answers with, and headers to send with it
   * (#1456): the route's own view still renders, with the data its loader
   * returned, on a page load and on a client navigation's `.json` alike.
   *
   * ```ts
   * req.ctx().setStatus(429, { "Retry-After": "30" });
   * ```
   *
   * For a view route's loader or middleware; the last call wins. The status is
   * a 2xx, 4xx or 5xx (not 204, 205 or a redirect). A page whose status is
   * not a 2xx is sent `Cache-Control: no-store` unless a `Cache-Control` was
   * set. The headers are set as `setHeaders` sets them, except the
   * connection's and the body's framing (`Connection`, `Transfer-Encoding`,
   * `Content-Length`, `Content-Type`, ...), `Set-Cookie` (`setCookie`) and
   * `Location` (`Redirect`), which throw a `TypeError`. A page that becomes
   * the app's `404` view (a refusal, a missing record) answers that view's status.
   */
  setStatus(status: number, headers?: HeadersInit) {
    if (this.req?.kind !== undefined && this.req.kind !== "view") {
      throw new TypeError(
        "req.ctx().setStatus() is for view routes; an api route answers its status with its own Response.",
      );
    }
    if (!isPageStatus(status)) {
      throw new TypeError(
        `req.ctx().setStatus(${status}): a page answers a 2xx, 4xx or 5xx status with a body (not 204, 205 or a redirect; use Redirect for one).`,
      );
    }
    const own = new Headers(headers);
    const names: string[] = [];
    own.forEach((_, name) => names.push(name));
    for (const name of names) {
      if (RESERVED_STATUS_HEADERS.has(name)) {
        const instead =
          name === "set-cookie"
            ? " (use req.ctx().setCookie)"
            : name === "location"
              ? " (use Redirect)"
              : "";
        throw new TypeError(
          `req.ctx().setStatus(): the "${name}" header is not the page's to set${instead}.`,
        );
      }
    }
    this.status = status;
    own.forEach((value, name) => this.headers.set(name, value));
  }

  setUser(user: any) {
    this.user = user;
  }

  setRequest(req: HttpRequest<any, any>) {
    this.req = req;
  }

  destroy() {
    this.ended = true;
    delete this.cookies;
    delete this.headers;
    this.serverQueries = null;
    this.sessionId = null;
    this.featureEvaluations = null;
    this.featureContext = null;
    this.featureBuckets = null;
    delete this.user;
  }
}

export const SESSION_ID_COOKIE = "session_id";

/**
 * The `session_id` the browser sent, or the one minted earlier in this request.
 * Never mints one, so it is safe on an api request, where a `Set-Cookie` nobody
 * asked for would be a surprise.
 *
 * `null` outside a request, and for an anonymous visitor whose first request is
 * not a view — both meaning "no stable subject", which callers must handle
 * rather than paper over with a random value. A per-call random id would give
 * every request its own bucket, which is worse than no bucketing at all: a
 * percentage rollout would reshuffle on every page load.
 *
 * ## It is client-supplied, and unauthenticated
 *
 * Whatever the browser sent, unvalidated. It is a bucketing subject, not a
 * credential — never authenticate or authorize on it. A visitor can pick a value
 * that lands them in any percentage rollout, and signing it would not change
 * that: they can discard the cookie and collect fresh ones until one does. Load
 * bearing enough to state, because `.feature()` route gating is built on top of
 * evaluation — see its documentation for what may safely gate a route.
 */
export function sessionId(): string | null {
  const store = RequestContext.getStore();
  if (!store) {
    return null;
  }
  if (store.sessionId) {
    return store.sessionId;
  }
  const sent = store.req?.cookies?.get(SESSION_ID_COOKIE);
  if (sent) {
    store.sessionId = sent;
  }
  return store.sessionId;
}

/**
 * The same, but mints and sets the cookie when the browser sent none.
 *
 * Call this once per **view** request, early enough that everything downstream —
 * flag evaluation included — sees the same id the browser is about to be given.
 * It used to live inline in `ViewRouteDispatcher.onRequestEnd`, which ran only
 * on the document path and only after the response was decided, so a client-side
 * navigation minted nothing and a first-ever visitor had no id at the point
 * flags were evaluated.
 */
export function ensureSessionId(): string | null {
  const store = RequestContext.getStore();
  if (!store) {
    return null;
  }
  const existing = sessionId();
  if (existing) {
    return existing;
  }

  const minted = Bun.randomUUIDv7();
  store.sessionId = minted;
  store.setCookie(SESSION_ID_COOKIE, minted, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    // `Lax`, not `Strict`, and the difference is load-bearing. `Strict`
    // withholds the cookie on cross-site *top-level navigation*, so a visitor
    // arriving from a search result or a shared link would arrive without it,
    // be minted a new id, and overwrite the old one — re-bucketing on every
    // external entry, which is how most anonymous traffic arrives. This is not
    // a credential (`access_token` stays `Strict`); it is an opaque bucketing
    // id, and `Lax` still blocks cross-site POST.
    sameSite: "Lax",
    expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
  });
  return minted;
}

export class RequestContext {
  static getStore() {
    return requestContext.getStore()!;
  }

  static setRequest(req: HttpRequest<any, any>) {
    requestContext.getStore().req = req;
  }

  /**
   * Opens a fresh request scope. `carried` seeds it with what the global
   * middleware list resolved for the same request; nothing else crosses over.
   */
  static run<T>(
    httpRequest: HttpRequest,
    fn: () => T,
    carried?: CarriedContext | null,
  ): T {
    const store = new Store(httpRequest);
    if (carried) {
      store.user = carried.user;
      if (carried.state && httpRequest.state) {
        RequestState.carry(carried.state, httpRequest.state);
      }
    }
    return requestContext.run(store, fn);
  }

  /**
   * Re-enters an *existing* request scope. Stream lifecycle callbacks fire
   * after the HTTP server has taken over the response body — outside the
   * AsyncLocalStorage scope the request ran in — so the view router captures
   * the live store and re-enters it around user-facing hooks, keeping
   * `req.ctx()` (and everything context-backed) working inside them.
   */
  static runWith<T>(store: Store, fn: () => T): T {
    return requestContext.run(store, fn);
  }

  /**
   * Runs `fn` outside any request scope, as the server's own `fetch` handler
   * is. For a request dispatched from inside another one, which must start from
   * where a client's request would, not from its initiator's store.
   */
  static exit<T>(fn: () => T): T {
    return requestContext.exit(fn);
  }
}
