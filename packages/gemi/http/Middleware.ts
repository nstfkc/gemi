import { HttpRequest } from "./HttpRequest";

/**
 * What a middleware's `run()` returns: nothing, or an object (merged with what
 * the middleware before it returned) to let the request go on; a `Response` to
 * answer the request with it as is, whatever its status (#1481). Throwing a
 * `RequestBreakerError` refuses it, as before.
 */
export type MiddlewareResult = Record<string, any> | Response | void;

export class Middleware<T extends Record<string, any> = Record<string, any>> {
  /**
   * Run this middleware even when one before it in the chain refused the
   * request, so the headers it sets reach the refusal (a `body-limit` 413, a
   * `rate-limit` 429, an `auth` 401). `CorsMiddleware` sets it, and so should
   * an app's own middleware that only adds response headers such as CORS.
   *
   * Such a middleware must not refuse, read the body, or rely on what the
   * middleware before it returned: after a refusal it runs on a request that
   * will not reach the handler. One that throws then is logged and ignored.
   */
  static runsOnRefusal = false;

  config: T = {} as T;
  constructor(protected req: HttpRequest) {}
  /**
   * Return nothing (or `{}`) to pass the request on. Return a `Response` to
   * answer with it and skip the route and the rest of the chain (except
   * `runsOnRefusal` middleware): a 404 page of your own, a redirect, any
   * status. The headers and cookies set on the request context are merged
   * into it, the Response's own winning.
   */
  run(..._args: any[]): MiddlewareResult | Promise<MiddlewareResult> {
    return {};
  }

  static configure<T extends Middleware<any>>(
    this: new (req: HttpRequest<any, any>) => T,
    config: T["config"],
  ) {
    const self = this as any;
    return class extends self {
      config = config;
    } as any;
  }
}
