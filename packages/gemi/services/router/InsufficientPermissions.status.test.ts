import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createElement } from "react";

import { createRoot } from "../../client/createRoot";

import { App } from "../../app/App";
import { AuthManager } from "../../auth/AuthManager";
import { UserProvider } from "../../auth/UserProvider";
import type { FindSessionArgs, SessionWithUser } from "../../auth/types";
import { Auth } from "../../facades/Auth";
import { ApiRouter } from "../../http/ApiRouter";
import { InsufficientPermissionsError } from "../../http/errors";
import { ViewRouter } from "../../http/ViewRouter";
import { Kernel } from "../../kernel";
import { isSystemScope } from "../../orm/context";
import { applyPolicies, currentUser, policyContext } from "../../orm/policy";
import { ServiceProvider } from "../../support/ServiceProvider";

/**
 * What `Auth.guard()` answers, through a whole `App`, on each of the three
 * shapes of request it can refuse (#542): an api route, a `.json` view
 * navigation and a full page load. The api route answers from `payload.api`,
 * so `apiStatus` moves it. Since #726 a view route renders the app's `404`
 * view for the refusal: a page load under a 403, a `.json` navigation as
 * `is404` in a 200 envelope.
 */

process.env.SECRET ??= "insufficient-permissions-status-test-secret";

// Far from both ends, so `getSession` neither expires nor slides it.
const LIVE = {
  expiresAt: new Date(Date.now() + 365 * 86_400_000),
  absoluteExpiresAt: new Date(Date.now() + 365 * 86_400_000),
};

class StubUsers extends UserProvider {
  async findSession(args: FindSessionArgs): Promise<SessionWithUser | null> {
    return args.token === "v2.tok-bob"
      ? ({ token: args.token, ...LIVE, user: { id: 2, name: "bob" } } as any)
      : null;
  }
}

class StubAuthProvider extends ServiceProvider {
  register() {
    this.app.singleton(AuthManager, () => new AuthManager({}, new StubUsers()));
  }
}

const refuse = () => Auth.guard(() => false);

class RootApiRouter extends ApiRouter {
  routes = {
    "/admin": this.get(async () => {
      await refuse();
      return {};
    }),
    // A predicate that reads a model the policy refuses, rather than returning
    // false: the denial propagates out of `guard` as itself.
    "/admin-by-policy": this.get(async () => {
      await Auth.guard(() => {
        applyPolicies(
          [{ before: () => false }],
          policyContext("Order", "findMany", currentUser(), isSystemScope()),
          {},
        );
        return true;
      });
      return {};
    }),
  };
}

class RootViewRouter extends ViewRouter {
  routes = {
    "/admin": this.view("Admin", async () => {
      await refuse();
      return { Admin: {} };
    }),
  };
}

class AppKernel extends Kernel {
  protected providers = [StubAuthProvider];
  config = {
    route: {
      api: { rootRouter: RootApiRouter },
      view: { root: createRoot(() => createElement("div")), rootRouter: RootViewRouter },
    },
  };
}

const app = new App({ kernel: AppKernel });
const bob = { Cookie: "access_token=v2.tok-bob" };

async function status(path: string) {
  const result: unknown = await app.fetch(new Request(`http://gemi.dev${path}`, { headers: bob }));
  if (typeof result === "function") {
    // A page load renders, the `404` view here.
    const res: Response = await (result as any)({
      getStyles: async () => [],
      viewImportMap: {},
      bootstrapModules: [],
      loaders: "{}",
      cssManifest: {},
      ogMap: {},
    });
    expect(await res.text()).toContain('"is404":true');
    return res.status;
  }
  expect(result).toBeInstanceOf(Response);
  return (result as Response).status;
}

async function navigation(path: string) {
  const res = (await app.fetch(
    new Request(`http://gemi.dev${path}`, { headers: bob }),
  )) as Response;
  expect(res).toBeInstanceOf(Response);
  return { status: res.status, is404: JSON.parse((await res.text()).split("\n")[0]).is404 };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  InsufficientPermissionsError.apiStatus = 403;
  vi.restoreAllMocks();
});

describe("a signed-in user Auth.guard refuses", () => {
  test("answers 403 on an api route, a page load and a navigation, which shows the 404 view", async () => {
    expect(await status("/api/admin")).toBe(403);
    expect(await navigation("/admin.json")).toEqual({ status: 403, is404: true });
    expect(await status("/admin")).toBe(403);
  });

  test("apiStatus = 401 restores 401 on the api route only", async () => {
    InsufficientPermissionsError.apiStatus = 401;

    expect(await status("/api/admin")).toBe(401);
    // A navigation shows the `404` view either way (#726).
    expect(await navigation("/admin.json")).toEqual({ status: 403, is404: true });
    // Never 401 before: it fell to the view dispatcher's 400 default.
    expect(await status("/admin")).toBe(403);
  });

  test("a policy denial inside the predicate answers the policy's 403, whatever apiStatus says", async () => {
    InsufficientPermissionsError.apiStatus = 401;

    const res = await app.fetch(
      new Request("http://gemi.dev/api/admin-by-policy", { headers: bob }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { kind: "permission", message: "Forbidden", status: 403 } });
  });
});
