import {
  PARTIAL_RENDER_HEADER,
  type PartialRenderInfo,
} from "../../utils/partialRender";
import {
  isRoutePayloadResponse,
  readRoutePayload,
  type RouteQueryPayload,
} from "./readRoutePayload";
import { otherBuild } from "../chunkLoadRecovery";

interface LoadRoutePayloadOptions {
  /** The `.json` URL for the route being navigated to. */
  url: string;
  /** `x-gemi-from` value for the route currently on screen. */
  from: string;
  /** Sent with every request: the parts of the route table this page has. */
  headers?: () => Record<string, string>;
  /** Hands over a payload warmed ahead of this navigation, if there is one. */
  takePrefetched?: (url: string) => Promise<unknown> | null;
  /**
   * The route that is on screen *now*, re-read at the moment a response lands.
   * A navigation that committed while this one was in flight invalidates the
   * partial-render plan the server computed.
   */
  renderedRoute: () => string;
  /**
   * Receives each query result the server streams behind the envelope
   * (#290) — the caller hydrates it into the cache, which settles any
   * segment suspended on that variant.
   */
  onQueryPayload?: (payload: RouteQueryPayload) => void;
  /** The build the page was loaded with (`buildId` in the document). */
  buildId?: string;
  /**
   * The response came from another build (#1056). Returns whether a full page
   * load is under way, in which case nothing is rendered; otherwise the
   * payload is used as it is.
   */
  onOtherBuild?: (serverBuild: string) => boolean;
}

/**
 * The page data for a navigation, from whichever source can produce it.
 *
 * A prefetched payload is always a full render, so it can be committed as-is
 * and the `x-gemi-from` round trip skipped entirely. Everything else — no
 * prefetch, a prefetch that failed, a partial response computed against a route
 * that has since been navigated away from — falls through to a request.
 *
 * Returns `null` when nothing usable came back; the caller leaves the current
 * route on screen.
 */
export async function loadRoutePayload(
  options: LoadRoutePayloadOptions,
): Promise<any> {
  const {
    url,
    from,
    headers = () => ({}),
    takePrefetched,
    renderedRoute,
    onQueryPayload,
    buildId,
    onOtherBuild,
  } = options;
  // Before the body is read: a page of another build has nothing to render.
  const fromOtherBuild = (response: Response) => {
    const served = otherBuild(response, buildId);
    return served !== null && onOtherBuild?.(served) === true;
  };

  const prefetched = takePrefetched?.(url);
  if (prefetched) {
    const payload = await prefetched;
    if (payload) {
      return payload;
    }
  }

  let response = { ok: false, json: async () => ({}) } as Response;
  try {
    response = await fetch(url, { headers: { [PARTIAL_RENDER_HEADER]: from, ...headers() } });
  } catch (e) {
    console.error(e);
    return null;
  }

  if (!isRoutePayloadResponse(response) || fromOtherBuild(response)) {
    return null;
  }

  // Resolves with the envelope as soon as its line arrives; query results
  // streaming behind it keep draining into `onQueryPayload`.
  const payload = await readRoutePayload(response, onQueryPayload);

  // The segments the server carried forward were computed against a route that
  // is no longer on screen. Nothing sound to merge onto — ask for the whole
  // tree instead.
  const claimed: PartialRenderInfo | null = payload?.partial ?? null;
  if (claimed && claimed.from !== renderedRoute()) {
    try {
      const full = await fetch(url, { headers: headers() });
      if (isRoutePayloadResponse(full)) {
        if (fromOtherBuild(full)) return null;
        return await readRoutePayload(full, onQueryPayload);
      }
    } catch (e) {
      console.error(e);
    }
  }

  return payload;
}
