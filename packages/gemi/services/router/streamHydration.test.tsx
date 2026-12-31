/** @vitest-environment jsdom */
import { afterEach, describe, expect, test, vi } from "vitest";
import { act, Suspense, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
// @ts-ignore — same untyped entry the view router renders with.
import { renderToReadableStream } from "react-dom/server.browser";
import { JSDOM } from "jsdom";

import { ServerQueryStore } from "./ServerQueryStore";
import { injectQueryPayloads } from "./streamQueryInjection";

/**
 * #1537, #1520, #1521: the injector splices payload scripts between tags, which
 * can be inside an element. React's hydration fails on a node it did not render
 * there, so these hydrate the document a browser would have after parsing it.
 */

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

/**
 * The response for `ui`, with one query settling right before React's chunk
 * `settleAt` is read: what a pause between two reads (compression) allows.
 */
async function respond(ui: ReactNode, settleAt: number) {
  let answer!: (data: unknown) => void;
  const store = new ServerQueryStore(() => new Promise((resolve) => (answer = resolve)));
  const entry = store.ensure("/late");
  const stream: ReadableStream<Uint8Array> = await renderToReadableStream(
    <html lang="en">
      <head />
      <body>{ui}</body>
    </html>,
    { bootstrapScriptContent: "window.booted = true" },
  );
  const reader = stream.getReader();
  let index = 0;
  const source = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (index++ === settleAt) {
          answer({ text: "ş" });
          await entry.promise;
        }
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
    },
    { highWaterMark: 0 },
  );
  return { html: await new Response(injectQueryPayloads(source, store)).text(), chunks: index };
}

/**
 * Run the document's inline scripts in order, against `document`. Not with
 * jsdom's `runScripts`: its script contexts do not work on bun 1.3. A bare
 * global the scripts assign (React's `$RC`) lands in the returned `window`.
 */
function runScripts(document: Document) {
  const own: Record<string, any> = {
    document,
    requestAnimationFrame: (run: () => void) => setTimeout(run),
  };
  const window: Record<string, any> = new Proxy(own, {
    has: () => true,
    get: (_, key) => (key in own ? own[key as string] : (globalThis as any)[key]),
  });
  own.window = own.self = window;
  for (const script of [...document.querySelectorAll("script")]) {
    Object.defineProperty(document, "currentScript", { value: script, configurable: true });
    new Function("window", `with (window) { ${script.textContent} }`)(window);
  }
  return window;
}

/** Parse `html`, run its scripts, then hydrate its body with `ui`. */
async function hydrate(html: string, ui: ReactNode) {
  const page = new JSDOM(html).window.document;
  const window = runScripts(page);
  expect(window.booted).toBe(true);
  // React reveals a completed boundary in an animation frame.
  await vi.waitFor(() => expect(page.querySelector("[id^='S:']")).toBeNull());
  const container = document.createElement("div");
  container.innerHTML = page.body.innerHTML;
  document.body.appendChild(container);
  const recoverable = vi.fn();
  await act(async () => {
    root = hydrateRoot(container, ui, { onRecoverableError: recoverable });
  });
  return { window, recoverable };
}

/** Whether the payload was written inside an element of the body. */
function isNested(html: string) {
  const script = [...new JSDOM(html).window.document.querySelectorAll("script")].find((s) =>
    s.textContent!.includes("__GEMI_STREAM__"),
  )!;
  return !["HEAD", "BODY"].includes(script.parentElement!.tagName);
}

const rows = Array.from({ length: 200 }, (_, i) => (
  <li key={i}>
    <a href={`/${i}`}>Müşteri {i} şçğüöı</a>
  </li>
));

describe("hydrating a document with spliced payloads", () => {
  test("a query settling between any two views of the shell", async () => {
    const ui = (
      <aside>
        <ul>{rows}</ul>
      </aside>
    );
    let nested = 0;
    const { chunks } = await respond(ui, -1);
    expect(chunks).toBeGreaterThan(4);
    for (let at = 0; at < chunks; at++) {
      const { html } = await respond(ui, at);
      expect(html).not.toContain("\uFFFD");
      if (isNested(html)) nested += 1;
      const { window, recoverable } = await hydrate(html, ui);
      expect(recoverable).not.toHaveBeenCalled();
      expect(window.__GEMI_STREAM__).toEqual([["/late", "", { text: "ş" }]]);
      act(() => root?.unmount());
      document.body.innerHTML = "";
    }
    // Otherwise the loop never tried what it is here for.
    expect(nested).toBeGreaterThan(0);
  });

  test("a query settling between any two views of a streamed segment", async () => {
    function page() {
      let ready = false;
      const wait = new Promise<void>((resolve) =>
        setTimeout(() => {
          ready = true;
          resolve();
        }, 5),
      );
      function Slow() {
        if (!ready) throw wait;
        return <ul>{rows}</ul>;
      }
      return (
        <main>
          <Suspense fallback={<p>loading</p>}>
            <Slow />
          </Suspense>
        </main>
      );
    }
    let nested = 0;
    const { chunks } = await respond(page(), -1);
    for (let at = 1; at < chunks; at++) {
      const ui = page();
      const { html } = await respond(ui, at);
      expect(html).toContain('id="S:0"');
      expect(html).not.toContain("\uFFFD");
      // The payload still precedes the script that reveals the segment.
      if (isNested(html)) {
        nested += 1;
        expect(html.indexOf("__GEMI_STREAM__")).toBeLessThan(html.indexOf('$RC("B:0"'));
      }
      const { recoverable } = await hydrate(html, ui);
      expect(recoverable).not.toHaveBeenCalled();
      act(() => root?.unmount());
      document.body.innerHTML = "";
    }
    expect(nested).toBeGreaterThan(0);
  });

  test("a payload in front of the app's own inline script is not taken for it", async () => {
    const ui = (
      <>
        <p>{"x".repeat(2100)}</p>
        <script>{"window.mine = 1"}</script>
      </>
    );
    const { html } = await respond(ui, 1);
    expect(html.indexOf("__GEMI_STREAM__")).toBeLessThan(html.indexOf("window.mine"));
    const { recoverable } = await hydrate(html, ui);
    expect(recoverable).not.toHaveBeenCalled();
  });
});
