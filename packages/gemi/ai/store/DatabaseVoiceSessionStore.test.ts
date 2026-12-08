process.env.SECRET ??= "database-voice-session-store-test-secret";

import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { Dialect } from "../../database/dialect";
import { HttpRequest } from "../../http/HttpRequest";
import { RequestContext } from "../../http/requestContext";
import { withTransaction } from "../../orm/context";
import { Agent } from "../Agent";
import { AgentController, MemoryAgentStore, MemoryLiveRuns } from "../AgentController";
import type { ProviderEvent } from "../AgentProvider";
import { FakeSocket, fakeSocketFactory } from "../providers/__fixtures__/fakeSocket";
import { openAITarget } from "../providers/endpoints";
import { fakeProvider } from "../providers/fakeProvider";
import { RealtimeClient } from "../providers/realtime";
import { VoiceBridge, type VoiceSummary } from "../VoiceBridge";
import type { VoiceConfig } from "../voiceConfig";
import type { VoiceSessionRecord } from "../voiceStore";
import {
  createVoiceSessionTableStatements,
  DatabaseVoiceSessionStore,
  type DatabaseVoiceSessionStoreOptions,
} from "./DatabaseVoiceSessionStore";

/**
 * The database voice session store (#1411), against SQLite always and against
 * Postgres and MySQL when `TEST_POSTGRES_URL` / `TEST_MYSQL_URL` are set. Each
 * test gets a table of its own. Two clients on one database stand for two
 * instances of the app.
 */

const POSTGRES_URL = process.env.TEST_POSTGRES_URL;
const MYSQL_URL = process.env.TEST_MYSQL_URL;

type Database = {
  dialect: Dialect;
  table: string;
  /** A store on a client of its own: another instance. */
  store(options?: DatabaseVoiceSessionStoreOptions): DatabaseVoiceSessionStore;
  dispose(): Promise<void>;
};
type Backend = { name: string; prepare(): Promise<Database> };

const suffix = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

function database(
  dialect: Dialect,
  url: string,
  table: string,
  cleanup: (first: SQL) => Promise<void>,
): Database {
  const clients: SQL[] = [];
  const first = new SQL(url);
  clients.push(first);
  let used = false;
  return {
    dialect,
    table,
    store(options = {}) {
      const sql = used ? new SQL(url) : first;
      if (used) clients.push(sql);
      used = true;
      return new DatabaseVoiceSessionStore({ sql, dialect }, { table, ...options });
    },
    async dispose() {
      await cleanup(first);
      await Promise.all(clients.map((client) => client.close()));
    },
  };
}

const sqlite: Backend = {
  name: "sqlite",
  async prepare() {
    const dir = mkdtempSync(join(tmpdir(), "gemi-voice-sessions-"));
    return database("sqlite", `sqlite://${join(dir, "voice.db")}`, "gemi_voice_sessions", async () => {
      rmSync(dir, { recursive: true, force: true });
    });
  },
};

function server(name: string, dialect: Dialect, url: string): Backend {
  return {
    name,
    async prepare() {
      // Mixed case: a statement that forgot to quote would miss the table.
      const table = `VoiceSessions_${suffix()}`;
      const quoted = dialect === "mysql" ? `\`${table}\`` : `"${table}"`;
      return database(dialect, url, table, async (first) => {
        await first.unsafe(`DROP TABLE IF EXISTS ${quoted}`);
      });
    },
  };
}

const backends: Backend[] = [
  sqlite,
  ...(POSTGRES_URL ? [server("postgres", "postgres", POSTGRES_URL)] : []),
  ...(MYSQL_URL ? [server("mysql", "mysql", MYSQL_URL)] : []),
];

if (!POSTGRES_URL || !MYSQL_URL) {
  describe("DatabaseVoiceSessionStore on the servers this run has no URL for", () => {
    test.skip(
      `postgres ${POSTGRES_URL ? "ran" : "did NOT run: set TEST_POSTGRES_URL"}, ` +
        `mysql ${MYSQL_URL ? "ran" : "did NOT run: set TEST_MYSQL_URL"}`,
      () => {},
    );
  });
}

const record = (id: string, extra: Partial<VoiceSessionRecord> = {}): VoiceSessionRecord => ({
  id,
  callId: `rtc_${id}`,
  threadId: "thread_1",
  owner: "user:1",
  body: { pageId: "p_1", nested: { ids: [1, 2] } },
  startedAt: 1_700_000_000_000,
  ...extra,
});

// --- the route, end to end, on two instances --------------------------------

const OFFER = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n";
const ANSWER = "v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\ns=-\r\n";
const finish = (): ProviderEvent => ({
  type: "finish",
  reason: "stop",
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
});

type PageBody = { pageId: string };

const realFetch = globalThis.fetch;
let fetches: { url: string; method?: string }[] = [];

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}

/** One app instance: a controller class whose `voiceStore` is `voiceStore`. */
function instance(
  voiceStore: DatabaseVoiceSessionStore,
  shared: { store: MemoryAgentStore; seen: { instructions: PageBody[]; notes: number; ends: VoiceSummary[] } },
) {
  const provider = fakeProvider([{ type: "text-delta", delta: "Done." }, finish()]);
  const realtime = new RealtimeClient(openAITarget({ apiKey: "sk-test" }), {
    model: "gpt-realtime-mini",
    webSocket: fakeSocketFactory,
  });
  const voice: VoiceConfig<PageBody> = {
    realtime,
    start: () => ({
      session: { instructions: "Be the page builder's voice." },
      contextNote: (body) => {
        shared.seen.notes += 1;
        return `The user is on page ${body.pageId}.`;
      },
      onEnd: (summary) => void shared.seen.ends.push(summary),
    }),
  };
  class PageChat extends AgentController<any, PageBody> {
    agent = Agent.create({ name: "page-chat", provider }) as any;
    store = shared.store;
    liveRuns = new MemoryLiveRuns();
    voiceStore = voiceStore;
    voice = voice;

    instructions(_req: HttpRequest<any, any>, { body }: { body: PageBody }) {
      shared.seen.instructions.push(body);
      return `You edit page ${body.pageId}.`;
    }
  }
  return async (
    method: "voiceStart" | "voiceUpdate" | "voiceEnd",
    payload: unknown,
    params: Record<string, string> = {},
  ) => {
    const httpMethod = { voiceStart: "POST", voiceUpdate: "PATCH", voiceEnd: "DELETE" }[method];
    const req = new HttpRequest<any, any>(
      new Request("http://localhost/api/chat/voice", {
        method: httpMethod,
        headers: { "Content-Type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      }),
      params,
    );
    return RequestContext.run(req, () => new PageChat()[method](req), { user: { id: 1 } } as any);
  };
}

for (const backend of backends) {
  describe(`DatabaseVoiceSessionStore on ${backend.name}`, () => {
    let db: Database;
    let store: DatabaseVoiceSessionStore;

    beforeEach(async () => {
      db = await backend.prepare();
      store = db.store();
      await store.createTable();
    });
    afterEach(async () => {
      await db.dispose();
    });

    test("create, get and update round-trip a record; an unknown id is null", async () => {
      await store.create(record("s1"));
      expect(await store.get("s1")).toEqual(record("s1"));
      expect(await store.get("nope")).toBeNull();

      await store.update("s1", { body: { pageId: "p_2" } });
      await store.update("s1", { endedAt: 1_700_000_060_000, endReason: "hangup" });
      expect(await store.get("s1")).toEqual(
        record("s1", { body: { pageId: "p_2" }, endedAt: 1_700_000_060_000, endReason: "hangup" }),
      );
      // A missing record is not an error, and an empty patch writes nothing.
      await store.update("nope", { body: {} });
      await store.update("s1", {});
      expect(await store.get("nope")).toBeNull();
    });

    test("a null owner stays null", async () => {
      await store.create(record("anon", { owner: null }));
      expect((await store.get("anon"))!.owner).toBeNull();
    });

    test("another instance reads and writes the same session; body and end do not overwrite each other", async () => {
      const other = db.store();
      await store.create(record("s1"));
      expect(await other.get("s1")).toEqual(record("s1"));

      // A PATCH on one instance and the bridge's end on the other, at once.
      await Promise.all([
        other.update("s1", { body: { pageId: "p_9" } }),
        store.update("s1", { endedAt: 1_700_000_001_000, endReason: "call_ended" }),
      ]);
      expect(await store.get("s1")).toMatchObject({
        body: { pageId: "p_9" },
        endedAt: 1_700_000_001_000,
        endReason: "call_ended",
      });
    });

    test("sweepEnded drops ended sessions after retainEndedMs, and abandoned ones after retainUnendedMs", async () => {
      const day = 24 * 60 * 60_000;
      const now = 1_800_000_000_000;
      store = db.store({ retainEndedMs: day, retainUnendedMs: 2 * day, sweepEveryMs: 0 });
      await store.create(record("old_ended", { startedAt: now - 3 * day, endedAt: now - day - 1 }));
      await store.create(record("new_ended", { startedAt: now - 3 * day, endedAt: now - day + 60_000 }));
      await store.create(record("abandoned", { startedAt: now - 2 * day - 1 }));
      await store.create(record("live", { startedAt: now - 60_000 }));

      expect(await store.sweepEnded({ now })).toEqual({ deleted: 2 });
      expect(await store.get("old_ended")).toBeNull();
      expect(await store.get("abandoned")).toBeNull();
      expect(await store.get("new_ended")).not.toBeNull();
      expect(await store.get("live")).not.toBeNull();
    });

    test("create sweeps at most every sweepEveryMs", async () => {
      const now = Date.now();
      await store.create(record("ended", { startedAt: 1, endedAt: 1 }));
      // The first create swept (before "ended" was there); the next does not.
      await store.create(record("next", { startedAt: now }));
      expect(await store.get("ended")).not.toBeNull();

      const eager = db.store({ sweepEveryMs: 1 });
      await new Promise((r) => setTimeout(r, 5));
      await eager.create(record("third", { startedAt: now }));
      expect(await eager.get("ended")).toBeNull();
      expect(await eager.get("next")).not.toBeNull();
    });

    test("joins an ORM transaction on its connection, and rolls back with it", async () => {
      const sql = (store as unknown as { sql: SQL }).sql;
      const named = new DatabaseVoiceSessionStore(
        { sql, dialect: db.dialect, name: "default" },
        { table: db.table },
      );
      await expect(
        withTransaction(
          sql,
          async () => {
            await named.create(record("rolled_back"));
            expect(await named.get("rolled_back")).not.toBeNull();
            throw new Error("roll back");
          },
          { connection: "default", dialect: db.dialect },
        ),
      ).rejects.toThrow("roll back");
      expect(await named.get("rolled_back")).toBeNull();
    });

    test("createTable is idempotent", async () => {
      await store.createTable();
      await store.create(record("s1"));
      await store.createTable();
      expect(await store.get("s1")).not.toBeNull();
    });

    describe("the voice routes on two instances", () => {
      beforeEach(() => {
        FakeSocket.all = [];
        fetches = [];
        globalThis.fetch = vi.fn(async (url: any, init: any) => {
          fetches.push({ url: String(url), method: init?.method });
          if (String(url).endsWith("/realtime/calls")) {
            return new Response(ANSWER, {
              status: 201,
              headers: { location: "/v1/realtime/calls/rtc_42" },
            });
          }
          return new Response(null, { status: 200 });
        }) as unknown as typeof fetch;
      });
      afterEach(() => {
        globalThis.fetch = realFetch;
        vi.restoreAllMocks();
      });

      test("a PATCH and a DELETE on the instance without the bridge reach the call", async () => {
        const shared = {
          store: new MemoryAgentStore(),
          seen: { instructions: [] as PageBody[], notes: 0, ends: [] as VoiceSummary[] },
        };
        const { threadId } = await shared.store.createThread({ userId: 1 });
        const a = instance(store, shared);
        const b = instance(db.store(), shared);
        /** B is another process: it does not hold A's bridge. */
        const onB = async <T>(fn: () => Promise<T>): Promise<T> => {
          const get = vi.spyOn(VoiceBridge, "get").mockReturnValue(undefined);
          try {
            return await fn();
          } finally {
            get.mockRestore();
          }
        };

        const started = (await a("voiceStart", { sdp: OFFER, threadId, pageId: "p_1" })) as any;
        await flush();
        const socket = FakeSocket.last();
        socket.serverOpen();
        await flush();

        // PATCH on B: written to the shared store. `contextNote` is the
        // holder's, so it does not fire.
        expect(
          await onB(() => b("voiceUpdate", { pageId: "p_2" }, { sessionId: started.sessionId })),
        ).toEqual({ updated: true });
        expect(shared.seen.notes).toBe(0);

        // A's next delegated turn runs with B's body.
        socket.serverSend({
          type: "response.function_call_arguments.done",
          response_id: "r1",
          item_id: "i1",
          call_id: "call_1",
          name: "ask_agent",
          arguments: JSON.stringify({ request: "Make the hero darker." }),
        });
        await vi.waitFor(() =>
          expect(socket.sent.some((e) => e.item?.type === "function_call_output")).toBe(true),
        );
        expect(shared.seen.instructions).toEqual([{ pageId: "p_2" }]);

        // DELETE on B: hung up at the vendor and recorded.
        expect(await onB(() => b("voiceEnd", undefined, { sessionId: started.sessionId }))).toEqual({
          ended: true,
        });
        expect(fetches.at(-1)).toEqual({
          url: "https://api.openai.com/v1/realtime/calls/rtc_42/hangup",
          method: "POST",
        });
        expect(await store.get(started.sessionId)).toMatchObject({ endReason: "hangup" });

        // The vendor ends the call: A's sideband sees it and runs `onEnd`.
        socket.serverClose(1000, "call ended");
        await vi.waitFor(() => expect(shared.seen.ends).toHaveLength(1));
        expect(shared.seen.ends[0]!.reason).toBe("call_ended");
        expect((await store.get(started.sessionId))!.endedAt).toEqual(expect.any(Number));

        // Ended: a PATCH on either instance is refused.
        const refused = (await onB(() =>
          b("voiceUpdate", { pageId: "p_3" }, { sessionId: started.sessionId }),
        )) as Response;
        expect(refused.status).toBe(409);
      });
    });
  });
}

describe("DatabaseVoiceSessionStore options", () => {
  test("refuses a table name that is not a plain identifier, and negative times", () => {
    const sql = {} as SQL;
    expect(
      () => new DatabaseVoiceSessionStore({ sql, dialect: "sqlite" }, { table: "x; DROP" }),
    ).toThrow(/plain identifier/);
    expect(
      () => new DatabaseVoiceSessionStore({ sql, dialect: "sqlite" }, { retainEndedMs: -1 }),
    ).toThrow(/retainEndedMs/);
  });

  test("the DDL has the ended_at index on every dialect", () => {
    for (const dialect of ["sqlite", "postgres", "mysql"] as const) {
      expect(createVoiceSessionTableStatements(dialect, "t").join("\n")).toMatch(
        /t_ended_at_started_at_idx/,
      );
    }
  });
});
