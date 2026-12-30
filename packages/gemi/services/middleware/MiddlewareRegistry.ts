import { HttpRequest, Middleware } from "../../http";
import { RespondWith } from "../../http/Error";
import { BodyLimitMiddleware } from "../../http/BodyLimitMiddleware";
import { CacheMiddleware } from "../../http/CacheMiddleware";
import { CorsMiddleware } from "../../http/CorsMiddleware";
import { CSRFMiddleware } from "../../http/CSRFMiddleware";
import { RateLimitMiddleware } from "../../http/RateLimitMiddleware";
import { SameSiteBounceMiddleware } from "../../http/SameSiteBounceMiddleware";
import {
  hasBodyLimit,
  parseByteSize,
  setBodyLimit,
  type RouteBodyLimitDefault,
} from "../../http/bodyLimit";
import type { MiddlewareConfig } from "../../http/middleware-config";
import type { RouterMiddleware } from "../../http/Router";
import { isConstructor } from "../../internal/isConstructor";

function transformMiddleware(input: (string | Function)[]) {
  const map = new Map();
  for (const middleware of input) {
    if (typeof middleware === "string") {
      const [alias, params = ""] = middleware.split(":");
      if (alias.startsWith("-")) {
        if (map.has(alias.replace("-", ""))) {
          map.delete(alias.replace("-", ""));
        }
      } else {
        map.set(alias, params.split(",").filter(Boolean));
      }
    } else {
      map.set(middleware, []);
    }
  }
  return map;
}

/**
 * Aliases that work without an entry in the app's `aliases`, which replace them
 * when they name the same alias. Only for middleware whose absence would be
 * silent and unsafe: an unknown alias is skipped, so a `body-limit:64kb` on a
 * public route that the app forgot to register would bound nothing.
 */
function builtinAliases(uploadBodyLimit: number): Record<string, new (req: HttpRequest) => Middleware> {
  return {
    // Configured with the upload default, for `body-limit:upload`.
    "body-limit": BodyLimitMiddleware.configure({ uploadLimit: uploadBodyLimit }),
  };
}

export class MiddlewareRegistry {
  static token = "middleware";

  /**
   * `config.bodyLimit` in bytes, or `null` when the default is off (`null` or
   * `"none"`). Parsed once, here, so an invalid size stops the server at boot.
   */
  readonly defaultBodyLimit: number | null;
  /** `config.uploadBodyLimit` in bytes. */
  readonly uploadBodyLimit: number;
  private readonly builtinAliases: Record<string, new (req: HttpRequest) => Middleware>;

  constructor(public config: Required<MiddlewareConfig>) {
    const defaultBodyLimit =
      config.bodyLimit === null || config.bodyLimit === undefined
        ? null
        : parseByteSize(config.bodyLimit);
    this.defaultBodyLimit = defaultBodyLimit === Infinity ? null : defaultBodyLimit;
    this.uploadBodyLimit = parseByteSize(config.uploadBodyLimit ?? "50mb");
    this.builtinAliases = builtinAliases(this.uploadBodyLimit);
  }

  get aliases(): Record<string, new (req: HttpRequest) => Middleware> {
    return { ...this.builtinAliases, ...this.config.aliases };
  }

  /**
   * Installs the app-wide `bodyLimit` on an api request that has no limit yet:
   * `uploadBodyLimit` instead on a route that asks for the upload default (an
   * agent's `upload`), and nothing on one that bounds its own body (an
   * agent's `stream`). Its `Content-Length` is checked when the body is read
   * rather than now, so a route's own `body-limit`, which runs after this, can
   * still raise it, and so can a schema with file rules
   * (`raiseDefaultBodyLimitForUpload`).
   */
  applyDefaultBodyLimit(request: Request, routeDefault?: RouteBodyLimitDefault) {
    if (this.defaultBodyLimit === null || routeDefault === "none" || hasBodyLimit(request)) {
      return;
    }
    const limit =
      routeDefault === "upload"
        ? Math.max(this.defaultBodyLimit, this.uploadBodyLimit)
        : this.defaultBodyLimit;
    setBodyLimit(request, limit, { checkDeclared: false, uploadLimit: this.uploadBodyLimit });
  }

  /**
   * Throws on a `global` entry that would not run. A route's unknown alias is
   * skipped silently, which is survivable there; a global middleware is
   * usually a gate for the whole origin, and a typo in its alias would leave
   * every request ungated with nothing saying so. A `-alias` has nothing to
   * cancel in a list that nothing is inherited into.
   */
  assertGlobalMiddleware() {
    for (const entry of this.config.global) {
      if (typeof entry !== "string") {
        continue;
      }
      const [alias] = entry.split(":");
      if (alias.startsWith("-")) {
        throw new Error(
          `Global middleware "${entry}" cancels an alias, but nothing is inherited into the global list. Remove it.`,
        );
      }
      if (!this.aliases[alias]) {
        throw new Error(
          `Global middleware "${alias}" is not a registered alias. Add it to \`aliases\` in the middleware config, or list the class itself.`,
        );
      }
    }
  }

  /**
   * The `global` list, run the way a route's list is.
   *
   * It does not re-check the list: `MiddlewareServiceProvider.boot` has
   * already thrown on a bad entry, a boot failure stops `gemi start`, and the
   * config is not written to afterwards. This runs on every request the server
   * takes, static files included, so the check belongs at boot and only there.
   */
  public runGlobalMiddleware() {
    return this.runMiddleware(this.config.global);
  }

  /**
   * The middleware classes a list stands for, in the order `runMiddleware`
   * would build them, with each alias's params: a later entry of an alias
   * replaces its params, a `-alias` removes it, and an unknown alias is
   * skipped. A function entry (a router's inline middleware) is left out:
   * it has no class to tell what it is. For code that runs part of a route's
   * chain on its own, as `McpEndpoint` runs a route's rate limits.
   */
  public resolve(
    middleware: (string | RouterMiddleware | (new (req: HttpRequest) => Middleware))[],
  ): { Middleware: new (req: HttpRequest) => Middleware; params: string[] }[] {
    const aliases = this.aliases;
    const out: { Middleware: new (req: HttpRequest) => Middleware; params: string[] }[] = [];
    for (const [key, params] of transformMiddleware(middleware).entries()) {
      if (typeof key === "string") {
        if (aliases[key]) out.push({ Middleware: aliases[key], params });
      } else if (isConstructor(key)) {
        out.push({ Middleware: key as new (req: HttpRequest) => Middleware, params: [] });
      }
    }
    return out;
  }

  /**
   * The entries that can turn a visitor away from a page, or that no one can
   * tell about: the app's own middleware, functions, `auth`. Left out are what
   * `runMiddleware` would skip (an unknown alias, one a `-alias` cancels) and
   * gemi's own that says nothing about who may see the page, such as `cache`
   * and `rate-limit`. Aliases are spelled one way, so equal guards are equal.
   */
  public guards(
    middleware: (string | RouterMiddleware | any)[],
  ): (string | RouterMiddleware | any)[] {
    const aliases = this.aliases;
    const guards: (string | RouterMiddleware | any)[] = [];
    for (const [key, params] of transformMiddleware(middleware).entries()) {
      const Entry = typeof key === "string" ? aliases[key] : key;
      if (!Entry || !canRefuse(Entry)) continue;
      guards.push(typeof key === "string" && params.length > 0 ? `${key}:${params}` : key);
    }
    return guards;
  }

  /**
   * Runs a middleware list in order, merging what each returns.
   *
   * When one throws — a refusal such as a `body-limit` 413 or a `rate-limit`
   * 429, or anything else — the middleware after it that declare
   * `static runsOnRefusal = true` (`CorsMiddleware`) still run before the
   * error goes on, so the headers they set reach the refusal. Without that, a
   * `cors` listed after the middleware that refused, which is where a router's
   * inherited middleware puts it, left the refusal without CORS headers, and
   * the browser reported a network error instead of the status.
   *
   * A middleware that returns a `Response` ends the chain the same way, and
   * the request is answered with that Response as is (`RespondWith`).
   */
  public runMiddleware(
    middleware: (string | RouterMiddleware | (new (req: HttpRequest) => Middleware))[],
  ) {
    const req = new HttpRequest();
    const aliases = this.aliases;
    const chain: { run: () => any; runsOnRefusal: boolean }[] = [];
    for (const [key, params] of transformMiddleware(middleware).entries()) {
      if (typeof key === "string") {
        const Middleware = aliases[key];
        if (Middleware) {
          const middleware = new Middleware(req);
          chain.push({
            run: () => middleware.run.call(middleware, ...params),
            runsOnRefusal: runsOnRefusal(Middleware),
          });
        }
      } else if (isConstructor(key)) {
        const middleware = new key(req);
        chain.push({ run: middleware.run.bind(middleware), runsOnRefusal: runsOnRefusal(key) });
      } else {
        chain.push({ run: key as () => any, runsOnRefusal: false });
      }
    }

    return (async () => {
      let result = {};
      for (let i = 0; i < chain.length; i++) {
        let output: unknown;
        try {
          output = await chain[i].run();
        } catch (err) {
          await runAfterRefusal(chain.slice(i + 1));
          throw err;
        }
        // A middleware that returns a Response answers the request with it
        // (#1481), as a `RespondWith` thrown there would: the route and the
        // rest of the chain do not run, except `runsOnRefusal` middleware.
        if (output instanceof Response) {
          await runAfterRefusal(chain.slice(i + 1));
          throw new RespondWith(output);
        }
        result = { ...result, ...(output as object) };
      }
      return result;
    })();
  }
}

/** gemi's middleware that is about the response or the request, not the visitor. */
const NOT_GUARDS = [
  BodyLimitMiddleware,
  CacheMiddleware,
  CorsMiddleware,
  CSRFMiddleware,
  SameSiteBounceMiddleware,
];

function canRefuse(Entry: any): boolean {
  if (Entry === RateLimitMiddleware || Entry.prototype instanceof RateLimitMiddleware) return false;
  // `configure()` makes a subclass. One with a `run` of its own is the app's.
  return !NOT_GUARDS.some((Own) => Entry.prototype?.run === Own.prototype.run);
}

function runsOnRefusal(middleware: unknown): boolean {
  return (middleware as { runsOnRefusal?: unknown })?.runsOnRefusal === true;
}

/**
 * The `runsOnRefusal` middleware left in a chain that was refused. One that
 * throws itself is logged and skipped: the refusal already decided the answer.
 */
async function runAfterRefusal(rest: { run: () => any; runsOnRefusal: boolean }[]) {
  for (const entry of rest) {
    if (!entry.runsOnRefusal) {
      continue;
    }
    try {
      await entry.run();
    } catch (err) {
      console.error(err);
    }
  }
}
