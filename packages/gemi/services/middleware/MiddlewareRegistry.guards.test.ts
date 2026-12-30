import { expect, test } from "vitest";
import {
  AuthenticationMiddleware,
  CacheMiddleware,
  CSRFMiddleware,
  Middleware,
  RateLimitMiddleware,
} from "../../http";
import { MiddlewareRegistry } from "./MiddlewareRegistry";

class Role extends Middleware {}
Role.prototype.run = () => ({});
class OwnCache extends CacheMiddleware {
  async run() {
    return {} as any;
  }
}
const registry = new MiddlewareRegistry({
  aliases: {
    auth: AuthenticationMiddleware,
    role: Role,
    cache: CacheMiddleware,
    "own-cache": OwnCache,
    csrf: CSRFMiddleware,
    "rate-limit": RateLimitMiddleware.configure({} as any),
  },
  global: [],
} as any);

test("what can turn a visitor away, and nothing else", () => {
  const inline = () => ({});
  expect(
    registry.guards([
      "auth", "cache:private,0", "rate-limit:30", "csrf", "body-limit:1kb", "no-stream", "tpyo", inline, Role,
    ]),
  ).toEqual(["auth", inline, Role]);
});

test("one the app wrote counts, whatever it extends", () => {
  expect(registry.guards(["own-cache"])).toEqual(["own-cache"]);
});

test("a cancelled one does not count, and a later one's params win", () => {
  expect(registry.guards(["auth", "role:member", "-auth"])).toEqual(["role:member"]);
  expect(registry.guards(["role:member", "role:admin,owner"])).toEqual(["role:admin,owner"]);
});
