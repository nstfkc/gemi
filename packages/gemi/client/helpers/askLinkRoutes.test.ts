// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createLinkAsker } from "./askLinkRoutes";

let urls: string[];
let answers: any[];
const part = (id: string) => ({ parts: [{ id }], routes: {} });

beforeEach(() => {
  vi.useFakeTimers();
  urls = [];
  answers = [];
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    return Response.json(part(String(urls.length)));
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (navigator as any).connection;
});
const asker = (known: string[] = []) =>
  createLinkAsker({
    isKnown: (path) => known.includes(path),
    headers: () => ({}),
    onAnswer: (answer) => answers.push(answer),
  });
const idle = () => vi.advanceTimersByTimeAsync(1000);

test("one request for the links of a page, each asked about once", async () => {
  const expect_ = asker(["/known"]);
  for (const path of ["/a", "/b", "/a", "/known"]) expect_(path);
  await idle();
  expect(urls).toEqual(["/__gemi__/routes.json?for=%2Fa&for=%2Fb"]);
  expect_("/a");
  await idle();
  expect(urls).toHaveLength(1);
  expect_("/c");
  await idle();
  expect(urls).toHaveLength(2);
});

test("a path learned while it waited is not asked about", async () => {
  const known: string[] = [];
  asker(known)("/a");
  known.push("/a");
  await idle();
  expect(urls).toEqual([]);
});

test("more links than one request takes go on while answers bring something", async () => {
  const many = Array.from({ length: 120 }, (_, i) => `/p/${i}`);
  const first = asker();
  many.forEach(first);
  await idle();
  await idle();
  await idle();
  expect(urls.map((url) => new URL(url, "http://x").searchParams.getAll("for").length)).toEqual([50, 50, 20]);

  urls = [];
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    return Response.json({ parts: [], routes: {} });
  });
  const second = asker();
  many.forEach(second);
  await idle();
  await idle();
  expect(urls).toHaveLength(1);
});

test("a refused, failed or foreign answer is dropped, and the next links still asked", async () => {
  const ask = asker();
  vi.stubGlobal("fetch", async () => new Response("no", { status: 429 }));
  ask("/a");
  await idle();
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("offline");
  });
  ask("/b");
  await idle();
  expect(answers).toEqual([]);
  vi.stubGlobal("fetch", async () => Response.json(part("1")));
  ask("/c");
  await idle();
  expect(answers).toHaveLength(1);
});

test("a visitor saving data is asked nothing of", async () => {
  Object.defineProperty(navigator, "connection", { value: { saveData: true }, configurable: true });
  asker()("/a");
  await idle();
  expect(urls).toEqual([]);
});
