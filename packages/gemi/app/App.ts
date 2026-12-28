import type { Kernel } from "../kernel";
import type { CarriedContext } from "../http/requestContext";
import { isApiPath } from "../services/router/apiPath";
import type { ClientBuild } from "../services/router/routeParts";
import type { SocketHub } from "../services/broadcast/SocketHub";

/** What the servers use of the broadcast `SocketHub`. */
export type SocketTransport = Pick<
  SocketHub,
  "matches" | "upgrade" | "websocket" | "socketOptions" | "start" | "shutdown"
>;

interface AppParams {
  kernel: new () => Kernel;
  onException?: (error: Error) => void;
}

export class App {
  private kernel: Kernel;
  public onException?: (error: Error) => void;

  constructor(params: AppParams) {
    this.kernel = new params.kernel();
    this.kernel.boot.call(this.kernel);
    this.onException =
      params.onException ??
      ((error: Error) => {
        console.error("Unhandled exception in App:", error);
      });
  }

  // Every service this class touches is resolved through a `this.kernel.*`
  // accessor rather than by importing the service class and calling `app()`
  // here. That is deliberate: the built bin (`dist/bin/gemi.js`) bundles its own
  // copy of gemi, while the app's Kernel is loaded from source and resolves
  // `gemi/*` to the source modules — so the two copies have *different*
  // `kernelContext` AsyncLocalStorage instances and different `Application`
  // class objects. A method call on the Kernel executes in the app's copy and
  // reads the app's container; a resolution attempted here would not. Service
  // *tokens* still cross the boundary safely (they are plain strings), which is
  // why `kernel.resolve()` works from either side.
  public async waitForBoot() {
    await this.kernel.waitForBoot();
  }

  public getComponentTree() {
    return this.kernel.viewRoutes().componentTree;
  }

  // Every host group's views, not just the root's: the servers load these
  // modules up front, and a view only an `admin.` group routes to still has
  // to be among them.
  public getFlatComponentTree() {
    const views = new Set<string>();
    for (const dispatcher of this.kernel.domains().viewDispatchers()) {
      for (const view of dispatcher.flatComponentTree) {
        views.add(view);
      }
    }
    return Array.from(views);
  }

  /**
   * The client build's files per view, for the parts of the route table the
   * documents and navigations carry. The servers set it before they serve.
   */
  public setClientBuild(build: ClientBuild) {
    for (const dispatcher of this.kernel.domains().viewDispatchers()) {
      dispatcher.clientBuild = build;
    }
  }

  /**
   * The views gemi's own routes need from `app/views`, by name, with the
   * config that requires each (#1040), for the servers' existence check.
   */
  public getRequiredViews(): Record<string, string> {
    const views: Record<string, string> = {};
    for (const dispatcher of this.kernel.domains().viewDispatchers()) {
      Object.assign(views, dispatcher.requiredViews);
    }
    return views;
  }

  /**
   * The hosts the dev server's Vite may answer, besides the ones it always
   * admits (`localhost`, `*.localhost`, IP addresses): the `route.domains`
   * root, its subdomains and `route.domains.devHosts`. `true`, any host, only
   * when the app sets `devHosts: true` itself. Custom domains are not let
   * through on their own: the dev server cannot tell a real one from a host
   * name pointed at it by DNS rebinding, even less so with `custom.fallback`.
   */
  public devAllowedHosts(): true | string[] {
    const { resolver } = this.kernel.domains();
    if (!resolver) {
      return [];
    }
    if (resolver.devHosts === true) {
      return true;
    }
    return [`.${resolver.root}`, ...resolver.devHosts];
  }

  /**
   * The broadcast WebSocket endpoint the servers wire into `Bun.serve`, or
   * `null` when the app has no `route.channels`. Typed structurally: the hub
   * belongs to the app's copy of gemi (see the note above).
   */
  public sockets(): SocketTransport | null {
    return this.kernel.sockets.call(this.kernel);
  }

  /**
   * Applies `route.domains.trustProxy`'s `clientIpHeader` and, failing that,
   * `GEMI_CLIENT_IP_HEADER` (with or without `route.domains`): on a request
   * that carries a proxy's secret, the address its header names becomes
   * the one in `X-Forwarded-For`. The servers call it right after settling
   * `X-Forwarded-For` (`GEMI_TRUST_PROXY`) and before anything reads it —
   * the socket upgrade and the global middleware included. `fetch` calls it
   * too, for a caller that is not one of the servers. Idempotent.
   */
  public applyTrustedClientIp(req: Request) {
    this.kernel.domains().applyClientIp(req);
  }

  /**
   * Whether the api answers `req`: a path under `/api`, or one its host
   * group's `unprefixedRouter` declares (#1426). The servers shape their
   * last-resort 500 by it (#1434). A host that fails to resolve falls back
   * to the path alone, so the 500 is always answered.
   */
  public async servesApi(req: Request): Promise<boolean> {
    try {
      return await this.kernel.run.call(this.kernel, () => this.kernel.domains().servesApi(req));
    } catch {
      return isApiPath(new URL(req.url).pathname);
    }
  }

  /**
   * How the servers serve static files to `req`'s host (#1015): whether the
   * files copied out of `public/` are served, and whether a miss under
   * `/assets` reaches the routes, and whether `/assets` files are sent with
   * `Access-Control-Allow-Origin: *` (#1311). Resolves the host only when a
   * `route.domains` group sets one of them differently from the root.
   */
  public async staticFiles(
    req: Request,
  ): Promise<{ publicFiles: boolean; assetRoutes: boolean; assetCors?: boolean }> {
    return this.kernel.run.call(this.kernel, () => this.kernel.domains().staticFiles(req));
  }

  public getRouteManifest() {
    return this.kernel.viewRoutes().routeManifest;
  }

  // Requests `withGlobalMiddleware` already ran the global middleware for, so
  // `fetch` inside it does not run the list a second time, and can still hand
  // the route what the list carried. Keyed by the Request object: the servers
  // hand `fetch` the same one they gated.
  private globallyGated = new WeakMap<Request, CarriedContext | null>();

  /**
   * Runs the `global` middleware list, then `next` — what the servers put in
   * front of everything they serve, so the list covers static files, which
   * never reach `fetch`, as well as routes. A refusal is answered without
   * calling `next`. A global middleware that throws something other than a
   * break is answered by `onError` rather than by `next`, since a gate that
   * failed must not let a static file through.
   */
  public async withGlobalMiddleware(
    req: Request,
    next: (req: Request) => Promise<Response>,
    onError: (err: unknown) => Response | Promise<Response>,
  ): Promise<Response> {
    let outcome: Awaited<ReturnType<Kernel["globalMiddleware"]>>;
    try {
      outcome = await this.kernel.run.call(this.kernel, () => this.kernel.globalMiddleware(req));
    } catch (err) {
      return await onError(err);
    }
    if (outcome.refusal) {
      return outcome.refusal;
    }
    this.globallyGated.set(req, outcome.carried);
    return outcome.apply(await next(req));
  }

  public async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    return this.kernel.run.call(this.kernel, async () => {
      // Repeated from the servers, for a caller that is not one of them.
      this.applyTrustedClientIp(req);
      // Run here too for a caller that is not one of the servers, a test or an
      // app's own `Bun.serve`, so the list is not skipped by calling `fetch`.
      const gated = this.globallyGated.has(req);
      const outcome = gated ? null : await this.kernel.globalMiddleware(req);
      const carried = gated ? this.globallyGated.get(req) : outcome.carried;
      if (outcome?.refusal) {
        return outcome.refusal;
      }
      // The MCP endpoint, and its OAuth endpoints, on the host it is
      // configured for. Ahead of routing, so no route can shadow it, and after
      // the global middleware, which covers it as it covers everything.
      const mcp = this.kernel.mcpHttp();
      if (mcp) {
        const answered = await mcp.handle(req);
        if (answered) {
          return outcome ? outcome.apply(answered) : answered;
        }
      }
      const domains = this.kernel.domains();
      const dispatchers = (await domains.ask(req)) ?? (await domains.route(req));
      if (dispatchers instanceof Response) {
        return outcome ? outcome.apply(dispatchers) : dispatchers;
      }
      if (!dispatchers) {
        const unknown = new Response("Unknown host", { status: 404 });
        return outcome ? outcome.apply(unknown) : unknown;
      }
      // `/api`, then the paths the group's `unprefixedRouter` declares, ahead
      // of its views (#1426), then the views.
      const result = isApiPath(url.pathname)
        ? await dispatchers.api.handleApiRequest(req, carried)
        : dispatchers.api.servesUnprefixed(url.pathname)
          ? await dispatchers.api.unprefixed!.handleApiRequest(req, carried)
          : await dispatchers.view.handleViewRequest(req, carried);
      if (!outcome) {
        return result;
      }
      // A document comes back as a render function the server calls with its
      // manifests, and the Response only exists once it has.
      if (typeof result === "function") {
        const render = result as (...args: any[]) => Promise<Response>;
        return (async (...args: any[]) => outcome.apply(await render(...args))) as any;
      }
      return outcome.apply(result);
    });
  }

  public dispatchJob(jobName: string, args: string) {
    const kernelRun = this.kernel.run.bind(this.kernel);
    return kernelRun(() => {
      return this.kernel.queue().dispatchJob(jobName, args);
    });
  }

  /** Every provider's `shutdown()`; see `Kernel.shutdown`. */
  public shutdown(options?: { timeoutMs?: number }) {
    return this.kernel.shutdown(options);
  }

  public destroy() {
    this.kernel.destroy();
  }

  public clone() {
    return Object.assign(Object.create(Object.getPrototypeOf(this)), this);
  }
}

export type FetchHandler = InstanceType<typeof App>["fetch"];
