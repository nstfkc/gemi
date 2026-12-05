/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { useMutation, useUpload } from "./useMutation";

/**
 * `trigger(body, { params })` (#1438): route params chosen at call time, merged
 * over the hook's, so one hook can post to whichever item was picked.
 */

// The routes are untyped here; the types are checked in
// `useMutation.callParams.types.test.ts`.
type Trigger = (
  input?: unknown,
  call?: { params?: Record<string, any>; onSuccess?: (data: any) => void },
) => Promise<any>;

function mutation(
  url: string,
  hookParams?: Record<string, any>,
  config: Record<string, any> = {},
) {
  const { result } = renderHook(() =>
    useMutation(
      "POST" as never,
      url as never,
      (hookParams ? { params: hookParams } : {}) as never,
      config,
    ),
  );
  return {
    result,
    trigger: (...args: Parameters<Trigger>) =>
      (result.current.trigger as unknown as Trigger)(...args),
  };
}

// Answers each request with the URL it was sent to, after `delays[url]` ms.
function echoNetwork(delays: Record<string, number> = {}) {
  const fetchMock = vi.fn(async (input: string) => {
    const url = String(input);
    await new Promise((r) => setTimeout(r, delays[url] ?? 0));
    return new Response(JSON.stringify({ url }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const urls = (fetchMock: ReturnType<typeof echoNetwork>) =>
  fetchMock.mock.calls.map(([url]) => url);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("per-call params", () => {
  test("fill the route's params", async () => {
    const fetchMock = echoNetwork();
    const { trigger, result } = mutation("/products/:productId/pictures");

    await act(() => trigger({}, { params: { productId: "p1" } }));
    await act(() => trigger({}, { params: { productId: "p2" } }));

    expect(urls(fetchMock)).toEqual(["/api/products/p1/pictures", "/api/products/p2/pictures"]);
    expect(result.current.data).toEqual({ url: "/api/products/p2/pictures" });
  });

  test("are merged over the hook's params: the call wins, the hook's others stay", async () => {
    const fetchMock = echoNetwork();
    const { trigger } = mutation("/stores/:storeId/products/:productId", {
      storeId: "s1",
      productId: "from-hook",
    });

    await act(() => trigger({}, { params: { productId: "p9" } }));
    // A call without params keeps the hook's, as before.
    await act(() => trigger({}));

    expect(urls(fetchMock)).toEqual([
      "/api/stores/s1/products/p9",
      "/api/stores/s1/products/from-hook",
    ]);
  });

  test("don't stick: the next call starts from the hook's params again", async () => {
    const fetchMock = echoNetwork();
    const { trigger } = mutation("/products/:productId", { productId: "default" });

    await act(() => trigger({}, { params: { productId: "p1" } }));
    await act(() => trigger({}, {}));

    expect(urls(fetchMock)).toEqual(["/api/products/p1", "/api/products/default"]);
  });

  test("parallel calls with different params each resolve their own answer", async () => {
    // The first call answers last.
    echoNetwork({ "/api/products/p1": 30, "/api/products/p2": 5 });
    const onSuccess = vi.fn();
    const { trigger, result } = mutation(
      "/products/:productId",
      undefined,
      { concurrency: "parallel", onSuccess },
    );

    let both!: Promise<any[]>;
    act(() => {
      both = Promise.all([
        trigger({}, { params: { productId: "p1" } }),
        trigger({}, { params: { productId: "p2" } }),
      ]);
    });
    expect(result.current.loading).toBe(true);
    expect(result.current.pending).toBe(2);

    let answers!: any[];
    await act(async () => {
      answers = await both;
    });

    expect(answers).toEqual([{ url: "/api/products/p1" }, { url: "/api/products/p2" }]);
    expect(onSuccess.mock.calls.map(([data]) => data.url).sort()).toEqual([
      "/api/products/p1",
      "/api/products/p2",
    ]);
    expect(result.current.loading).toBe(false);
    expect(result.current.pending).toBe(0);
    // The last one to settle.
    expect(result.current.data).toEqual({ url: "/api/products/p1" });
  });

  test("in latest mode a newer call with other params supersedes the older one", async () => {
    echoNetwork({ "/api/products/p1": 30, "/api/products/p2": 5 });
    const { trigger, result } = mutation("/products/:productId");

    let first!: Promise<any>;
    let second!: Promise<any>;
    act(() => {
      first = trigger({}, { params: { productId: "p1" } });
      second = trigger({}, { params: { productId: "p2" } });
    });
    await act(async () => {
      await Promise.all([first, second]);
    });

    expect(await first).toBeUndefined();
    expect(await second).toEqual({ url: "/api/products/p2" });
    expect(result.current.data).toEqual({ url: "/api/products/p2" });
    expect(result.current.loading).toBe(false);
  });
});

describe("useUpload's per-call params", () => {
  test("fill the upload's route", async () => {
    const opened: string[] = [];
    class FakeXhr {
      status = 200;
      statusText = "OK";
      responseText = "{}";
      upload = { addEventListener() {} };
      private listeners: Record<string, () => void> = {};
      addEventListener(type: string, fn: () => void) {
        this.listeners[type] = fn;
      }
      open(_method: string, url: string) {
        opened.push(url);
      }
      send() {
        setTimeout(() => this.listeners.load?.());
      }
      getResponseHeader() {
        return null;
      }
      abort() {}
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);

    const { result } = renderHook(() =>
      useUpload("/stores/:storeId/products/:productId/pictures" as never, {
        params: { storeId: "s1" },
      } as never),
    );
    const trigger = result.current.trigger as unknown as (
      file: File,
      call?: { params?: Record<string, any> },
    ) => Promise<unknown>;

    await act(() => trigger(new File(["x"], "x.png"), { params: { productId: "p3" } }));
    await waitFor(() => expect(result.current.state).toBe("done"));

    expect(opened).toEqual(["/api/stores/s1/products/p3/pictures"]);
  });
});
