import type { SQL } from "bun";

import type { DatabaseConnection } from "../../database/Connection";
import type { Dialect } from "../../database/dialect";
import {
  defaultPostgresListener,
  type PostgresListenerFactory,
} from "../../services/change-feed/postgresListen";
import { DatabaseLockStore } from "../../services/lock/DatabaseLockStore";
import type { LockStore } from "../../services/lock/LockStore";
import type { AgentRun } from "../Agent";
import type { AgentStreamFrame } from "../types";
import { LiveRunNotFoundError } from "./LiveRuns";

/**
 * A run as the relay knows it: what another instance needs to announce it,
 * attach to it, stop it and wait for it.
 */
export type RelayedRun = {
  runId: string;
  threadId: string;
  /** Who started it (`AgentController.runOwner`), `null` for nobody in particular. */
  owner: string | null;
  clientRunId: string | null;
  /** Epoch milliseconds. */
  startedAt: number;
  /** Over and its messages stored, or its instance gone. */
  ended: boolean;
};

export type RelayPublishParams = {
  threadId: string;
  owner: string | null;
  clientRunId?: string;
  /**
   * Settles once the run's messages are stored. The run counts as going, for
   * every instance, until then, so a turn that supersedes it or queues behind
   * it reads a thread its answer is already in.
   */
  stored: Promise<unknown>;
  /** Called on the holder when another instance asks the run to stop. */
  onStop: (params: { reason?: string; byCaller: boolean }) => void;
  /** A failure past the start (a frame write, the end), for the app's log. */
  onError?: (error: unknown) => void;
};

/**
 * Runs, their frames and the thread lock, shared by every instance of the app
 * (#1416). `AgentController.runRelay`; `null` (the default) keeps everything
 * in the process, as `LiveRuns` does.
 *
 * The run itself still lives in the process that started it, which keeps it
 * in its `liveRuns` as before. The relay is what the others see of it: a
 * record (who, which thread, going or not), its frames as it emits them, a
 * flag to stop it, and the lock every instance takes before it looks at a
 * thread's runs and starts one.
 */
export interface RunRelay {
  /**
   * Takes the thread's lock, held by one instance at a time, waiting for it
   * as long as it takes. Resolves to its release.
   */
  lockThread(threadId: string): Promise<() => Promise<void>>;

  /**
   * Makes a run started here visible to every instance: resolves once it is
   * (so a turn that takes the lock next sees it), then copies its frames out
   * as it emits them, and marks it ended once `stored` settles. `mirrored`
   * settles then, and never rejects.
   */
  publish(run: AgentRun, params: RelayPublishParams): Promise<{ mirrored: Promise<void> }>;

  /** The runs going on the thread, on any instance, oldest first. */
  running(threadId: string): Promise<RelayedRun[]>;

  /** The thread's newest run, going or ended within `ttlMs`. */
  find(threadId: string): Promise<RelayedRun | null>;

  /** One run by id, going or ended within `ttlMs`. */
  get(runId: string): Promise<RelayedRun | null>;

  /** The run a client named before it had a `runId`, while it is going. */
  findByClientRunId(clientRunId: string): Promise<RelayedRun | null>;

  /**
   * The run's frames from `from` (all of them when omitted), then live ones
   * until it ends. Rejects with `LiveRunNotFoundError` for a run it does not
   * know, before any frame.
   */
  replay(runId: string, from?: number): Promise<AsyncIterable<AgentStreamFrame>>;

  /** Asks the instance holding the run to stop it. */
  stop(runId: string, params: { reason?: string; byCaller: boolean }): Promise<void>;

  /** Settles once the run has ended and its messages are stored, or its instance is gone. */
  ended(runId: string): Promise<void>;

  /**
   * Calls `onRun` for each run that starts on the thread from now on, and once
   * for each already going. Answers the function that stops it.
   */
  watch(threadId: string, onRun: (run: RelayedRun) => void): () => void;
}

export type DatabaseRunRelayOptions = {
  /** The runs table. Default `gemi_agent_runs`. */
  table?: string;
  /** The frames table. Default `gemi_agent_run_frames`. */
  framesTable?: string;
  /**
   * The thread lock's store. Default a `DatabaseLockStore` on the same
   * connection (its `gemi_locks` table).
   */
  locks?: LockStore;
  /**
   * How often a reader on another instance looks for news, in milliseconds,
   * when nothing woke it. On Postgres a `NOTIFY` wakes it at once and this is
   * the safety net. Default `250`.
   */
  pollMs?: number;
  /** How long the holder gathers frames before writing them, in milliseconds. Default `50`. */
  flushMs?: number;
  /** How often the holder says its runs are still going. Default `5000`. */
  heartbeatMs?: number;
  /** A going run not heard from for this long counts as ended (its instance died). Default `30000`. */
  staleMs?: number;
  /** How long an ended run can still be attached to and read, as `LiveRuns.ttlMs`. Default `60000`. */
  ttlMs?: number;
  /** Ended runs and their frames are deleted this long after they ended. Default 10 minutes. */
  retainMs?: number;
  /** `publish` sweeps at most this often per process. Default 10 minutes; `0` turns it off. */
  sweepEveryMs?: number;
  /** The thread lock's lease, renewed while it is held. Default `30000`. */
  lockTtlMs?: number;
  /** Postgres only: the `NOTIFY` channel. Default `gemi_agent_runs`. */
  notifyChannel?: string;
  /** Postgres only: opens the `LISTEN` connection. Default as the change feed's. */
  listener?: PostgresListenerFactory;
};

type Connection = Pick<DatabaseConnection, "sql" | "dialect"> &
  Partial<Pick<DatabaseConnection, "name" | "url">>;
type Row = Record<string, unknown>;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The relay in two tables of the app's database (#1416): one row per run,
 * and its frames in chunks as the holder writes them. Written for SQLite,
 * Postgres and MySQL 8 / MariaDB 10.6+ in raw SQL, like the other database
 * stores. The tables are the app's to create: add the Prisma models from the
 * docs, or call `createTable()`.
 *
 *     export const runRelay = new DatabaseRunRelay(app(DatabaseManager).connection());
 *
 *     class ChatController extends AgentController<typeof agent, Body> {
 *       runRelay = runRelay;
 *     }
 *
 * - **Wake-ups.** On Postgres every write is followed by a `NOTIFY`, and one
 *   `LISTEN` connection per process wakes its readers at once. Elsewhere (or
 *   when this Bun cannot `LISTEN`) readers poll every `pollMs`.
 * - **Liveness.** The holder touches its runs every `heartbeatMs`; a going
 *   run not touched for `staleMs` counts as ended, so a crashed instance does
 *   not leave its threads busy.
 * - **The lock** is a `LockStore` lease (`gemi_locks` by default), renewed
 *   while held.
 */
export class DatabaseRunRelay implements RunRelay {
  readonly table: string;
  readonly framesTable: string;
  readonly locks: LockStore;
  private readonly sql: SQL;
  private readonly dialect: Dialect;
  private readonly url: string | undefined;
  private readonly pollMs: number;
  private readonly flushMs: number;
  private readonly heartbeatMs: number;
  private readonly staleMs: number;
  private readonly ttlMs: number;
  private readonly retainMs: number;
  private readonly sweepEveryMs: number;
  private readonly lockTtlMs: number;
  private readonly notifyChannel: string;
  private readonly listener: PostgresListenerFactory;
  private readonly instance = crypto.randomUUID();
  private lastSweep = 0;

  /** Woken by a `NOTIFY` (or a write here): every reader looks again. */
  private wakers = new Set<() => void>();
  private listening: Promise<void> | null = null;
  private listenClose: (() => Promise<void>) | null = null;

  /** Runs this process holds and has published. */
  private own = new Map<string, RelayPublishParams>();
  /** Of those, the ones already told to stop. */
  private stopped = new Set<string>();
  private ownLoop: Promise<void> | null = null;

  /** Threads watched here, each with its listeners and what they have heard. */
  private watched = new Map<string, Map<(run: RelayedRun) => void, Set<string>>>();
  private watchLoop: Promise<void> | null = null;

  constructor(connection: Connection, options: DatabaseRunRelayOptions = {}) {
    const table = options.table ?? "gemi_agent_runs";
    const framesTable = options.framesTable ?? "gemi_agent_run_frames";
    const notifyChannel = options.notifyChannel ?? "gemi_agent_runs";
    for (const name of [table, framesTable, notifyChannel]) {
      if (!IDENTIFIER.test(name)) {
        throw new Error(`"${name}" is not a plain identifier. Use letters, digits and underscores.`);
      }
    }
    this.table = table;
    this.framesTable = framesTable;
    this.notifyChannel = notifyChannel;
    this.sql = connection.sql;
    this.dialect = connection.dialect;
    this.url = connection.url;
    this.locks = options.locks ?? new DatabaseLockStore(connection);
    this.pollMs = ms(options.pollMs ?? 250, "pollMs");
    this.flushMs = ms(options.flushMs ?? 50, "flushMs");
    this.heartbeatMs = ms(options.heartbeatMs ?? 5_000, "heartbeatMs");
    this.staleMs = ms(options.staleMs ?? 30_000, "staleMs");
    this.ttlMs = ms(options.ttlMs ?? 60_000, "ttlMs");
    this.retainMs = ms(options.retainMs ?? 10 * 60_000, "retainMs");
    this.sweepEveryMs = ms(options.sweepEveryMs ?? 10 * 60_000, "sweepEveryMs");
    this.lockTtlMs = ms(options.lockTtlMs ?? 30_000, "lockTtlMs");
    this.listener = options.listener ?? defaultPostgresListener;
  }

  /**
   * Creates both tables (and the default lock store's) if they do not exist:
   * the DDL Prisma generates for the models in the docs.
   */
  async createTable(): Promise<void> {
    for (const statement of createRunRelayTableStatements(this.dialect, this.table, this.framesTable)) {
      await this.sql.unsafe(statement);
    }
    if (this.locks instanceof DatabaseLockStore) await this.locks.createTable();
  }

  // --- the lock ------------------------------------------------------------

  async lockThread(threadId: string): Promise<() => Promise<void>> {
    const name = `gemi:agent-thread:${threadId}`;
    const owner = `${this.instance}:${crypto.randomUUID()}`;
    let token: number | null = null;
    let delay = 5;
    for (;;) {
      token = await this.locks.acquire(name, owner, this.lockTtlMs);
      if (token !== null) break;
      // Woken by the holder's release on Postgres; otherwise a short backoff.
      await this.wait(Math.min(delay, this.pollMs));
      delay *= 2;
    }
    const held = token;
    const renew = setInterval(
      () => void this.locks.extend(name, owner, held, this.lockTtlMs).catch(() => undefined),
      Math.max(1, Math.floor(this.lockTtlMs / 3)),
    );
    (renew as { unref?: () => void }).unref?.();
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      clearInterval(renew);
      await this.locks.release(name, owner, held);
      await this.notify();
    };
  }

  // --- the holder's side ---------------------------------------------------

  async publish(run: AgentRun, params: RelayPublishParams): Promise<{ mirrored: Promise<void> }> {
    void this.sweepNow();
    const now = Date.now();
    const q = this.sql;
    await q`
      INSERT INTO ${this.name(q, this.table)}
        (run_id, thread_id, owner, client_run_id, instance_id, started_at, heartbeat_at)
      VALUES
        (${run.runId}, ${params.threadId}, ${params.owner}, ${params.clientRunId ?? null},
         ${this.instance}, ${this.int(q, now)}, ${this.int(q, now)})
    `;
    await this.notify();
    this.own.set(run.runId, params);
    this.ownLoop ??= this.followOwn();
    const mirrored = this.mirror(run, params).finally(() => {
      this.own.delete(run.runId);
      this.stopped.delete(run.runId);
    });
    return { mirrored };
  }

  /** Copies the run's frames out in chunks, then marks it ended once it is stored. */
  private async mirror(run: AgentRun, params: RelayPublishParams): Promise<void> {
    const report = (error: unknown) => {
      try {
        params.onError?.(error);
      } catch {
        // Nothing left to tell.
      }
    };
    let chunk: AgentStreamFrame[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let writing: Promise<void> = Promise.resolve();
    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (chunk.length === 0) return writing;
      const frames = chunk;
      chunk = [];
      // One write at a time, so chunks land in order.
      writing = writing.then(() => this.writeFrames(run.runId, frames)).catch(report);
      return writing;
    };
    try {
      for await (const frame of run.frames()) {
        chunk.push(frame);
        timer ??= setTimeout(flush, this.flushMs);
      }
    } catch (error) {
      report(error);
    }
    await flush();
    await params.stored.then(noop, noop);
    try {
      const q = this.sql;
      await q`
        UPDATE ${this.name(q, this.table)} SET ended_at = ${this.int(q, Date.now())}
        WHERE run_id = ${run.runId}
      `;
      await this.notify();
    } catch (error) {
      // It counts as ended once its heartbeat stops, `staleMs` from now.
      report(error);
    }
  }

  private async writeFrames(runId: string, frames: AgentStreamFrame[]): Promise<void> {
    const q = this.sql;
    await q`
      INSERT INTO ${this.name(q, this.framesTable)} (run_id, seq, last_seq, frames)
      VALUES (${runId}, ${this.int(q, frames[0]!.seq)}, ${this.int(q, frames.at(-1)!.seq)},
              ${JSON.stringify(frames)})
    `;
    await this.notify();
  }

  /** While runs are held here: their heartbeat, and stops asked by other instances. */
  private async followOwn(): Promise<void> {
    let beat = Date.now();
    try {
      while (this.own.size > 0) {
        const ids = [...this.own.keys()];
        const q = this.sql;
        try {
          const rows: Row[] = await q`
            SELECT run_id, stop_reason, stop_by_caller FROM ${this.name(q, this.table)}
            WHERE run_id IN ${q(ids)} AND stop_requested_at IS NOT NULL
          `;
          for (const row of rows) {
            const runId = String(row.run_id);
            const params = this.own.get(runId);
            // Stopped once; its heartbeat goes on while it unwinds.
            if (!params || this.stopped.has(runId)) continue;
            this.stopped.add(runId);
            try {
              params.onStop({
                reason: row.stop_reason == null ? undefined : String(row.stop_reason),
                byCaller: Number(row.stop_by_caller) === 1,
              });
            } catch (error) {
              params.onError?.(error);
            }
          }
          if (Date.now() - beat >= this.heartbeatMs) {
            beat = Date.now();
            await q`
              UPDATE ${this.name(q, this.table)} SET heartbeat_at = ${this.int(q, beat)}
              WHERE run_id IN ${q(ids)} AND ended_at IS NULL
            `;
          }
        } catch {
          // Looked at again next time.
        }
        await this.wait(this.pollMs);
      }
    } finally {
      this.ownLoop = null;
      // A run published while the loop was ending.
      if (this.own.size > 0) this.ownLoop = this.followOwn();
    }
  }

  // --- everyone's side -----------------------------------------------------

  async running(threadId: string): Promise<RelayedRun[]> {
    const q = this.sql;
    const rows: Row[] = await q`
      SELECT * FROM ${this.name(q, this.table)}
      WHERE thread_id = ${threadId} AND ended_at IS NULL
        AND heartbeat_at > ${this.int(q, Date.now() - this.staleMs)}
      ORDER BY started_at, run_id
    `;
    return rows.map((row) => this.runOf(row));
  }

  async find(threadId: string): Promise<RelayedRun | null> {
    const q = this.sql;
    const rows: Row[] = await q`
      SELECT * FROM ${this.name(q, this.table)}
      WHERE thread_id = ${threadId}
      ORDER BY started_at DESC, run_id DESC
      LIMIT 1
    `;
    const run = rows[0] ? this.runOf(rows[0]) : null;
    return run && this.attachable(rows[0]!) ? run : null;
  }

  async get(runId: string): Promise<RelayedRun | null> {
    const q = this.sql;
    const rows: Row[] = await q`SELECT * FROM ${this.name(q, this.table)} WHERE run_id = ${runId}`;
    return rows[0] && this.attachable(rows[0]) ? this.runOf(rows[0]) : null;
  }

  async findByClientRunId(clientRunId: string): Promise<RelayedRun | null> {
    const q = this.sql;
    const rows: Row[] = await q`
      SELECT * FROM ${this.name(q, this.table)} WHERE client_run_id = ${clientRunId}
      ORDER BY started_at DESC LIMIT 1
    `;
    const run = rows[0] ? this.runOf(rows[0]) : null;
    return run && !run.ended ? run : null;
  }

  async replay(runId: string, from?: number): Promise<AsyncIterable<AgentStreamFrame>> {
    if (!(await this.get(runId))) throw new LiveRunNotFoundError(runId);
    return this.frames(runId, from ?? 0);
  }

  private async *frames(runId: string, from: number): AsyncGenerator<AgentStreamFrame> {
    let cursor = from;
    for (;;) {
      // Whether it had ended is read before the frames: its last chunk is
      // written before its end, so an end seen here means none is missed.
      const run = await this.get(runId);
      const q = this.sql;
      const rows: Row[] = await q`
        SELECT frames FROM ${this.name(q, this.framesTable)}
        WHERE run_id = ${runId} AND last_seq >= ${this.int(q, cursor)}
        ORDER BY seq
      `;
      for (const row of rows) {
        for (const frame of JSON.parse(String(row.frames)) as AgentStreamFrame[]) {
          if (frame.seq < cursor) continue;
          yield frame;
          cursor = frame.seq + 1;
        }
      }
      if (!run || run.ended) return;
      if (rows.length === 0) await this.wait(this.pollMs);
    }
  }

  async stop(runId: string, params: { reason?: string; byCaller: boolean }): Promise<void> {
    const q = this.sql;
    await q`
      UPDATE ${this.name(q, this.table)}
      SET stop_requested_at = ${this.int(q, Date.now())}, stop_reason = ${params.reason ?? null},
          stop_by_caller = ${params.byCaller ? 1 : 0}
      WHERE run_id = ${runId} AND ended_at IS NULL AND stop_requested_at IS NULL
    `;
    await this.notify();
  }

  async ended(runId: string): Promise<void> {
    for (;;) {
      const run = await this.get(runId).catch(() => undefined);
      // Gone from the table (swept) is ended too.
      if (run === null || run?.ended) return;
      await this.wait(this.pollMs);
    }
  }

  watch(threadId: string, onRun: (run: RelayedRun) => void): () => void {
    let listeners = this.watched.get(threadId);
    if (!listeners) {
      listeners = new Map();
      this.watched.set(threadId, listeners);
    }
    listeners.set(onRun, new Set());
    this.watchLoop ??= this.followWatched();
    this.wake();
    return () => {
      const current = this.watched.get(threadId);
      current?.delete(onRun);
      if (current?.size === 0) this.watched.delete(threadId);
    };
  }

  /** One query a tick for every thread watched in this process. */
  private async followWatched(): Promise<void> {
    try {
      while (this.watched.size > 0) {
        const threads = [...this.watched.keys()];
        try {
          const going = new Map<string, RelayedRun[]>();
          for (let i = 0; i < threads.length; i += 500) {
            const q = this.sql;
            const rows: Row[] = await q`
              SELECT * FROM ${this.name(q, this.table)}
              WHERE thread_id IN ${q(threads.slice(i, i + 500))} AND ended_at IS NULL
                AND heartbeat_at > ${this.int(q, Date.now() - this.staleMs)}
              ORDER BY started_at, run_id
            `;
            for (const row of rows) {
              const run = this.runOf(row);
              going.set(run.threadId, [...(going.get(run.threadId) ?? []), run]);
            }
          }
          for (const [threadId, listeners] of this.watched) {
            const runs = going.get(threadId) ?? [];
            for (const [onRun, heard] of listeners) {
              for (const run of runs) {
                if (heard.has(run.runId)) continue;
                heard.add(run.runId);
                try {
                  onRun(run);
                } catch {
                  // A closed stream; its own close removes it.
                }
              }
              // Only runs still going are remembered.
              for (const runId of heard) {
                if (!runs.some((run) => run.runId === runId)) heard.delete(runId);
              }
            }
          }
        } catch {
          // Looked at again next time.
        }
        await this.wait(this.pollMs);
      }
    } finally {
      this.watchLoop = null;
      if (this.watched.size > 0) this.watchLoop = this.followWatched();
    }
  }

  /**
   * Deletes runs that ended more than `retainMs` ago, runs whose instance has
   * been gone as long, and their frames. Answers how many runs went.
   */
  async sweep(options: { now?: number } = {}): Promise<{ deleted: number }> {
    const before = (options.now ?? Date.now()) - this.retainMs;
    const q = this.sql;
    const rows: Row[] = await q`
      SELECT run_id FROM ${this.name(q, this.table)}
      WHERE (ended_at IS NOT NULL AND ended_at < ${this.int(q, before)})
         OR (ended_at IS NULL AND heartbeat_at < ${this.int(q, before)})
    `;
    const ids = rows.map((row) => String(row.run_id));
    for (let i = 0; i < ids.length; i += 500) {
      const some = ids.slice(i, i + 500);
      await q`DELETE FROM ${this.name(q, this.framesTable)} WHERE run_id IN ${q(some)}`;
      await q`DELETE FROM ${this.name(q, this.table)} WHERE run_id IN ${q(some)}`;
    }
    return { deleted: ids.length };
  }

  /** Stops listening. The relay still works afterwards, by polling. */
  async close(): Promise<void> {
    const close = this.listenClose;
    this.listenClose = null;
    await close?.();
  }

  private async sweepNow(): Promise<void> {
    if (this.sweepEveryMs === 0) return;
    const now = Date.now();
    if (now - this.lastSweep < this.sweepEveryMs) return;
    this.lastSweep = now;
    await this.sweep({ now }).catch(() => undefined);
  }

  // --- wake-ups ------------------------------------------------------------

  /** Resolves after `timeout`, or sooner when a write (here or, on Postgres, anywhere) wakes it. */
  private wait(timeout: number): Promise<void> {
    void this.listen();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeout);
      // A reader is never the reason a process stays up.
      (timer as { unref?: () => void }).unref?.();
      this.wakers.add(done);
    });
  }

  private wake(): void {
    for (const done of Array.from(this.wakers)) done();
  }

  private async notify(): Promise<void> {
    this.wake();
    if (this.dialect !== "postgres") return;
    const q = this.sql;
    await q`SELECT pg_notify(${this.notifyChannel}, '')`.catch(() => undefined);
  }

  /** One `LISTEN` per relay, on Postgres, opened on the first wait. Polling when it cannot. */
  private listen(): Promise<void> {
    if (this.listening) return this.listening;
    this.listening = (async () => {
      if (this.dialect !== "postgres" || !this.url) return;
      try {
        const client = await this.listener(this.url);
        await client.listen(
          this.notifyChannel,
          () => this.wake(),
          () => this.wake(),
        );
        this.listenClose = () => client.close();
      } catch {
        // No `LISTEN` here (Bun 1.3 without the `postgres` package): readers
        // poll every `pollMs`, which is the same answer, later.
      }
    })();
    return this.listening;
  }

  // --- rows ----------------------------------------------------------------

  private runOf(row: Row): RelayedRun {
    return {
      runId: String(row.run_id),
      threadId: String(row.thread_id),
      owner: row.owner == null ? null : String(row.owner),
      clientRunId: row.client_run_id == null ? null : String(row.client_run_id),
      startedAt: Number(row.started_at),
      ended:
        row.ended_at != null || Number(row.heartbeat_at) <= Date.now() - this.staleMs,
    };
  }

  /** Going, or ended within `ttlMs`. */
  private attachable(row: Row): boolean {
    if (row.ended_at == null) return true;
    return Number(row.ended_at) > Date.now() - this.ttlMs;
  }

  private name(q: SQL, table: string) {
    const mysql = this.dialect === "mysql" || this.dialect === "mariadb";
    return q.unsafe(mysql ? `\`${table}\`` : `"${table}"`);
  }

  private int(q: SQL, value: number) {
    const n = Math.max(0, Math.round(value));
    return this.dialect === "mysql" || this.dialect === "mariadb"
      ? q`CAST(${n} AS SIGNED)`
      : q`CAST(${n} AS BIGINT)`;
  }
}

function ms(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`DatabaseRunRelay: ${name} must be a number of milliseconds, 0 or more.`);
  }
  return value;
}

function noop() {}

/** Both tables as Prisma generates them for the models in the docs, with `IF NOT EXISTS`. */
export function createRunRelayTableStatements(
  dialect: Dialect,
  table: string,
  framesTable: string,
): string[] {
  if (dialect === "mysql" || dialect === "mariadb") {
    return [
      `CREATE TABLE IF NOT EXISTS \`${table}\` (
    \`run_id\` VARCHAR(191) NOT NULL,
    \`thread_id\` VARCHAR(191) NOT NULL,
    \`owner\` VARCHAR(191) NULL,
    \`client_run_id\` VARCHAR(191) NULL,
    \`instance_id\` VARCHAR(191) NOT NULL,
    \`started_at\` BIGINT NOT NULL,
    \`heartbeat_at\` BIGINT NOT NULL,
    \`ended_at\` BIGINT NULL,
    \`stop_requested_at\` BIGINT NULL,
    \`stop_reason\` TEXT NULL,
    \`stop_by_caller\` INTEGER NOT NULL DEFAULT 0,

    INDEX \`${table}_thread_id_started_at_idx\`(\`thread_id\`, \`started_at\`),
    INDEX \`${table}_client_run_id_idx\`(\`client_run_id\`),
    PRIMARY KEY (\`run_id\`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS \`${framesTable}\` (
    \`run_id\` VARCHAR(191) NOT NULL,
    \`seq\` BIGINT NOT NULL,
    \`last_seq\` BIGINT NOT NULL,
    \`frames\` LONGTEXT NOT NULL,

    PRIMARY KEY (\`run_id\`, \`seq\`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
    ];
  }
  const sqlite = dialect === "sqlite";
  return [
    `CREATE TABLE IF NOT EXISTS "${table}" (
    "run_id" TEXT NOT NULL${sqlite ? " PRIMARY KEY" : ""},
    "thread_id" TEXT NOT NULL,
    "owner" TEXT,
    "client_run_id" TEXT,
    "instance_id" TEXT NOT NULL,
    "started_at" BIGINT NOT NULL,
    "heartbeat_at" BIGINT NOT NULL,
    "ended_at" BIGINT,
    "stop_requested_at" BIGINT,
    "stop_reason" TEXT,
    "stop_by_caller" INTEGER NOT NULL DEFAULT 0${sqlite ? "" : `,\n\n    CONSTRAINT "${table}_pkey" PRIMARY KEY ("run_id")`}
)`,
    `CREATE INDEX IF NOT EXISTS "${table}_thread_id_started_at_idx" ON "${table}"("thread_id", "started_at")`,
    `CREATE INDEX IF NOT EXISTS "${table}_client_run_id_idx" ON "${table}"("client_run_id")`,
    `CREATE TABLE IF NOT EXISTS "${framesTable}" (
    "run_id" TEXT NOT NULL,
    "seq" BIGINT NOT NULL,
    "last_seq" BIGINT NOT NULL,
    "frames" TEXT NOT NULL,

    CONSTRAINT "${framesTable}_pkey" PRIMARY KEY ("run_id", "seq")
)`,
  ];
}
