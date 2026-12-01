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
import { FrameCursorEvictedError, LiveRunNotFoundError } from "./LiveRuns";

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
   * as long as it takes. Its lease is renewed while it is held; `held()`
   * answers whether it still is, which a renewal that failed or found
   * another holder makes `false`.
   */
  lockThread(threadId: string): Promise<ThreadLease>;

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
   * until it ends, or until `signal` aborts. Rejects with
   * `LiveRunNotFoundError` for a run it does not know, before any frame. A
   * frame missing from the copy (a write that failed for good) ends the
   * stream with `FrameCursorEvictedError`, so the reader reloads the thread
   * rather than show a hole.
   */
  replay(
    runId: string,
    from?: number,
    options?: { signal?: AbortSignal },
  ): Promise<AsyncIterable<AgentStreamFrame>>;

  /** Asks the instance holding the run to stop it. */
  stop(runId: string, params: { reason?: string; byCaller: boolean }): Promise<void>;

  /**
   * Settles once the run has ended and its messages are stored, or its
   * instance is gone. Rejects when the relay stays unreachable for `staleMs`.
   */
  ended(runId: string): Promise<void>;

  /**
   * Calls `onRun` for each run that starts on the thread from now on, and once
   * for each already going. Answers the function that stops it.
   */
  watch(threadId: string, onRun: (run: RelayedRun) => void): () => void;
}

/** The thread's lock, as `RunRelay.lockThread` answers it. */
export type ThreadLease = {
  /** Whether the lease is still this holder's. */
  held(): Promise<boolean>;
  release(): Promise<void>;
};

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
  /** How long the holder gathers frames before writing them, in milliseconds. Default `50`. A write that fails is tried twice more. */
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
 *   not leave its threads busy. Every time is the database's clock, so
 *   instances whose clocks disagree still agree on that.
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

  /**
   * Who waits for news, by what the news is about: `run:<id>` (its frames,
   * its end, a stop), `thread:<id>` (a run started or ended on it) and
   * `lock:<id>` (the thread's lock let go). A write wakes only its own key's
   * waiters, here and, on Postgres, through the `NOTIFY` payload, everywhere.
   */
  private wakers = new Map<string, Set<() => void>>();
  private listening: Promise<void> | null = null;
  private listenClose: (() => Promise<void>) | null = null;
  /** Whether the `LISTEN` took hold: then a `NOTIFY` comes back here too, and wakes this process. */
  private listens = false;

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

  async lockThread(threadId: string): Promise<ThreadLease> {
    const name = `${LOCK_PREFIX}${threadId}`;
    const owner = `${this.instance}:${crypto.randomUUID()}`;
    let token: number | null = null;
    let delay = 5;
    for (;;) {
      token = await this.locks.acquire(name, owner, this.lockTtlMs);
      if (token !== null) break;
      // Woken by the holder's release; otherwise a short backoff.
      await this.wait(`lock:${threadId}`, Math.min(delay, this.pollMs));
      delay *= 2;
    }
    const held = token;
    // A renewal that finds another holder, or fails, loses the lease: from
    // then on `held()` says so, without another round trip.
    let lost = false;
    const renew = setInterval(() => {
      this.locks.extend(name, owner, held, this.lockTtlMs).then(
        (kept) => {
          if (!kept) lost = true;
        },
        () => {
          lost = true;
        },
      );
    }, Math.max(1, Math.floor(this.lockTtlMs / 3)));
    (renew as { unref?: () => void }).unref?.();
    let released = false;
    return {
      held: async () => {
        if (lost || released) return false;
        if (!(await this.locks.held(name, owner, held))) lost = true;
        return !lost;
      },
      release: async () => {
        if (released) return;
        released = true;
        clearInterval(renew);
        await this.locks.release(name, owner, held);
        await this.notify(`lock:${threadId}`);
      },
    };
  }

  // --- the holder's side ---------------------------------------------------

  async publish(run: AgentRun, params: RelayPublishParams): Promise<{ mirrored: Promise<void> }> {
    void this.sweepNow();
    const q = this.sql;
    const now = this.now(q);
    await q`
      INSERT INTO ${this.name(q, this.table)}
        (run_id, thread_id, owner, client_run_id, instance_id, started_at, heartbeat_at)
      VALUES
        (${run.runId}, ${params.threadId}, ${params.owner}, ${params.clientRunId ?? null},
         ${this.instance}, ${now}, ${now})
    `;
    await this.notify(`thread:${params.threadId}`);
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
    // Set when a chunk could not be written even after retries. Later chunks
    // are not written either: the copy has a hole from there, and a reader
    // that reaches it is told so (see `frames`) instead of reading past it.
    let broken = false;
    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (chunk.length === 0 || broken) return writing;
      const frames = chunk;
      chunk = [];
      // One write at a time, so chunks land in order.
      writing = writing.then(async () => {
        if (broken) return;
        try {
          await this.writeFrames(run.runId, frames);
        } catch (error) {
          broken = true;
          report(error);
        }
      });
      return writing;
    };
    try {
      for await (const frame of run.frames()) {
        if (broken) continue;
        chunk.push(frame);
        timer ??= setTimeout(flush, this.flushMs);
      }
    } catch (error) {
      report(error);
    }
    await flush();
    await params.stored.then(noop, noop);
    try {
      await retried(async () => {
        const q = this.sql;
        await q`UPDATE ${this.name(q, this.table)} SET ended_at = ${this.now(q)} WHERE run_id = ${run.runId}`;
      });
      await this.notify(`run:${run.runId}`, `thread:${params.threadId}`);
    } catch (error) {
      // It counts as ended once its heartbeat stops, `staleMs` from now.
      report(error);
    }
  }

  /** One chunk, tried three times: a lost chunk is a hole in every reader's copy. */
  private async writeFrames(runId: string, frames: AgentStreamFrame[]): Promise<void> {
    await retried(async () => {
      const q = this.sql;
      // Idempotent, so a retry after a write that did land (its answer lost)
      // does not fail on the key.
      await q`DELETE FROM ${this.name(q, this.framesTable)} WHERE run_id = ${runId} AND seq = ${this.int(q, frames[0]!.seq)}`;
      await q`
        INSERT INTO ${this.name(q, this.framesTable)} (run_id, seq, last_seq, frames)
        VALUES (${runId}, ${this.int(q, frames[0]!.seq)}, ${this.int(q, frames.at(-1)!.seq)},
                ${JSON.stringify(frames)})
      `;
    });
    await this.notify(`run:${runId}`);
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
              UPDATE ${this.name(q, this.table)} SET heartbeat_at = ${this.now(q)}
              WHERE run_id IN ${q(ids)} AND ended_at IS NULL
            `;
          }
        } catch {
          // Looked at again next time.
        }
        await this.wait(OWN, this.pollMs);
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
      SELECT ${this.columns(q)} FROM ${this.name(q, this.table)}
      WHERE thread_id = ${threadId} AND ended_at IS NULL
        AND heartbeat_at > ${this.now(q)} - ${this.int(q, this.staleMs)}
      ORDER BY started_at, run_id
    `;
    return rows.map(runOf);
  }

  async find(threadId: string): Promise<RelayedRun | null> {
    const q = this.sql;
    const rows: Row[] = await q`
      SELECT ${this.columns(q)} FROM ${this.name(q, this.table)}
      WHERE thread_id = ${threadId}
      ORDER BY started_at DESC, run_id DESC
      LIMIT 1
    `;
    return rows[0] && Number(rows[0].gemi_attachable) === 1 ? runOf(rows[0]) : null;
  }

  async get(runId: string): Promise<(RelayedRun & { stale: boolean }) | null> {
    const q = this.sql;
    const rows: Row[] = await q`
      SELECT ${this.columns(q)} FROM ${this.name(q, this.table)} WHERE run_id = ${runId}
    `;
    return rows[0] && Number(rows[0].gemi_attachable) === 1 ? runOf(rows[0]) : null;
  }

  async findByClientRunId(clientRunId: string): Promise<RelayedRun | null> {
    const q = this.sql;
    const rows: Row[] = await q`
      SELECT ${this.columns(q)} FROM ${this.name(q, this.table)} WHERE client_run_id = ${clientRunId}
      ORDER BY started_at DESC LIMIT 1
    `;
    const run = rows[0] ? runOf(rows[0]) : null;
    return run && !run.ended ? run : null;
  }

  async replay(
    runId: string,
    from?: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<AsyncIterable<AgentStreamFrame>> {
    if (!(await this.get(runId))) throw new LiveRunNotFoundError(runId);
    return this.frames(runId, from ?? 0, options.signal);
  }

  private async *frames(
    runId: string,
    from: number,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<AgentStreamFrame> {
    let cursor = from;
    // `seq` counts from 1 with no gaps, so the next frame is known exactly.
    let next = Math.max(from, 1);
    let sawEnd = false;
    for (;;) {
      if (signal?.aborted) return;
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
          // A chunk that was never written: the reader is told rather than
          // handed a message with a piece missing.
          if (frame.seq > next) throw new FrameCursorEvictedError(runId, next, frame.seq);
          if (signal?.aborted) return;
          yield frame;
          if (frame.event.type === "run-end") sawEnd = true;
          cursor = frame.seq + 1;
          next = cursor;
        }
      }
      if (!run || run.ended) {
        // Ended with its tail missing (the last chunk never written): the
        // same hole, at the end. A run whose instance died has no end to
        // show, and a reader that resumed past the end has nothing to miss.
        if (!sawEnd && run && !run.stale && !(await this.endWritten(runId))) {
          throw new FrameCursorEvictedError(runId, next, next);
        }
        return;
      }
      if (rows.length === 0) await this.wait(`run:${runId}`, this.pollMs, signal);
    }
  }

  /** Whether the run's copy ends with its `run-end`. */
  private async endWritten(runId: string): Promise<boolean> {
    const q = this.sql;
    const rows: Row[] = await q`
      SELECT frames FROM ${this.name(q, this.framesTable)}
      WHERE run_id = ${runId} ORDER BY seq DESC LIMIT 1
    `;
    if (!rows[0]) return false;
    const frames = JSON.parse(String(rows[0].frames)) as AgentStreamFrame[];
    return frames.at(-1)?.event.type === "run-end";
  }

  async stop(runId: string, params: { reason?: string; byCaller: boolean }): Promise<void> {
    const q = this.sql;
    await q`
      UPDATE ${this.name(q, this.table)}
      SET stop_requested_at = ${this.now(q)}, stop_reason = ${params.reason ?? null},
          stop_by_caller = ${params.byCaller ? 1 : 0}
      WHERE run_id = ${runId} AND ended_at IS NULL AND stop_requested_at IS NULL
    `;
    await this.notify(`run:${runId}`);
  }

  async ended(runId: string): Promise<void> {
    let failingSince: number | null = null;
    for (;;) {
      try {
        const run = await this.get(runId);
        failingSince = null;
        // Gone from the table (swept) is ended too.
        if (run === null || run.ended) return;
      } catch (error) {
        // An unreachable relay is not an answer; one that stays unreachable
        // as long as a run takes to count as dead fails the wait.
        failingSince ??= Date.now();
        if (Date.now() - failingSince >= this.staleMs) throw error;
      }
      await this.wait(`run:${runId}`, this.pollMs);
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
    this.wakeKey(WATCHED);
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
            for (const run of await this.runningOn(threads.slice(i, i + 500))) {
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
        await this.wait(WATCHED, this.pollMs);
      }
    } finally {
      this.watchLoop = null;
      if (this.watched.size > 0) this.watchLoop = this.followWatched();
    }
  }

  private async runningOn(threads: string[]): Promise<RelayedRun[]> {
    const q = this.sql;
    const rows: Row[] = await q`
      SELECT ${this.columns(q)} FROM ${this.name(q, this.table)}
      WHERE thread_id IN ${q(threads)} AND ended_at IS NULL
        AND heartbeat_at > ${this.now(q)} - ${this.int(q, this.staleMs)}
      ORDER BY started_at, run_id
    `;
    return rows.map(runOf);
  }

  /**
   * Deletes runs that ended more than `retainMs` ago, runs whose instance has
   * been gone as long, and their frames, and the thread locks no one has held
   * for as long. Answers how many runs went.
   */
  async sweep(): Promise<{ deleted: number }> {
    const q = this.sql;
    const before = q`${this.now(q)} - ${this.int(q, this.retainMs)}`;
    const rows: Row[] = await q`
      SELECT run_id FROM ${this.name(q, this.table)}
      WHERE (ended_at IS NOT NULL AND ended_at < ${before})
         OR (ended_at IS NULL AND heartbeat_at < ${before})
    `;
    const ids = rows.map((row) => String(row.run_id));
    for (let i = 0; i < ids.length; i += 500) {
      const some = ids.slice(i, i + 500);
      await q`DELETE FROM ${this.name(q, this.framesTable)} WHERE run_id IN ${q(some)}`;
      await q`DELETE FROM ${this.name(q, this.table)} WHERE run_id IN ${q(some)}`;
    }
    // One lock row per thread that ever had a turn otherwise. Only free ones
    // go; the lock's token is not used for fencing, so a new row is fine.
    const locks = this.locks as LockStore & { pruneWindows?(prefix: string): Promise<number> };
    if (typeof locks.pruneWindows === "function") await locks.pruneWindows(LOCK_PREFIX);
    return { deleted: ids.length };
  }

  /** Stops listening. The relay still works afterwards, by polling. */
  async close(): Promise<void> {
    const close = this.listenClose;
    this.listenClose = null;
    this.listens = false;
    await close?.();
  }

  private async sweepNow(): Promise<void> {
    if (this.sweepEveryMs === 0) return;
    const now = Date.now();
    if (now - this.lastSweep < this.sweepEveryMs) return;
    this.lastSweep = now;
    await this.sweep().catch(() => undefined);
  }

  // --- wake-ups ------------------------------------------------------------

  /**
   * Resolves after `timeout`, or sooner when news about `key` arrives (a
   * write here or, on Postgres, anywhere), or `signal` aborts.
   */
  private wait(key: string, timeout: number, signal?: AbortSignal): Promise<void> {
    void this.listen();
    return new Promise<void>((resolve) => {
      let waiters = this.wakers.get(key);
      if (!waiters) {
        waiters = new Set();
        this.wakers.set(key, waiters);
      }
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        const current = this.wakers.get(key);
        current?.delete(done);
        if (current?.size === 0) this.wakers.delete(key);
        resolve();
      };
      const timer = setTimeout(done, timeout);
      // A reader is never the reason a process stays up.
      (timer as { unref?: () => void }).unref?.();
      waiters.add(done);
      if (signal?.aborted) done();
      else signal?.addEventListener("abort", done, { once: true });
    });
  }

  private wakeKey(key: string): void {
    for (const done of Array.from(this.wakers.get(key) ?? [])) done();
  }

  /** News about `keys`, for this process's waiters and for the loops it concerns. */
  private heard(keys: readonly string[]): void {
    for (const key of keys) {
      this.wakeKey(key);
      const [kind, id] = splitKey(key);
      if (kind === "run" && this.own.has(id)) this.wakeKey(OWN);
      if (kind === "thread" && this.watched.has(id)) this.wakeKey(WATCHED);
    }
  }

  private wakeAll(): void {
    for (const key of Array.from(this.wakers.keys())) this.wakeKey(key);
  }

  private async notify(...keys: string[]): Promise<void> {
    // With a `LISTEN` in place the `NOTIFY` comes back here as well, so this
    // process is woken once, by it.
    if (!this.listens) this.heard(keys);
    if (this.dialect !== "postgres") return;
    const q = this.sql;
    // A payload of keys, far under Postgres's 8000 bytes for ids this size.
    await q`SELECT pg_notify(${this.notifyChannel}, ${keys.join(" ")})`.catch(() => {
      if (this.listens) this.heard(keys);
    });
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
          (payload) => this.heard(payload.split(" ").filter(Boolean)),
          // (Re)connected: whatever was sent meanwhile was not heard.
          () => this.wakeAll(),
        );
        this.listens = true;
        this.listenClose = () => client.close();
      } catch {
        // No `LISTEN` here (Bun 1.3 without the `postgres` package): readers
        // poll every `pollMs`, which is the same answer, later.
      }
    })();
    return this.listening;
  }

  // --- rows ----------------------------------------------------------------

  /** Every column, and the two answers that need the clock, read on the database's. */
  private columns(q: SQL) {
    const now = this.now(q);
    return q`*,
      CASE WHEN ended_at IS NOT NULL THEN 1
           WHEN heartbeat_at <= ${now} - ${this.int(q, this.staleMs)} THEN 2 ELSE 0 END AS gemi_ended,
      CASE WHEN ended_at IS NULL OR ended_at > ${now} - ${this.int(q, this.ttlMs)} THEN 1 ELSE 0 END AS gemi_attachable`;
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

  /** The database's clock in epoch milliseconds, as `DatabaseLockStore` reads it. */
  private now(q: SQL) {
    switch (this.dialect) {
      case "postgres":
        return q`floor(extract(epoch from statement_timestamp()) * 1000)::bigint`;
      case "mysql":
      case "mariadb":
        return q`(TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', UTC_TIMESTAMP(6)) DIV 1000)`;
      default:
        return q`CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`;
    }
  }
}

const LOCK_PREFIX = "gemi:agent-thread:";
/** The wake-up keys of this process's two shared loops. */
const OWN = "own";
const WATCHED = "watched";

function splitKey(key: string): [string, string] {
  const colon = key.indexOf(":");
  return colon < 0 ? [key, ""] : [key.slice(0, colon), key.slice(colon + 1)];
}

function runOf(row: Row): RelayedRun & { stale: boolean } {
  const ended = Number(row.gemi_ended);
  return {
    runId: String(row.run_id),
    threadId: String(row.thread_id),
    owner: row.owner == null ? null : String(row.owner),
    clientRunId: row.client_run_id == null ? null : String(row.client_run_id),
    startedAt: Number(row.started_at),
    ended: ended !== 0,
    // Counted as ended because its instance went quiet, not because it ended.
    stale: ended === 2,
  };
}

/** `fn`, tried three times, 50 then 200 ms apart. */
async function retried(fn: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 50 : 200));
    }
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
