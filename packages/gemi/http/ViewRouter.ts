import type { RemoveGroupPrefix } from "../client/types";
import { Redirect } from "../facades/Redirect";
import type { KeyAndValue, KeyAndValueToObject } from "../internal/type-utils";
import { contentDisposition } from "./contentDisposition";
import { isHttpResponse } from "./HttpResponse";
import type { Controller } from "./Controller";
import type { HttpRequest } from "./HttpRequest";
import type { FeatureKey } from "../client/rpc";
import { type MiddlewareInput, toMiddlewareList } from "./middlewareList";

type ControllerMethods<T extends new () => Controller> = {
  [K in keyof InstanceType<T>]: InstanceType<T>[K] extends Function ? K : never;
}[keyof InstanceType<T>];

export type ViewRoutes = Record<
  string,
  | ViewRoute<any, any, any>
  | LayoutRoute<any, any, any, any>
  | RedirectRoute<any, any, any>
  | FileRoute<any, any>
  | DynamicRoute
  | (new () => ViewRouter)
>;

type CallbackHandler<Input, Output, Params> = (
  req: HttpRequest<Input, Params>,
) => Promise<Output> | Output;

export type ViewHandler<Input, Output, Params> =
  | CallbackHandler<Input, Output, Params>
  | (new () => Controller);

type ParseViewControllerHandler<
  C extends new () => Controller,
  M extends ControllerMethods<C>,
> = InstanceType<C>[M] extends (req: HttpRequest<infer Input, infer Params>) => infer Output
  ? ViewRoute<Input, Output, Params>
  : never;

type ParseFileControllerHandler<
  C extends new () => Controller,
  M extends ControllerMethods<C>,
> = InstanceType<C>[M] extends (req: HttpRequest<infer Input, infer Params>) => any
  ? FileRoute<Input, Params>
  : never;

type ParseLayoutControllerHandler<
  T extends ViewRoutes,
  C extends new () => Controller,
  M extends ControllerMethods<C>,
> = InstanceType<C>[M] extends (req: HttpRequest<infer Input, infer Params>) => infer Output
  ? LayoutRoute<T, Input, Output, Params>
  : never;

type RedirectOutput = {
  destination: string;
  permanent?: boolean;
  status?: number;
};

export class RedirectRoute<Input, Output, Params> {
  kind = "redirect" as const;
  viewPath = "REDIRECT";

  // @internal
  middlewares: string[] = [];
  featureGates: string[] = [];
  private handler: (req: HttpRequest<Input, Params>) => Promise<RedirectOutput>;
  constructor(
    handler?:
      | CallbackHandler<Input, RedirectOutput, Params>
      | [new () => Controller, ControllerMethods<any>],
  ) {
    if (!handler) {
      this.handler = (() => ({})) as any;
    } else if (typeof handler === "function") {
      this.handler = handler as any;
    } else {
      const [controller, methodName] = handler;
      this.handler = (req: HttpRequest<Input, Params>): Promise<RedirectOutput> => {
        const controllerInstance = new controller();
        return controllerInstance[methodName](req);
      };
    }
  }

  async run(req: HttpRequest<Input, Params>, path: string) {
    const { destination, permanent = false, status } = await this.handler(req);

    if (!destination) {
      throw new Error(`Redirect destination is required see ${path}`);
    }

    Redirect.to(destination as never, { permanent, status });

    return {};
  }

  middleware(middlewares: MiddlewareInput) {
    this.middlewares = toMiddlewareList(middlewares);
    return this;
  }

  /**
   * Hides this route behind a feature flag.
   *
   * When the flag is off the route behaves as though it does not exist — the
   * application's own `404` view, with a 404 status — rather than returning an
   * error page that confirms something is there.
   *
   * Returns `this`, so the route's type is unchanged and the path keeps its
   * entry in `ViewPaths`: `<Link>` and `Redirect.to` stay typed. That also means
   * the path is still in the route manifest the browser receives, so this gates
   * the *response*, not the route's existence. Declare the feature
   * `defineFeature({ serverOnly: true })` and keep unreleased routes out of the
   * client tree if the name itself is the secret.
   *
   * ## A `rollout` is not access control
   *
   * Gate on `active` — a feature nobody has switched on is unreachable, which is
   * the case this is for — or on a `when` that reads something the visitor
   * cannot choose, like the signed-in user.
   *
   * A `rollout` is neither, for an anonymous visitor. The subject is their
   * `session_id` cookie, which they supply; bucketing is a published pure
   * function of it, so they can compute one that lands inside any percentage and
   * send it. Signing the cookie would not fix this — they can equally well
   * discard it and ask for a fresh one until a signed id happens to land inside,
   * which for a 5% rollout is a couple of dozen requests. Nothing that hands out
   * identities on demand can restrict anything to a fraction of them.
   */
  feature(key: FeatureKey): this {
    this.featureGates = [...this.featureGates, key as string];
    return this;
  }
}

export type FileBody = Blob | ReadableStream | ArrayBuffer | ArrayBufferView | string;

export type FileOutput =
  | Blob
  | Response
  | {
      file: FileBody;
      /** File name sent in `Content-Disposition`. Defaults to the blob name, if any. */
      name?: string;
      /** Overrides the mime type. Defaults to the blob type, then `application/octet-stream`. */
      type?: string;
      /** `true` sends `attachment` (download), `false` (default) sends `inline`. */
      download?: boolean;
      status?: number;
      headers?: Record<string, string>;
    };

export async function createFileResponse(output: FileOutput, headers: Headers) {
  if (output instanceof Response) {
    return output;
  }

  const isBlob = output instanceof Blob;
  const body = isBlob ? output : output.file;
  const name = isBlob ? (output as File).name : (output.name ?? (output.file as File)?.name);
  const type = (isBlob ? output.type : (output.type ?? (output.file as Blob)?.type)) || "";
  const download = isBlob ? false : (output.download ?? false);
  const status = isBlob ? 200 : (output.status ?? 200);

  if (!isBlob) {
    for (const [key, value] of Object.entries(output.headers ?? {})) {
      headers.set(key, value);
    }
  }

  // `Bun.file()` is lazy, a missing path only blows up once the stream is read,
  // which is after the response has been committed. Check it up front instead.
  if (body instanceof Blob && "exists" in body && typeof body.exists === "function") {
    const exists = await (body as any).exists();
    if (!exists) {
      return new Response("Not found", { status: 404 });
    }
  }

  headers.set("Content-Type", type || "application/octet-stream");
  if (body instanceof Blob) {
    headers.set("Content-Length", String(body.size));
  }
  if (name) {
    headers.set("Content-Disposition", contentDisposition(name, download));
  }

  return new Response((body instanceof Blob ? body.stream() : body) as BodyInit, {
    status,
    headers,
  });
}

export class FileRoute<Input, Params> {
  kind = "file" as const;
  viewPath = "FILE";

  // @internal
  middlewares: string[] = [];
  featureGates: string[] = [];
  private handler: (req: HttpRequest<Input, Params>) => Promise<FileOutput> | FileOutput;
  constructor(
    handler?:
      | CallbackHandler<Input, FileOutput, Params>
      | [new () => Controller, ControllerMethods<any>],
  ) {
    if (!handler) {
      this.handler = (() => null) as any;
    } else if (typeof handler === "function") {
      this.handler = handler as any;
    } else {
      const [controller, methodName] = handler;
      this.handler = (req: HttpRequest<Input, Params>) => {
        const controllerInstance = new controller();
        return controllerInstance[methodName](req);
      };
    }
  }

  async run(req: HttpRequest<Input, Params>, path: string) {
    const file = await this.handler(req);

    if (!file) {
      throw new Error(`File route handler must return a file see ${path}`);
    }

    return { FILE: file };
  }

  middleware(middlewares: MiddlewareInput) {
    this.middlewares = toMiddlewareList(middlewares);
    return this;
  }

  /**
   * Hides this route behind a feature flag.
   *
   * When the flag is off the route behaves as though it does not exist — the
   * application's own `404` view, with a 404 status — rather than returning an
   * error page that confirms something is there.
   *
   * Returns `this`, so the route's type is unchanged and the path keeps its
   * entry in `ViewPaths`: `<Link>` and `Redirect.to` stay typed. That also means
   * the path is still in the route manifest the browser receives, so this gates
   * the *response*, not the route's existence. Declare the feature
   * `defineFeature({ serverOnly: true })` and keep unreleased routes out of the
   * client tree if the name itself is the secret.
   *
   * ## A `rollout` is not access control
   *
   * Gate on `active` — a feature nobody has switched on is unreachable, which is
   * the case this is for — or on a `when` that reads something the visitor
   * cannot choose, like the signed-in user.
   *
   * A `rollout` is neither, for an anonymous visitor. The subject is their
   * `session_id` cookie, which they supply; bucketing is a published pure
   * function of it, so they can compute one that lands inside any percentage and
   * send it. Signing the cookie would not fix this — they can equally well
   * discard it and ask for a fresh one until a signed id happens to land inside,
   * which for a 5% rollout is a couple of dozen requests. Nothing that hands out
   * identities on demand can restrict anything to a fraction of them.
   */
  feature(key: FeatureKey): this {
    this.featureGates = [...this.featureGates, key as string];
    return this;
  }
}

/**
 * A view's handler answers its props, which gemi renders; it has no status or
 * headers of its own to give. Spread into props, an `HttpResponse` rendered the
 * view with `kind`, `body` and `status` for data, and no error anywhere.
 */
function assertNotHttpResponse<T>(data: T, viewPath: string): T {
  if (isHttpResponse(data)) {
    throw new Error(
      `The handler of view "${viewPath}" returned an HttpResponse. HttpResponse is for api routes; a view handler returns its props.`,
    );
  }
  return data;
}

/** Options for `ViewRoute.static()`. */
export interface StaticViewOptions {
  /**
   * A view path (a file under `app/views`, like any view) whose default export
   * renders the whole document — `<html>`, `<Head />`, `<body>` — in place of
   * the app's `RootLayout`. Its stylesheet replaces the app's: the page gets
   * the CSS this layout and the route's own views import, and none of what the
   * app's client entry imports.
   *
   * Left out, the page renders inside the app's `RootLayout` with the app's
   * stylesheet, exactly as a hydrated view would.
   */
  layout?: string;
  /**
   * The `Cache-Control` header the page is sent with, for example
   * `"public, max-age=60, s-maxage=600, stale-while-revalidate=86400"` to let a
   * CDN cache it. Left out, gemi sends none and the cache in front decides.
   *
   * Only the rendered page gets it — not a redirect, an error or the 404 a
   * missing record turns the request into — and only when the response sets
   * no cookie: a page whose handler or middleware set one is sent
   * `private, no-store` instead, so a shared cache never stores one visitor's
   * cookie and hands it to the next. A `Cache-Control` the handler set itself
   * (`req.ctx().headers`) wins over this option.
   */
  cacheControl?: string;
  /**
   * Mint the `session_id` cookie for a visitor who has none, as a hydrated view
   * does. Off by default: a static page is one body for everyone, and a
   * per-visitor `Set-Cookie` keeps a CDN from caching it. Turn it on when the
   * page's flags roll out by percentage to anonymous visitors (the rollout
   * subject is that cookie) and the page is not meant to be cached.
   */
  session?: boolean;
  /**
   * Set the `csrf_token` cookie, as a hydrated view does. Off by default, for
   * the same reason as `session`. Turn it on only when a form on this page
   * posts to a same-origin route behind `CSRFMiddleware`; a form that posts to
   * an api route with its own protection (a honeypot, a token in the body, an
   * `Origin` check) needs nothing from the page.
   */
  csrf?: boolean;
  /**
   * Client-side navigation between static pages (#865). Off by default, and
   * then the document is exactly what it was without it.
   *
   * On, the page ships a small runtime (about 2.5 KB gzip, with the island
   * loader it replaces; no React unless the page has islands) that follows
   * same-origin links by fetching the next page and swapping it in: title,
   * the head tags `Head`/`Meta` render and the body, re-hydrating the new
   * page's islands and unmounting the old ones. When the next page has
   * another layout, build, `version` or stylesheet, or anything fails, it is
   * an ordinary full page load. Without JavaScript, links are plain links.
   *
   * `true` is `{}`: the defaults below.
   */
  navigation?: boolean | StaticNavigationOptions;
  /**
   * A document script (#919): a small browser script, inlined once in the
   * page's `<head>`, that runs once per document and keeps running across
   * `navigation` swaps — a delegated listener on `document`, say.
   *
   * The name is a path under `app/views` without the suffix: `"site/clicks"`
   * is `app/views/site/clicks.script.ts` (or `.js`). It is bundled (imports
   * included) and minified by `gemi build`, and from source in dev. Allow it
   * under a strict CSP with `documentScriptCspHash(name)` from
   * `gemi/services`.
   *
   * A function picks it per request, after the handler; `null` or
   * `undefined` means none. The name is part of the page's navigation
   * identity, so a swap only happens between pages with the same script (or
   * none), and the script never runs twice in one document.
   */
  script?:
    | string
    | ((
        req: HttpRequest<any, any>,
      ) => string | null | undefined | Promise<string | null | undefined>);
}

/** `.static({ navigation: { … } })`. */
export interface StaticNavigationOptions {
  /**
   * Any string identifying what the page is built from beyond gemi's build:
   * a page whose version differs from the current one is loaded in full
   * rather than swapped in (a new publication with its own assets or theme,
   * say). Called per request, after the handler. Defaults to `""`, so only the
   * layout and the build decide.
   */
  version?: (req: HttpRequest<any, any>) => string | Promise<string>;
  /**
   * `"intent"` (default): fetch a link's page ahead when the pointer rests on
   * it (65 ms), it gets focus or a touch starts, into a small cache (10 pages,
   * 30 s), which the navigation then uses. Off when the visitor asked to save
   * data. `"none"`: fetch on click only.
   */
  prefetch?: "intent" | "none";
}

export class ViewRoute<Input, Output, Params> {
  middlewares: string[] = [];
  featureGates: string[] = [];
  /** @internal Set by `static()`. `null` for a hydrated view. */
  staticOptions: StaticViewOptions | null = null;
  private handler: (req: HttpRequest<Input, Params>) => Output;
  constructor(
    public viewPath: string,
    handler?:
      | CallbackHandler<Input, Output, Params>
      | [new () => Controller, ControllerMethods<any>],
  ) {
    if (!handler) {
      this.handler = (() => ({})) as any;
    } else if (typeof handler === "function") {
      this.handler = handler as any;
    } else {
      const [controller, methodName] = handler;
      this.handler = (req: HttpRequest<Input, Params>): Output => {
        const controllerInstance = new controller();
        return controllerInstance[methodName](req);
      };
    }
  }

  async run(req: HttpRequest<Input, Params>, path: string) {
    const data = assertNotHttpResponse(await this.handler(req), this.viewPath);

    return {
      [this.viewPath]: {
        ...data,
        breadcrumb: {
          label: (data as any)?.breadcrumb ?? "",
          href: path,
        },
      },
    };
  }

  middleware(middlewares: MiddlewareInput) {
    this.middlewares = toMiddlewareList(middlewares);
    return this;
  }

  /**
   * Serves this view as a static document: rendered on the server as usual,
   * but sent with no React on the client.
   *
   * The handler, middleware, redirects, `Query.prefetch`, `useQuery` reads,
   * `Head` metadata, dictionaries and status codes all work as for any view.
   * What changes is the document: gemi waits for the whole tree to settle
   * (no streaming) and sends it without the client entry, `modulepreload`s,
   * the `__GEMI_DATA__` payload, the theme script or React's streaming
   * scripts. A page with no islands ships no JavaScript at all.
   *
   * Interactive parts are islands — see `island()` in `gemi/client` — which
   * add one small loader plus each used island's own module.
   *
   * Because nothing hydrates, event handlers, effects and state in the view
   * never run in the browser. Links are plain `<a>`s (followed client-side
   * between static pages with `navigation`), and a client-side navigation
   * from a hydrated page to this route becomes a full page load.
   *
   * Returns `this`, so the route's type (and its `ViewPaths` entry) is
   * unchanged.
   */
  static(options: StaticViewOptions = {}): this {
    this.staticOptions = { ...options };
    return this;
  }

  /**
   * Hides this route behind a feature flag.
   *
   * When the flag is off the route behaves as though it does not exist — the
   * application's own `404` view, with a 404 status — rather than returning an
   * error page that confirms something is there.
   *
   * Returns `this`, so the route's type is unchanged and the path keeps its
   * entry in `ViewPaths`: `<Link>` and `Redirect.to` stay typed. That also means
   * the path is still in the route manifest the browser receives, so this gates
   * the *response*, not the route's existence. Declare the feature
   * `defineFeature({ serverOnly: true })` and keep unreleased routes out of the
   * client tree if the name itself is the secret.
   *
   * ## A `rollout` is not access control
   *
   * Gate on `active` — a feature nobody has switched on is unreachable, which is
   * the case this is for — or on a `when` that reads something the visitor
   * cannot choose, like the signed-in user.
   *
   * A `rollout` is neither, for an anonymous visitor. The subject is their
   * `session_id` cookie, which they supply; bucketing is a published pure
   * function of it, so they can compute one that lands inside any percentage and
   * send it. Signing the cookie would not fix this — they can equally well
   * discard it and ask for a fresh one until a signed id happens to land inside,
   * which for a 5% rollout is a couple of dozen requests. Nothing that hands out
   * identities on demand can restrict anything to a fraction of them.
   */
  feature(key: FeatureKey): this {
    this.featureGates = [...this.featureGates, key as string];
    return this;
  }
}

export class LayoutRoute<T extends ViewRoutes, Input, Output, Params> {
  children: new () => ViewRouter;
  middlewares: string[] = [];
  featureGates: string[] = [];
  /** @internal Set by `alwaysRun()`. */
  alwaysRuns = false;
  private handler: (req: HttpRequest<Input, Params>) => Output = (() => ({})) as any;
  constructor(
    public viewPath: string,
    handlerOrRoutes:
      | CallbackHandler<Input, Output, Params>
      | [new () => Controller, ControllerMethods<any>]
      | T,
    routes?: T,
  ) {
    if (typeof handlerOrRoutes === "function") {
      this.handler = handlerOrRoutes as any;
      this.children = class extends ViewRouter {
        routes = routes ?? ({} as T);
      };
    } else if (Array.isArray(handlerOrRoutes)) {
      const [controller, methodName] = handlerOrRoutes;
      this.handler = (req: HttpRequest<Input, Params>): Output => {
        const controllerInstance = new controller();
        return controllerInstance[methodName](req);
      };
      this.children = class extends ViewRouter {
        routes = routes ?? ({} as T);
      };
    } else {
      this.children = class extends ViewRouter {
        routes = handlerOrRoutes as T;
      };
      this.handler = () => ({}) as Output;
    }
  }

  async run(req: HttpRequest<Input, Params>, path: string) {
    const data = assertNotHttpResponse(await this.handler(req), this.viewPath);

    return {
      [this.viewPath]: {
        ...data,
        breadcrumb: {
          label: (data as any)?.breadcrumb ?? "",
          href: path,
        },
      },
    };
  }

  /**
   * Runs this layout's handler on every navigation underneath it, instead of
   * only when the client enters the layout.
   *
   * Costs a handler run per navigation, so reach for it when the layout's data
   * genuinely changes as the routes below it change. It is not a way to make a
   * handler-level access check reliable — use middleware for that, which runs
   * on every request regardless.
   */
  alwaysRun() {
    this.alwaysRuns = true;
    return this;
  }

  middleware(middlewares: MiddlewareInput) {
    this.middlewares = toMiddlewareList(middlewares);
    return this;
  }

  /**
   * Hides this route behind a feature flag.
   *
   * When the flag is off the route behaves as though it does not exist — the
   * application's own `404` view, with a 404 status — rather than returning an
   * error page that confirms something is there.
   *
   * Returns `this`, so the route's type is unchanged and the path keeps its
   * entry in `ViewPaths`: `<Link>` and `Redirect.to` stay typed. That also means
   * the path is still in the route manifest the browser receives, so this gates
   * the *response*, not the route's existence. Declare the feature
   * `defineFeature({ serverOnly: true })` and keep unreleased routes out of the
   * client tree if the name itself is the secret.
   *
   * ## A `rollout` is not access control
   *
   * Gate on `active` — a feature nobody has switched on is unreachable, which is
   * the case this is for — or on a `when` that reads something the visitor
   * cannot choose, like the signed-in user.
   *
   * A `rollout` is neither, for an anonymous visitor. The subject is their
   * `session_id` cookie, which they supply; bucketing is a published pure
   * function of it, so they can compute one that lands inside any percentage and
   * send it. Signing the cookie would not fix this — they can equally well
   * discard it and ask for a fresh one until a signed id happens to land inside,
   * which for a 5% rollout is a couple of dozen requests. Nothing that hands out
   * identities on demand can restrict anything to a fraction of them.
   */
  feature(key: FeatureKey): this {
    this.featureGates = [...this.featureGates, key as string];
    return this;
  }
}

/** What a `loadConfig` declares routes with: `r.view(...)`, `r.layout(...)`. */
export type RouteBuilder = Pick<ViewRouter, "view" | "layout" | "redirect" | "file">;

/** The routes of one site, for `this.dynamic(...)`. */
export interface DynamicConfig {
  /**
   * Names these routes. They are declared once per version and kept, for
   * every request that gets the same one, so it changes whenever they do and
   * no two configs share one: `` `${site.id}:${site.revision}` ``.
   */
  version: string;
  /**
   * Declares them, as a router does. Called for a version the process has not
   * got yet, so what it takes to read them belongs in here.
   */
  routes: () => ViewRoutes | Promise<ViewRoutes>;
}

/**
 * Chooses the routes for a request. `null` is no routes: the app's other
 * routes answer, or its `404`.
 */
export type LoadConfig = (
  req: HttpRequest<any, any>,
  r: RouteBuilder,
) => Promise<DynamicConfig | null> | DynamicConfig | null;

export interface DynamicOptions {
  /**
   * Every view the configs may name, layouts included: paths under
   * `app/views`. The app loads its views when it starts, before it has seen a
   * config, and a config that names another fails.
   */
  views: string[];
}

export class DynamicRoute {
  kind = "dynamic" as const;
  // @internal
  viewPath = "DYNAMIC";
  // @internal
  middlewares: string[] = [];
  featureGates: string[] = [];
  /** @internal */
  readonly views: string[];
  /** @internal */
  readonly load: LoadConfig;
  // Keeps the type apart from the other routes'.
  private readonly dynamic = true;

  constructor(load: LoadConfig, options: DynamicOptions) {
    if (!Array.isArray(options?.views)) {
      throw new Error(
        "this.dynamic(loadConfig, { views }) needs the views its configs may use: the app loads them when it starts.",
      );
    }
    this.load = load;
    this.views = options.views;
  }

  /** A mount is matched, never run: its config's routes are, in its place. */
  async run(): Promise<never> {
    throw new Error("The config of this.dynamic(...) was not loaded.");
  }

  /** Runs for every route of every config, before their own. */
  middleware(middlewares: MiddlewareInput) {
    this.middlewares = toMiddlewareList(middlewares);
    return this;
  }

  /** Hides every route of every config behind a feature flag. See `ViewRoute.feature`. */
  feature(key: FeatureKey): this {
    this.featureGates = [...this.featureGates, key as string];
    return this;
  }
}

export class ViewRouter {
  middlewares: string[] = [];
  featureGates: string[] = [];
  routes: ViewRoutes = {};

  public view<C extends new () => Controller, M extends ControllerMethods<C>>(
    viewPath: string,
    handler?: [C, M],
  ): ParseViewControllerHandler<C, M>;
  public view<Input, Output, Params>(
    viewPath: string,
    handler?: ViewHandler<Input, Output, Params>,
  ): ViewRoute<Input, Output, Params>;
  public view<C extends new () => Controller, M extends ControllerMethods<C>>(
    viewPath: string,
    handler?: [C, M] | ViewHandler<any, any, any>,
  ) {
    return new ViewRoute(viewPath, handler as any);
  }

  public file<C extends new () => Controller, M extends ControllerMethods<C>>(
    handler: [C, M],
  ): ParseFileControllerHandler<C, M>;
  public file<Input, Params>(
    handler: CallbackHandler<Input, FileOutput, Params>,
  ): FileRoute<Input, Params>;
  public file<C extends new () => Controller, M extends ControllerMethods<C>>(
    handler: [C, M] | CallbackHandler<any, FileOutput, any>,
  ) {
    return new FileRoute(handler as any);
  }

  // @ts-expect-error
  public redirect<C extends new () => Controller, M extends ControllerMethods<C>>(
    handler?: [C, M],
  ): ParseViewControllerHandler<C, M>;
  public redirect<Input, Output, Params>(
    handler?: ViewHandler<Input, Output, Params>,
  ): ViewRoute<Input, Output, Params>;
  public redirect<C extends new () => Controller, M extends ControllerMethods<C>>(
    handler?: [C, M] | ViewHandler<any, any, any>,
  ) {
    return new RedirectRoute(handler as any);
  }

  public layout<T extends ViewRoutes>(
    viewPath: string,
    handlerOrRoutes: T,
    routes?: T,
  ): LayoutRoute<T, any, any, any>;
  public layout<
    T extends ViewRoutes,
    C extends new () => Controller,
    M extends ControllerMethods<C>,
  >(viewPath: string, handlerOrRoutes: [C, M], routes?: T): ParseLayoutControllerHandler<T, C, M>;
  public layout<T extends ViewRoutes, Input, Output, Params>(
    viewPath: string,
    handlerOrRoutes: CallbackHandler<Input, Output, Params>,
    routes?: T,
  ): LayoutRoute<T, Input, Output, Params>;
  public layout<
    T extends ViewRoutes,
    C extends new () => Controller,
    M extends ControllerMethods<C>,
  >(viewPath: string, handlerOrRoutes: ViewHandler<any, any, any> | [C, M] | T, routes?: T) {
    return new LayoutRoute(viewPath, handlerOrRoutes as any, routes);
  }

  /**
   * Mounts routes that are data: `loadConfig` chooses them per request, and
   * they work as if they were written here (layouts, middleware, client-side
   * navigation). For an app whose pages its customers make.
   *
   * ```ts
   * "(site)/": this.dynamic(
   *   async (req, r) => {
   *     const site = await Site.ofHost(req.domain.host);
   *     if (!site) return null;
   *     return {
   *       version: `${site.id}:${site.revision}`,
   *       routes: () => site.routes(r),
   *     };
   *   },
   *   { views: ["site/Header", "site/Sidebar", "site/Page"] },
   * )
   * ```
   *
   * It answers the paths below it that no other route has.
   */
  public dynamic(loadConfig: LoadConfig, options: DynamicOptions): DynamicRoute {
    return new DynamicRoute(loadConfig, options);
  }
}

type ViewRouteParser<T, Prefix extends PropertyKey = ""> =
  T extends ViewRoute<infer Input, infer Output, infer Params>
    ? KeyAndValue<`view:${Prefix & string}`, ViewHandler<Input, Output, Params>>
    : never;

type LayoutRouteParser<T, Prefix extends PropertyKey = ""> =
  T extends LayoutRoute<infer Routes, infer I, infer O, infer P>
    ? RoutesParser<Routes, Prefix> | KeyAndValue<`layout:${Prefix & string}`, ViewHandler<I, O, P>>
    : never;

type ParsePrefixAndKey<
  P extends PropertyKey,
  K extends PropertyKey,
  U extends string = `${P & string}${K & string}`,
> = U extends "//"
  ? "/"
  : U extends `${infer T1}//${infer T2}`
    ? `${RemoveGroupPrefix<T1>}/${RemoveGroupPrefix<T2>}`
    : U extends `${infer T1}/${infer T2}/`
      ? `${RemoveGroupPrefix<T1>}/${RemoveGroupPrefix<T2>}`
      : RemoveGroupPrefix<U>;

type RouterInstanceParser<
  T extends new () => ViewRouter,
  Prefix extends PropertyKey = "",
> = RoutesParser<InstanceType<T>["routes"], Prefix>;

type RoutesParser<
  T extends ViewRoutes,
  Prefix extends PropertyKey = "",
  K extends keyof T = keyof T,
> = K extends any
  ? T[K] extends new () => ViewRouter
    ? RouterInstanceParser<T[K], ParsePrefixAndKey<Prefix, K>>
    : T[K] extends LayoutRoute<any, any, any, any>
      ? LayoutRouteParser<T[K], ParsePrefixAndKey<Prefix, K>>
      : T[K] extends FileRoute<any, any>
        ? never
        : T[K] extends ViewRoute<any, any, any>
          ? ViewRouteParser<T[K], ParsePrefixAndKey<Prefix, K>>
          : never
  : never;

export type CreateViewRPC<
  T extends ViewRouter,
  Prefix extends PropertyKey = "",
> = KeyAndValueToObject<RoutesParser<T["routes"], Prefix>>;
