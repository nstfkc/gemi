import {
  MAX_ASKED_PATHS,
  ROUTE_PARTS_PATH,
  type RoutePartsAnswer,
} from "../../utils/routePart";
import { otherBuild } from "../chunkLoadRecovery";
import { connectionRefusesPrefetch } from "./connectionRefusesPrefetch";

interface LinkAskerOptions {
  /** Whether the page already knows for sure which route a path is. */
  isKnown: (pathname: string) => boolean;
  headers: () => Record<string, string>;
  buildId?: string;
  onAnswer: (answer: RoutePartsAnswer) => void;
}

/** Links mount in bursts and matter only until one is clicked: soon, not now. */
function whenIdle(run: () => void) {
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 1000 });
  } else {
    setTimeout(run, 200);
  }
}

/**
 * Asks the server which routes the links on the page lead to, for those this
 * page cannot tell: one request for all of them, once the browser is idle.
 * Only the route table comes back, no page data and no chunks: it is what a
 * click needs to start the page's chunks beside its data.
 *
 * A path is asked about once. One that stays without an answer (refused,
 * unmatched, a failed request) is asked again by the click itself.
 */
export function createLinkAsker(options: LinkAskerOptions): (pathname: string) => void {
  const asked = new Set<string>();
  const waiting = new Set<string>();
  let busy = false;

  const ask = async () => {
    const paths = [...waiting].filter((path) => !options.isKnown(path));
    waiting.clear();
    const batch = paths.slice(0, MAX_ASKED_PATHS);
    if (batch.length === 0) return;
    for (const path of batch) asked.add(path);

    const search = new URLSearchParams(batch.map((path) => ["for", path]));
    const response = await fetch(`${ROUTE_PARTS_PATH}?${search}`, { headers: options.headers() });
    if (!response.ok || otherBuild(response, options.buildId)) return;
    const answer: RoutePartsAnswer = await response.json();
    options.onAnswer(answer);

    // What this answer explained most of the rest with. When it brought
    // nothing, asking on would only repeat that.
    if (answer.parts.length > 0) {
      for (const path of paths.slice(MAX_ASKED_PATHS)) waiting.add(path);
    }
  };

  const schedule = () => {
    if (busy || waiting.size === 0) return;
    busy = true;
    whenIdle(async () => {
      try {
        await ask();
      } catch {
        // Offline, or not JSON: a click asks for its own route.
      }
      busy = false;
      schedule();
    });
  };

  return (pathname) => {
    if (asked.has(pathname) || options.isKnown(pathname) || connectionRefusesPrefetch()) return;
    waiting.add(pathname);
    schedule();
  };
}
