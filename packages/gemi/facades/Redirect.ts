import type { UrlParser, ViewPaths } from "../client/types";
import { RequestBreakerError } from "../http/Error";
import { applyParams } from "../utils/applyParams";

class RedirectError extends RequestBreakerError {
  constructor(path: string, status = 307) {
    super("Redirect error");
    this.name = "RedirectError";
    this.payload = {
      api: {
        status: 200,
        data: {},
        directive: { kind: "Redirect", path },
      },
      view: {
        status,
        headers: {
          "Cache-Control":
            "private, no-cache, no-store, max-age=0, must-revalidate",
          Location: path,
        },
      },
    };
  }
}

type Options<T extends ViewPaths> = UrlParser<T> extends Record<string, never>
  ? {
      search?: Record<string, string | number | boolean | undefined | null>;
      status?: number;
      permanent?: boolean;
    }
  : {
      search?: Record<string, string | number | boolean | undefined | null>;
      params: UrlParser<T>;
      status?: number;
      permanent?: boolean;
    };

export class Redirect {
  static to<T extends ViewPaths>(
    path: T,
    ...args: UrlParser<T> extends Record<string, never>
      ? [options?: Options<T>]
      : [options: Options<T>]
  ) {
    const [options = {}] = args;
    const {
      search = {},
      params = {},
      permanent,
      status,
    } = {
      params: {},
      // No default status here: it would hide `permanent` (#1440).
      status: undefined as number | undefined,
      permanent: false,
      ...options,
    };
    const searchParams = new URLSearchParams(search).toString();
    throw new RedirectError(
      // `applyParams` strips a trailing slash, so the root collapses to `""`
      // and `filter(Boolean)` then drops it — an empty `Location`. Reachable
      // with nothing stranger than `Redirect.to(Auth.intendedUrl())`, which
      // returns `/` when there is no page to go back to.
      [applyParams(path, params) || "/", searchParams.toString()]
        .filter(Boolean)
        .join("?"),
      // 308, not 301: a permanent redirect keeps the method, as the default
      // 307 does. An explicit `status` wins over `permanent`.
      status ?? (permanent ? 308 : 307),
    );
  }

  static external(url: string, status = 307) {
    throw new RedirectError(url, status);
  }
}
