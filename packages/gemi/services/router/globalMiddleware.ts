import { app } from "../../foundation/app";
import { GEMI_REQUEST_BREAKER_ERROR } from "../../http/Error";
import { HttpRequest } from "../../http/HttpRequest";
import { type CarriedContext, RequestContext } from "../../http/requestContext";
import { isPolicyDeniedError, isRecordNotFoundError } from "../../orm/errors";
import { MiddlewareRegistry } from "../middleware/MiddlewareRegistry";
import { breakResponse, mergeContextIntoResponse } from "./ApiRouteDispatcher";
import { isApiPath } from "./apiPath";
import { DomainRouter } from "./DomainRouter";
import { isViewDataPath } from "./matchViewRoute";
import { notFoundResponse } from "./notFound";
import { policyDeniedResponse, policyDeniedView } from "./policyDenied";
import { privateWhenSettingCookies, sharedCacheable } from "./staticCache";
import { pageUrlOf, viewBreakResponse, viewDataBreakResponse } from "./ViewRouteDispatcher";

export interface GlobalMiddlewareOutcome {
  /** The response that ends the request, when a global middleware refused it. */
  refusal: Response | null;
  /**
   * Puts the headers and cookies the global middleware set on the request
   * context onto the response the request ends with. The response's own
   * headers win; the context only fills gaps, as it does for route middleware.
   * Cookies are left off a response a shared cache may store (see
   * `sharedCacheable`).
   */
  apply(response: Response): Response;
  /**
   * The user the list left on its context, for the route's context to start
   * from. `null` when there is no list, or it refused.
   */
  carried: CarriedContext | null;
}

const noCookies = new Set<string>();

const passThrough: GlobalMiddlewareOutcome = {
  refusal: null,
  apply: (response) => response,
  carried: null,
};

/**
 * Runs the `global` middleware list for one incoming request, before anything
 * is routed and before a static file is served. Called from `App`, once per
 * request (see `App.withGlobalMiddleware`), inside the kernel scope.
 *
 * It opens a request scope of its own. The router has not run, so the
 * `HttpRequest` a global middleware gets has no params and an empty
 * `routePath`, and its `kind` is read off the url the way `App.fetch` picks a
 * dispatcher. The scope is not the one the route later runs in: the route's
 * dispatcher opens a fresh one, as it always has. Three things cross over.
 * Headers and cookies reach the response through `apply`; the request state
 * the list set (`req.state`, #887) is `carried` into the route's request; and
 * so is the user, so a gate that looked the user up does
 * not make `auth` or `Auth.user()` look them up again. Both trust a user they
 * find on the context without checking it against a session or asking for a
 * token, so whatever a global middleware sets is treated as authenticated by
 * the route — which is what lets one sign a user in by SSO header or API key
 * (#577), and why it must set only a user it has verified. The rest stays
 * behind:
 * the locale, because the dispatchers decide it for the route, from its url,
 * and the feature evaluations, made against a request with no route and maybe
 * before a user was known.
 *
 * A break answers the way the same break from a route middleware would for
 * that url: the api's JSON for `/api` and for a path an `unprefixedRouter`
 * of the host's group declares (#1434), the `.json` navigation's body for view
 * data, and the page response otherwise, static files included. A policy
 * denial is the same 403 the dispatchers give. Anything else is thrown, and
 * the caller answers it as the server's 500.
 */
export async function runGlobalMiddleware(req: Request): Promise<GlobalMiddlewareOutcome> {
  const registry = app(MiddlewareRegistry);
  if (registry.config.global.length === 0) {
    return passThrough;
  }

  const { pathname } = new URL(req.url);
  const isApi = await servedByApi(req, pathname);
  const httpRequest = new HttpRequest(req, {}, isApi ? "api" : "view", "");

  return await RequestContext.run(httpRequest, async () => {
    const ctx = RequestContext.getStore();
    // Held past `destroy()` below, which only drops the store's references.
    const { headers, cookies } = ctx;
    const apply = (response: Response) => {
      if (!sharedCacheable(response)) {
        const merged = mergeContextIntoResponse(response, headers, cookies);
        // A `Cache-Control` from the global list (`cache:public` there) only
        // meets a page's own cookies here, so the view dispatcher could not
        // lower it: a page that sets a cookie is never left publicly
        // cacheable (#1098). An api response is left as it was.
        return isApi ? merged : lowerToPrivate(merged, pathname);
      }
      const withoutCookies = new Headers(headers);
      withoutCookies.delete("Set-Cookie");
      return mergeContextIntoResponse(response, withoutCookies, noCookies);
    };

    try {
      await registry.runGlobalMiddleware();
      return { refusal: null, apply, carried: { user: ctx.user, state: httpRequest.state } };
    } catch (err) {
      const isViewData = !isApi && isViewDataRequest(pathname);
      if (err?.kind === GEMI_REQUEST_BREAKER_ERROR) {
        const refusal = isApi
          ? breakResponse(err.payload.api)
          : isViewData
            ? viewDataBreakResponse(err.payload.viewData ?? err.payload.api, pageUrlOf(new URL(req.url)))
            : viewBreakResponse(err.payload.view);
        return { refusal: apply(refusal), apply, carried: null };
      }
      // A global middleware that resolves the request's tenant or workspace by
      // an id from the url asks the same question a route handler does, and a
      // miss is the same 404. Only for the two json-shaped requests here: a
      // full page load should render the application's `404` view rather than
      // a bare body, and that is #614's to do.
      if (isRecordNotFoundError(err) && (isApi || isViewData)) {
        return { refusal: apply(notFoundResponse()), apply, carried: null };
      }
      if (isPolicyDeniedError(err)) {
        console.error(err);
        const refusal =
          isApi || isViewData ? policyDeniedResponse() : viewBreakResponse(policyDeniedView());
        return { refusal: apply(refusal), apply, carried: null };
      }
      throw err;
    } finally {
      ctx.destroy();
    }
  });
}

/**
 * Whether a refused view request asks for a view's data. Only a `.json` path
 * can, and only then is the router consulted (#1277): the host is not
 * resolved yet, so a file route at the literal `.json` path in any domain
 * group is that file, not view data (#1275). A kernel with no route config
 * (one that only configures middleware) has no routes to consult and reads
 * every `.json` path as view data.
 */
function isViewDataRequest(pathname: string): boolean {
  if (!pathname.endsWith(".json")) {
    return false;
  }
  const config = app().config;
  if (!config.get("route.api") || !config.get("route.view")) {
    return true;
  }
  return app(DomainRouter)
    .viewDispatchers()
    .every((view) => isViewDataPath(view.flatViewRoutes, pathname));
}

/**
 * Whether the api answers `req`: `/api`, or a path its host group's
 * `unprefixedRouter` declares (#1434), so a break there is the api's JSON.
 * A host that fails to resolve is left to the router, which asks again and
 * fails the same way; here it only means the page shape.
 */
async function servedByApi(req: Request, pathname: string): Promise<boolean> {
  if (isApiPath(pathname)) {
    return true;
  }
  if (!app().config.get("route.api")) {
    return false;
  }
  try {
    return await app(DomainRouter).servesApi(req);
  } catch {
    return false;
  }
}

/** `privateWhenSettingCookies` on a response, whose headers may be immutable. */
function lowerToPrivate(response: Response, pathname: string) {
  if (!sharedCacheable(response) || response.headers.getSetCookie().length === 0) {
    return response;
  }
  try {
    privateWhenSettingCookies(response.headers, pathname);
    return response;
  } catch {
    // A Response from fetch() has immutable headers.
    const headers = new Headers(response.headers);
    privateWhenSettingCookies(headers, pathname);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
