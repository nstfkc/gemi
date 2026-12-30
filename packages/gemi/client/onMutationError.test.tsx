/** @vitest-environment jsdom */
import type { PropsWithChildren } from "react";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  AUTHENTICATION_RECHECK_DELAY_MS,
  configureAuthenticationErrors,
  resetAuthenticationErrorsForTests,
  setAuthenticationNavigator,
} from "./authenticationErrors";
import { Form } from "./Mutation";
import { QueryManagerProvider, type QueryConfig } from "./QueryManagerContext";
import { RequestTimeoutError } from "./requestTimeout";
import { useMutation, useUpload } from "./useMutation";

/**
 * `queryConfig.onMutationError` (#1530): what the app does with a failed
 * mutation whose call passed no `onError`.
 */

type Handler = NonNullable<QueryConfig["onMutationError"]>;

let onMutationError: ReturnType<typeof vi.fn<Handler>>;

function wrapper({ children }: PropsWithChildren) {
  return (
    <QueryManagerProvider queryConfig={{ onMutationError }}>{children}</QueryManagerProvider>
  );
}

const refusal = (kind: string, status: number) => ({
  status,
  body: { error: { kind, message: `${kind} message`, status } },
});

function answer(...answers: Array<{ status: number; body: unknown } | "network">) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => {
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    if (next === "network") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(next.body), { status: next.status });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function mutation(config?: Record<string, unknown>, options: Record<string, unknown> = {}) {
  return renderHook(
    () => useMutation("POST" as never, "/orgs/:orgId/todos" as never, options as never, config as never),
    { wrapper },
  ).result;
}

beforeEach(() => {
  onMutationError = vi.fn<Handler>();
  resetAuthenticationErrorsForTests();
});

afterEach(() => {
  cleanup();
  resetAuthenticationErrorsForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useMutation", () => {
  test.each([
    ["server_error", 500],
    ["authentication", 401],
    ["authorization", 401],
    ["permission", 403],
    ["csrf", 403],
    ["not_found", 404],
    ["rate_limit", 429],
  ])("a %s with no onError reaches the app, with its helpers and the request", async (kind, status) => {
    answer(refusal(kind, status));
    const result = mutation(undefined, { params: { orgId: "a/b" }, search: { draft: "1" } });
    await act(() => result.current.trigger({} as never));

    expect(onMutationError).toHaveBeenCalledOnce();
    const [error, context] = onMutationError.mock.calls[0];
    expect(error).toMatchObject({ kind, status });
    expect(error.list("Not saved.")).toEqual([
      kind === "server_error" ? "Not saved." : `${kind} message`,
    ]);
    expect(context).toEqual({ method: "POST", path: "/orgs/a%2Fb/todos?draft=1" });
    expect(result.current.error).toBe(error);
  });

  test("so does a request with no answer, and one that timed out", async () => {
    answer("network");
    const result = mutation({ onSuccess: vi.fn() });
    await act(() => result.current.trigger({} as never));
    expect(onMutationError.mock.calls[0][0]).toBeInstanceOf(TypeError);

    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal!.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      ),
    );
    const slow = mutation({ timeout: 5 });
    await act(() => slow.current.trigger({} as never));
    expect(onMutationError).toHaveBeenCalledTimes(2);
    expect(onMutationError.mock.calls[1][0]).toBeInstanceOf(RequestTimeoutError);
  });

  test.each([
    ["validation_error", { kind: "validation_error", messages: { title: ["Required"] } }],
    ["form_error", { kind: "form_error", message: "Closed" }],
  ])("a %s, which gemi renders, does not", async (_kind, error) => {
    answer({ status: 400, body: { error } });
    const result = mutation();
    await act(() => result.current.trigger({} as never));
    expect(result.current.error).toMatchObject(error);
    expect(onMutationError).not.toHaveBeenCalled();
  });

  test("an onError on the hook or on the call keeps the failure to itself", async () => {
    answer(refusal("server_error", 500));
    const onError = vi.fn();
    const hook = mutation({ onError });
    await act(() => hook.current.trigger({} as never));
    const call = mutation();
    await act(() => call.current.trigger({} as never, { onError } as never));

    expect(onError).toHaveBeenCalledTimes(2);
    expect(onMutationError).not.toHaveBeenCalled();
  });

  test("an onError that is undefined is no onError", async () => {
    answer(refusal("server_error", 500));
    const result = mutation({ onError: undefined });
    await act(() => result.current.trigger({} as never));
    expect(onMutationError).toHaveBeenCalledOnce();
  });

  test("a cancelled and a superseded request are not failures", async () => {
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const cancelled = mutation();
    let pending!: Promise<unknown>;
    act(() => {
      pending = cancelled.current.trigger({} as never);
    });
    await act(async () => {
      cancelled.current.cancel();
      await pending;
    });

    answer(refusal("server_error", 500), { status: 200, body: {} });
    const superseded = mutation();
    await act(async () => {
      await Promise.all([
        superseded.current.trigger({} as never),
        superseded.current.trigger({} as never),
      ]);
    });
    expect(onMutationError).not.toHaveBeenCalled();
  });

  test("an onSuccess that throws after a save is not a failed save", async () => {
    answer({ status: 200, body: { id: 1 } });
    const result = mutation({
      onSuccess: () => {
        throw new Error("render bug");
      },
    });
    await act(() => result.current.trigger({} as never));
    expect(onMutationError).not.toHaveBeenCalled();
  });

  test("a handler that throws is logged, once, and the hook still settles", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    answer(refusal("server_error", 500));
    onMutationError.mockImplementation(() => {
      throw new Error("no toaster");
    });
    const result = mutation();
    await act(() => result.current.trigger({} as never));
    expect(onMutationError).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ message: "no toaster" }));
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toMatchObject({ kind: "server_error" });
  });
});

describe("with onAuthenticationError", () => {
  const signedOut = refusal("authentication", 401);

  async function recheck() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTHENTICATION_RECHECK_DELAY_MS);
    });
  }

  function page(pathname: string) {
    const replace = vi.fn();
    setAuthenticationNavigator({ replace, current: () => ({ pathname, search: "" }) });
    configureAuthenticationErrors("redirect");
    vi.useFakeTimers();
    return replace;
  }

  test("a refusal it handled is not reported again, nor is a later one", async () => {
    const replace = page("/todos");
    answer(signedOut);
    const result = mutation();
    await act(() => result.current.trigger({} as never));
    await recheck();
    expect(replace).toHaveBeenCalledOnce();
    await act(() => result.current.trigger({} as never));
    await recheck();
    expect(onMutationError).not.toHaveBeenCalled();
  });

  test("a refusal the check finds was not a sign-out is reported after it", async () => {
    const replace = page("/todos");
    answer(signedOut, { status: 200, body: { id: 1 } });
    const result = mutation();
    await act(() => result.current.trigger({} as never));
    expect(onMutationError).not.toHaveBeenCalled();
    await recheck();
    expect(replace).not.toHaveBeenCalled();
    expect(onMutationError).toHaveBeenCalledOnce();
    expect(onMutationError.mock.calls[0][0]).toMatchObject({ kind: "authentication" });
  });

  test("on the sign-in page, which is never sent to itself, each one is reported", async () => {
    const replace = page("/auth/sign-in");
    answer(signedOut);
    const result = mutation();
    await act(() => result.current.trigger({} as never));
    await recheck();
    expect(onMutationError).toHaveBeenCalledTimes(1);
    await act(() => result.current.trigger({} as never));
    expect(onMutationError).toHaveBeenCalledTimes(2);
    expect(replace).not.toHaveBeenCalled();
  });

  test("a call with its own onError is not reported after the check either", async () => {
    page("/todos");
    answer(signedOut, { status: 200, body: { id: 1 } });
    const result = mutation({ onError: vi.fn() });
    await act(() => result.current.trigger({} as never));
    await recheck();
    expect(onMutationError).not.toHaveBeenCalled();
  });
});

describe("<Form>", () => {
  async function submit(props: Record<string, unknown>) {
    const { container } = render(
      <Form method={"POST" as never} action={"/todos" as never} {...props} />,
      { wrapper },
    );
    const form = container.querySelector("form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await waitFor(() => expect(form.dataset.loading).toBe("false"));
  }

  test("without an onError the failure reaches the app, and onSettled still runs", async () => {
    answer(refusal("server_error", 500));
    const onSettled = vi.fn();
    await submit({ onSettled });
    expect(onSettled).toHaveBeenCalledOnce();
    expect(onMutationError).toHaveBeenCalledOnce();
    expect(onMutationError.mock.calls[0][1]).toEqual({ method: "POST", path: "/todos" });
  });

  test("its onError keeps it", async () => {
    answer(refusal("server_error", 500));
    const onError = vi.fn();
    await submit({ onError });
    expect(onError).toHaveBeenCalledOnce();
    expect(onMutationError).not.toHaveBeenCalled();
  });
});

describe("useUpload", () => {
  /** Answers `send()` at once: a status, or 0 for no answer. */
  function uploads(status: number, body = "") {
    vi.stubGlobal(
      "XMLHttpRequest",
      class extends EventTarget {
        upload = new EventTarget();
        status = status;
        statusText = "";
        responseText = body;
        open() {}
        getResponseHeader() {
          return null;
        }
        send() {
          queueMicrotask(() => this.dispatchEvent(new Event(status ? "load" : "error")));
        }
      },
    );
  }

  async function upload(...config: unknown[]) {
    const { result } = renderHook(
      () => useUpload("/avatar" as never, {} as never, ...(config as never[])),
      { wrapper },
    );
    await act(() => result.current.trigger(new File(["x"], "x.txt")));
    return result;
  }

  test("a refused upload and one with no answer reach the app", async () => {
    uploads(413, "<html>too large</html>");
    await upload();
    uploads(0);
    await upload({ onSuccess: vi.fn() });

    expect(onMutationError).toHaveBeenCalledTimes(2);
    expect(onMutationError.mock.calls[0]).toEqual([
      expect.objectContaining({ kind: "server_error", status: 413 }),
      { method: "POST", path: "/avatar" },
    ]);
    expect(onMutationError.mock.calls[1][0]).toBeInstanceOf(TypeError);
  });

  test("its own onError, a validation error and a throwing onSuccess do not", async () => {
    uploads(500);
    const onError = vi.fn();
    await upload({ onError });
    expect(onError).toHaveBeenCalledOnce();

    uploads(400, JSON.stringify({ error: { kind: "validation_error", messages: {} } }));
    await upload();

    uploads(200, "{}");
    await upload({
      onSuccess: () => {
        throw new Error("render bug");
      },
    });
    expect(onMutationError).not.toHaveBeenCalled();
  });
});
