process.env.SECRET ??= "agent-controller-relay-test-secret";

import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import type { Dialect } from "../database/dialect";
import { HttpRequest } from "../http/HttpRequest";
import { Agent } from "./Agent";
import { AgentController, MemoryAgentStore, MemoryLiveRuns } from "./AgentController";
import type { ProviderEvent } from "./AgentProvider";
import { decodeSSE } from "./client/sse";
import { fakeProvider } from "./providers/fakeProvider";
import { createRunRelayTableStatements, DatabaseRunRelay } from "./store/RunRelay";
import type { AgentMessage } from "./types";

/**
 * #1416: two controllers, each with its own `liveRuns` and its own client of
 * one database, stand for two instances of the app. A run started on one is
 * announced to, attached from and stopped from the other, and the thread's
 * lock and busy policy hold across them. Against SQLite always, and Postgres
 * and MySQL when `TEST_POSTGRES_URL` / `TEST_MYSQL_URL` are set.
 */

const POSTGRES_URL = process.env.TEST_POSTGRES_URL;
const MYSQL_URL = process.env.TEST_MYSQL_URL;

const finish: ProviderEvent = {
  type: "finish",
  reason: "stop",
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};
const say = (text: string): ProviderEvent[] => [{ type: "text-delta", delta: text }, finish];
const textOf = (message: AgentMessage) =>
  message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

type Database = { dialect: Dialect; url?: string; client(): SQL; dispose(): Promise<void> };
type Backend = { name: string; prepare(): Promise<Database> };

const suffix = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);

function serverBackend(name: string, dialect: Dialect, url: string): Backend {
  return {
    name,
    async prepare() {
      const clients: SQL[] = [];
      return {
        dialect,
        url,
        client() {
          const sql = new SQL(url);
          clients.push(sql);
          return sql;
        },
        async dispose() {
          await Promise.all(clients.map((sql) => sql.close()));
        },
      };
    },
  };
}

const backends: Backend[] = [
  {
    name: "sqlite",
    async prepare() {
      const dir = mkdtempSync(join(tmpdir(), "gemi-run-relay-"));
      const clients: SQL[] = [];
      return {
        dialect: "sqlite",
        client() {
          const sql = new SQL(`sqlite://${join(dir, "app.db")}`);
          clients.push(sql);
          return sql;
        },
        async dispose() {
          await Promise.all(clients.map((sql) => sql.close()));
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
  ...(POSTGRES_URL ? [serverBackend("postgres", "postgres", POSTGRES_URL)] : []),
  ...(MYSQL_URL ? [serverBackend("mysql", "mysql", MYSQL_URL)] : []),
];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Two instances over one database: `A` and `B`, each a controller class with
 * its own `liveRuns` and relay, sharing the thread store and a provider whose
 * n-th model call waits for `open(n)`.
 */
async function instances(
  backend: Backend,
  scripts: ProviderEvent[][],
  options: { pollMs?: number } = {},
) {
  const db = await backend.prepare();
  const tables = { table: `runs_${suffix()}`, framesTable: `frames_${suffix()}` };
  const setupClient = db.client();
  for (const statement of createRunRelayTableStatements(db.dialect, tables.table, tables.framesTable)) {
    await setupClient.unsafe(statement);
  }
  const relays: DatabaseRunRelay[] = [];
  const relay = () => {
    const made = new DatabaseRunRelay(
      { sql: db.client(), dialect: db.dialect, url: db.url },
      { ...tables, pollMs: options.pollMs ?? 20, flushMs: 5, heartbeatMs: 50 },
    );
    relays.push(made);
    return made;
  };
  const first = relay();
  if (first.locks && "createTable" in first.locks) {
    await (first.locks as { createTable(): Promise<void> }).createTable();
  }
  cleanups.push(async () => {
    await Promise.all(relays.map((made) => made.close()));
    for (const table of [tables.table, tables.framesTable]) {
      await setupClient.unsafe(`DROP TABLE IF EXISTS ${db.dialect === "mysql" ? table : `"${table}"`}`);
    }
    await db.dispose();
  });

  const store = new MemoryAgentStore();
  const provider = fakeProvider();
  const gates: { promise: Promise<void>; open: () => void }[] = [];
  const gate = (index: number) => {
    while (gates.length <= index) {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => {
        open = resolve;
      });
      gates.push({ promise, open });
    }
    return gates[index]!;
  };
  let calls = 0;
  provider.stream = (params) => {
    const index = calls++;
    provider.calls.push(params);
    return (async function* () {
      await gate(index).promise;
      yield* scripts[index] ?? [finish];
    })();
  };
  const agent = Agent.create({ name: "relay-chat", provider }) as any;

  const instance = () => {
    const liveRuns = new MemoryLiveRuns();
    const runRelay = relay();
    return class Chat extends AgentController<any> {
      agent = agent;
      store = store;
      liveRuns = liveRuns;
      runRelay = runRelay;
    };
  };
  return {
    A: instance(),
    B: instance(),
    store,
    relays,
    open: (index: number) => gate(index).open(),
    calls: () => calls,
  };
}

function jsonRequest(path: string, body: unknown) {
  const raw = new Request(`http://localhost/api/chat${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return new HttpRequest(raw, {}, "api", `/chat${path}`);
}

describe.each(backends)("AgentController with a run relay ($name)", (backend) => {
  test("a run started on one instance is announced and attached on the other", async () => {
    const { A, B, store, open } = await instances(backend, [say("hello from A")]);
    const { threadId } = await store.createThread({});

    const watch = await new B().watch(jsonRequest("/watch", { threadId }));
    const announced = (async () => {
      for await (const frame of decodeSSE(watch.body)) {
        if (frame.event.type === "run-start") return frame.event.runId;
      }
    })();

    const turn = await A.startTurn({ threadId, text: "hi" });
    expect(await announced).toBe(turn.runId);

    // B holds no such run; it streams A's through the relay, to its end.
    const attach = await new B().attach(jsonRequest("/attach", { threadId }));
    expect(attach.status).toBe(200);
    open(0);
    const text: string[] = [];
    const types: string[] = [];
    for await (const frame of decodeSSE(attach.body)) {
      types.push(frame.event.type);
      if (frame.event.type === "text-delta") text.push(frame.event.delta);
    }
    expect(text.join("")).toBe("hello from A");
    expect(types[0]).toBe("run-start");
    expect(types.at(-1)).toBe("run-end");
    await turn.result();
  });

  test("attach on the other instance resumes from a cursor", async () => {
    const { A, B, store, open } = await instances(backend, [say("abc")]);
    const { threadId } = await store.createThread({});
    const turn = await A.startTurn({ threadId, text: "hi" });
    open(0);
    await turn.result();
    const all: number[] = [];
    for await (const frame of decodeSSE(
      (await new B().attach(jsonRequest("/attach", { threadId }))).body,
    )) {
      all.push(frame.seq);
    }
    const from = all[2]!;
    const resumed: number[] = [];
    for await (const frame of decodeSSE(
      (await new B().attach(jsonRequest("/attach", { threadId, runId: turn.runId, from }))).body,
    )) {
      resumed.push(frame.seq);
    }
    expect(resumed).toEqual(all.filter((seq) => seq >= from));
  });

  test("a turn on the other instance supersedes the run, after its messages are stored", async () => {
    const { A, B, store, open } = await instances(backend, [say("first"), say("second")]);
    const { threadId } = await store.createThread({});
    const first = await A.startTurn({ threadId, text: "one" });
    // B's turn takes the shared lock, finds A's run and stops it through the relay.
    const second = await B.startTurn({ threadId, text: "two" });
    expect((await first.result()).finishReason).toBe("aborted");
    open(1);
    await second.result();
    const messages = (await store.loadThread(threadId))!;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(textOf(messages[2]!)).toBe("two");
    expect(textOf(messages[3]!)).toBe("second");
  });

  test("skip and queue see the run going on the other instance", async () => {
    const { A, B, store, open } = await instances(backend, [say("first"), say("queued")]);
    const { threadId } = await store.createThread({});
    const first = await A.startTurn({ threadId, text: "one" });

    const skipped = await B.startTurn({ threadId, text: "skip me", ifBusy: "skip" });
    expect("skipped" in skipped && skipped.skipped).toBe(true);

    let started = false;
    const queued = B.startTurn({ threadId, text: "after", ifBusy: "queue" }).then((turn) => {
      started = true;
      return turn;
    });
    await Bun.sleep(150);
    expect(started).toBe(false);
    open(0);
    expect((await first.result()).finishReason).toBe("stop");
    const turn = await queued;
    open(1);
    await (turn as { result(): Promise<unknown> }).result();
    const messages = (await store.loadThread(threadId))!;
    expect(messages.map(textOf)).toEqual(["one", "first", "after", "queued"]);
  });

  test("stop on the other instance stops the run", async () => {
    const { A, B, store } = await instances(backend, [say("never")]);
    const { threadId } = await store.createThread({});
    const turn = await A.startTurn({ threadId, text: "one" });
    const stopped = await new B().stop(jsonRequest("/stop", { threadId }));
    expect(stopped).toEqual({ stopped: true });
    expect((await turn.result()).finishReason).toBe("aborted");
  });

  test("the thread lock is held by one instance at a time", async () => {
    const { relays } = await instances(backend, []);
    const [one, two] = [relays[1]!, relays[2]!];
    const order: string[] = [];
    const release = await one.lockThread("t1");
    const waiting = two.lockThread("t1").then((release) => {
      order.push("two");
      return release;
    });
    await Bun.sleep(100);
    order.push("one released");
    await release();
    await (await waiting)();
    expect(order).toEqual(["one released", "two"]);
    // Another thread's lock is not held up.
    await (await one.lockThread("t2"))();
  });
});

test("a run whose instance stopped saying so counts as ended", async () => {
  const db = await backends[0]!.prepare();
  cleanups.push(() => db.dispose());
  const sql = db.client();
  const relay = new DatabaseRunRelay({ sql, dialect: db.dialect }, { staleMs: 50 });
  await relay.createTable();
  await sql`INSERT INTO gemi_agent_runs (run_id, thread_id, instance_id, started_at, heartbeat_at)
            VALUES ('run_gone', 't1', 'gone', ${Date.now()}, ${Date.now()})`;
  expect((await relay.running("t1")).map((run) => run.runId)).toEqual(["run_gone"]);
  await Bun.sleep(80);
  expect(await relay.running("t1")).toEqual([]);
  await relay.ended("run_gone");
});

test.skipIf(!POSTGRES_URL)("on Postgres a NOTIFY wakes the other instance at once", async () => {
  const backend = serverBackend("postgres", "postgres", POSTGRES_URL!);
  // A poll far longer than the test: only a NOTIFY can deliver in time.
  const { A, B, store, open } = await instances(backend, [say("woken")], { pollMs: 60_000 });
  const { threadId } = await store.createThread({});
  const watch = await new B().watch(jsonRequest("/watch", { threadId }));
  const announced = (async () => {
    for await (const frame of decodeSSE(watch.body)) {
      if (frame.event.type === "run-start") return frame.event.runId;
    }
  })();
  // B's LISTEN is opened by its first wait; give it a moment to take hold.
  await Bun.sleep(300);
  const started = Date.now();
  const turn = await A.startTurn({ threadId, text: "hi" });
  expect(await announced).toBe(turn.runId);
  open(0);
  await turn.result();
  expect(Date.now() - started).toBeLessThan(5_000);
});
