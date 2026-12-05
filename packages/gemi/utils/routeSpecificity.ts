/**
 * Route ordering by specificity, shared by the view routes, the api routes and
 * the client router: each of them takes the first route that matches, so the
 * order decides which route owns a URL more than one route matches.
 *
 * Routes are compared segment by segment, from the left. At the first segment
 * where they differ, the more specific kind wins:
 *
 * 1. a static segment (`order`);
 * 2. a param with something to pin it down: a regex (`:id(\\d+)`) or static
 *    text beside it (`:name.json`, `file-:id`);
 * 3. a plain param (`:orderId`);
 * 4. an optional param (`:tab?`);
 * 5. a wildcard (`:path*`, `:path+`, `*`, `(.*)`).
 *
 * A route that ends where the other goes on sorts first: `/a` before
 * `/a/:rest*`, which both match `/a`. Routes of the same shape compare equal,
 * so a stable sort keeps them in the order they were declared.
 */

const END = -1;
const STATIC = 0;
const CONSTRAINED_PARAM = 1;
const PARAM = 2;
const OPTIONAL_PARAM = 3;
const WILDCARD = 4;

function segmentRank(segment: string): number {
  // The segment with regexes emptied, so a `*` or `+` inside one
  // (`:id([a-z]+)`) is not read as a modifier.
  const outer = segment.replace(/\([^)]*\)/g, "()");
  // `:path*`, `:path+`, a bare `*`, `(.*)`, `(.+)`.
  if (/[*+]/.test(outer) || segment.includes("(.*)") || segment.includes("(.+)")) {
    return WILDCARD;
  }
  if (/^:\w+\?$/.test(segment)) return OPTIONAL_PARAM;
  if (/^:\w+$/.test(segment)) return PARAM;
  if (segment.includes(":") || segment.includes("(")) return CONSTRAINED_PARAM;
  return STATIC;
}

/** The rank of each segment of `path`, most significant first. */
export function routeSpecificity(path: string): number[] {
  return path
    .split("/")
    .filter((segment) => segment !== "")
    .map(segmentRank);
}

/** Sort comparator: negative when route `a` is more specific than route `b`. */
export function compareRouteSpecificity(a: string, b: string): number {
  const x = routeSpecificity(a);
  const y = routeSpecificity(b);
  const length = Math.max(x.length, y.length);
  for (let i = 0; i < length; i++) {
    const diff = (x[i] ?? END) - (y[i] ?? END);
    if (diff !== 0) return diff;
  }
  return 0;
}
