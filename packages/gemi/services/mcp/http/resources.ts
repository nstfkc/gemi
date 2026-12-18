/**
 * Static MCP resources, as both servers serve them: an `McpEndpoint`'s
 * `resources` (#1432) and `route.mcp.remote.resources` (#1506). The HTML of an
 * MCP Apps UI (`ui://...`, MIME `text/html;profile=mcp-app`, `_meta.ui.csp`),
 * say, that a tool names in its `_meta.ui.resourceUri`.
 *
 * What is the same for both lives here: the URI a resource is declared under,
 * the fields every resource has, how one is listed, and MCP's error for a URI
 * there is nothing at. How `read` and `_meta` are called (with what context)
 * is each server's own.
 */

import { isObject } from "./protocol";

/** A resource's `_meta`: `ui.csp`, `ui.prefersBorder`, `ui.domain`, ... */
export type McpResourceMeta = Record<string, unknown>;

/** The fields every static resource has, whichever server serves it. */
export type McpResourceFields = {
  name: string;
  title?: string;
  description?: string;
  mimeType: string;
  /**
   * On a 2026-07-28 request: how long a client may keep the contents of
   * `resources/read`, in milliseconds (#1498). Default 60_000. A static MCP
   * Apps HTML document can say longer, say 3_600_000.
   */
  ttlMs?: number;
  /**
   * On a 2026-07-28 request: `"public"` when the contents are the same for
   * every caller, `"private"` when they depend on the caller or the host
   * (#1498). Default `"private"`.
   */
  cacheScope?: "public" | "private";
};

/** A key a resource can be declared under: a URI, like `ui://shop/card.html`. */
export const RESOURCE_URI = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/;

/** MCP's error for a URI the server has no resource at. */
export const RESOURCE_NOT_FOUND = -32002;

/**
 * Refuses, at boot, a resource whose common fields are wrong: its URI, `name`,
 * `mimeType`, `_meta` (an object or a function), `ttlMs` and `cacheScope`.
 * `at` names it in the error (`route.mcp.remote: resource "ui://..."`).
 */
export function checkResourceFields(at: string, uri: string, resource: unknown) {
  if (!RESOURCE_URI.test(uri)) {
    throw new Error(`${at}: the key must be a URI, like "ui://shop/card.html".`);
  }
  if (!isObject(resource)) {
    throw new Error(`${at} needs a read().`);
  }
  if (typeof resource.name !== "string" || resource.name === "") {
    throw new Error(`${at} needs a name.`);
  }
  if (typeof resource.mimeType !== "string" || resource.mimeType === "") {
    throw new Error(`${at} needs a mimeType.`);
  }
  if (resource._meta !== undefined && typeof resource._meta !== "function" && !isObject(resource._meta)) {
    throw new Error(`${at}: _meta must be an object or a function of the context and the request.`);
  }
  const ttlMs = resource.ttlMs;
  if (ttlMs !== undefined && !(typeof ttlMs === "number" && Number.isSafeInteger(ttlMs) && ttlMs >= 0)) {
    throw new Error(`${at}: ttlMs must be a whole number of milliseconds, 0 or more.`);
  }
  if (resource.cacheScope !== undefined && resource.cacheScope !== "public" && resource.cacheScope !== "private") {
    throw new Error(`${at}: cacheScope must be "public" or "private".`);
  }
}

/**
 * What a `_meta` function answered, checked: an object, or `undefined` to
 * leave `_meta` out.
 */
export function checkedMeta(value: unknown): McpResourceMeta | undefined {
  if (value !== undefined && !isObject(value)) {
    const got = value === null ? "null" : Array.isArray(value) ? "an array" : typeof value;
    throw new Error(`_meta(context, req) must answer an object or undefined, and answered ${got}.`);
  }
  return value as McpResourceMeta | undefined;
}

/** What `read` answered, checked: the resource's text. */
export function checkedText(text: unknown): string {
  if (typeof text !== "string") {
    throw new Error(`read() must answer a string, and answered ${text === null ? "null" : typeof text}.`);
  }
  return text;
}

/** One entry of `resources/list`. */
export function resourceJson(
  uri: string,
  resource: McpResourceFields,
  _meta: McpResourceMeta | undefined,
): Record<string, unknown> {
  return {
    uri,
    name: resource.name,
    ...(resource.title ? { title: resource.title } : {}),
    ...(resource.description ? { description: resource.description } : {}),
    mimeType: resource.mimeType,
    ...(_meta ? { _meta } : {}),
  };
}

/**
 * A `ReadResourceResult`. One of the 2026-07-28 era requires `ttlMs` and
 * `cacheScope` (#1498); the legacy era has neither.
 */
export function readResult(
  uri: string,
  resource: McpResourceFields,
  text: string,
  _meta: McpResourceMeta | undefined,
  modern: boolean,
): Record<string, unknown> {
  const contents = [{ uri, mimeType: resource.mimeType, text, ...(_meta ? { _meta } : {}) }];
  return modern
    ? { contents, ttlMs: resource.ttlMs ?? 60_000, cacheScope: resource.cacheScope ?? "private" }
    : { contents };
}
