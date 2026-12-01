import type { SQL, TransactionSQL } from "bun";

import type { DatabaseConnection } from "../../database/Connection";
import type { Dialect } from "../../database/dialect";
import { currentConnectionName, currentTransaction } from "../../orm/context";
import type { VoiceEndReason } from "../voice/wire";
import type { VoiceSessionRecord, VoiceSessionStore } from "../voiceStore";

export type DatabaseVoiceSessionStoreOptions = {
  /**
   * The table. Default `gemi_voice_sessions`. A plain identifier (letters,
   * digits and underscores), because it is spliced into every statement.
   */
  table?: string;
  /** Ended sessions are deleted by the sweep this long after they ended.
   *  Default 1 day. */
  retainEndedMs?: number;
  /**
   * Sessions never marked ended (their process died before it could write the
   * end) are deleted by the sweep this long after they started. Default 1 day,
   * far past any call's `maxDurationMs`.
   */
  retainUnendedMs?: number;
  /**
   * `create` sweeps at most this often per process, so the table stays bounded
   * without a cron. Default 10 minutes; `0` turns it off (call `sweepEnded()`
   * yourself).
   */
  sweepEveryMs?: number;
};

type Row = Record<string, unknown>;

type Connection = Pick<DatabaseConnection, "sql" | "dialect"> &
  Partial<Pick<DatabaseConnection, "name">>;

/**
 * Voice sessions (#1411) in a table of the app's own database, so a `PATCH`
 * or `DELETE` on the voice route that lands on another instance finds the
 * session. The shared `VoiceSessionStore`; `MemoryVoiceSessionStore` stays the
 * default.
 *
 *     export const voiceStore = new DatabaseVoiceSessionStore(app(DatabaseManager).connection());
 *
 *     class ChatController extends AgentController<typeof agent, Body> {
 *       voiceStore = voiceStore;
 *     }
 *
 * Written for SQLite, Postgres and MySQL 8 / MariaDB 10.6+ in raw SQL, like
 * the other database stores. The table is the app's to create: add the Prisma
 * model from the docs, or call `createTable()`.
 *
 * - **`update` writes only the columns it is given**, in one statement, so a
 *   `PATCH`'s `body` and the bridge's `endedAt` do not overwrite each other.
 * - **Times** are the record's own (epoch milliseconds from the app's clock),
 *   as the controller and the bridge write them.
 * - **Ended rows are swept** after `retainEndedMs`, by `sweepEnded()` and by
 *   `create` at most every `sweepEveryMs`.
 */
export class DatabaseVoiceSessionStore implements VoiceSessionStore {
  readonly table: string;
  private readonly sql: SQL;
  private readonly dialect: Dialect;
  private readonly connection: string | undefined;
  private readonly retainEndedMs: number;
  private readonly retainUnendedMs: number;
  private readonly sweepEveryMs: number;
  private lastSweep = 0;

  constructor(connection: Connection, options: DatabaseVoiceSessionStoreOptions = {}) {
    const table = options.table ?? "gemi_voice_sessions";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
      throw new Error(
        `The voice sessions table name "${table}" is not a plain identifier. Use letters, digits and underscores.`,
      );
    }
    this.table = table;
    this.sql = connection.sql;
    this.dialect = connection.dialect;
    this.connection = connection.name;
    this.retainEndedMs = nonNegativeMs(options.retainEndedMs ?? 24 * 60 * 60_000, "retainEndedMs");
    this.retainUnendedMs = nonNegativeMs(
      options.retainUnendedMs ?? 24 * 60 * 60_000,
      "retainUnendedMs",
    );
    this.sweepEveryMs = nonNegativeMs(options.sweepEveryMs ?? 10 * 60_000, "sweepEveryMs");
  }

  /**
   * Creates the table and its index if they do not exist: the DDL Prisma
   * generates for the model in the docs. For tests and for an app that does
   * not manage its schema with Prisma.
   */
  async createTable(): Promise<void> {
    for (const statement of createVoiceSessionTableStatements(this.dialect, this.table)) {
      await this.sql.unsafe(statement);
    }
  }

  async create(record: VoiceSessionRecord): Promise<void> {
    await this.sweepNow();
    const q = this.q();
    await q`
      INSERT INTO ${this.name(q)}
        (id, call_id, thread_id, owner, body, started_at, ended_at, end_reason)
      VALUES
        (${record.id}, ${record.callId}, ${record.threadId}, ${record.owner},
         ${JSON.stringify(record.body ?? {})}, ${this.ms(q, record.startedAt)},
         ${record.endedAt === undefined ? null : this.ms(q, record.endedAt)},
         ${record.endReason ?? null})
    `;
  }

  async get(id: string): Promise<VoiceSessionRecord | null> {
    const q = this.q();
    const rows: Row[] = await q`SELECT * FROM ${this.name(q)} WHERE id = ${id}`;
    return rows[0] ? recordOf(rows[0]) : null;
  }

  async update(id: string, patch: Partial<Omit<VoiceSessionRecord, "id">>): Promise<void> {
    const q = this.q();
    const sets: SQL.Query<unknown>[] = [];
    if (patch.callId !== undefined) sets.push(q`call_id = ${patch.callId}`);
    if (patch.threadId !== undefined) sets.push(q`thread_id = ${patch.threadId}`);
    if (patch.owner !== undefined) sets.push(q`owner = ${patch.owner}`);
    if (patch.body !== undefined) sets.push(q`body = ${JSON.stringify(patch.body)}`);
    if (patch.startedAt !== undefined) sets.push(q`started_at = ${this.ms(q, patch.startedAt)}`);
    if (patch.endedAt !== undefined) sets.push(q`ended_at = ${this.ms(q, patch.endedAt)}`);
    if (patch.endReason !== undefined) sets.push(q`end_reason = ${patch.endReason}`);
    if (sets.length === 0) return;
    const set = sets.reduce((all, one) => q`${all}, ${one}`);
    await q`UPDATE ${this.name(q)} SET ${set} WHERE id = ${id}`;
  }

  /**
   * Deletes sessions that ended more than `retainEndedMs` ago, and sessions
   * never marked ended that started more than `retainUnendedMs` ago. Answers
   * how many went. `now` (epoch milliseconds) stands in for `Date.now()`, for
   * tests. For a `CronJob`, or leave it to `create`.
   */
  async sweepEnded(options: { now?: number } = {}): Promise<{ deleted: number }> {
    const now = options.now ?? Date.now();
    const q = this.q();
    const result = await q`
      DELETE FROM ${this.name(q)}
      WHERE (ended_at IS NOT NULL AND ended_at < ${this.ms(q, now - this.retainEndedMs)})
        OR (ended_at IS NULL AND started_at < ${this.ms(q, now - this.retainUnendedMs)})
    `;
    return { deleted: affected(result) };
  }

  /**
   * `create`'s sweep: at most every `sweepEveryMs` per process, never fatal.
   * Not inside the app's transaction, where a failed statement would abort it.
   */
  private async sweepNow(): Promise<void> {
    if (this.sweepEveryMs === 0 || this.joinable()) return;
    const now = Date.now();
    if (now - this.lastSweep < this.sweepEveryMs) return;
    this.lastSweep = now;
    await this.sweepEnded({ now }).catch(() => undefined);
  }

  /** The open ORM transaction, when it is on this store's connection. */
  private joinable(): TransactionSQL | undefined {
    if (this.connection === undefined) return undefined;
    const tx = currentTransaction();
    if (tx === undefined || currentConnectionName() !== this.connection) return undefined;
    return tx;
  }

  /** Read at each call and never kept: a stored transaction handle outlives its transaction. */
  private q(): SQL {
    return (this.joinable() as SQL | undefined) ?? this.sql;
  }

  private name(q: SQL) {
    const mysql = this.dialect === "mysql" || this.dialect === "mariadb";
    return q.unsafe(mysql ? `\`${this.table}\`` : `"${this.table}"`);
  }

  private ms(q: SQL, value: number) {
    const ms = Math.max(0, Math.round(value));
    return this.dialect === "mysql" || this.dialect === "mariadb"
      ? q`CAST(${ms} AS SIGNED)`
      : q`CAST(${ms} AS BIGINT)`;
  }
}

function nonNegativeMs(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`DatabaseVoiceSessionStore: ${name} must be a number of milliseconds, 0 or more.`);
  }
  return value;
}

function recordOf(row: Row): VoiceSessionRecord {
  const parsed = row.body === null || row.body === undefined ? {} : JSON.parse(String(row.body));
  return {
    id: String(row.id),
    callId: String(row.call_id),
    threadId: String(row.thread_id),
    owner: row.owner === null || row.owner === undefined ? null : String(row.owner),
    body: parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {},
    startedAt: Number(row.started_at),
    ...(row.ended_at === null || row.ended_at === undefined
      ? {}
      : { endedAt: Number(row.ended_at) }),
    ...(row.end_reason === null || row.end_reason === undefined
      ? {}
      : { endReason: String(row.end_reason) as VoiceEndReason }),
  };
}

/** Rows a `DELETE` or `UPDATE` touched, across the three drivers. */
function affected(result: unknown): number {
  const counts = result as { count?: number | null; affectedRows?: number | null };
  return Math.max(Number(counts.count ?? 0), Number(counts.affectedRows ?? 0));
}

/**
 * The table as Prisma generates it for the model in the docs, with
 * `IF NOT EXISTS` added.
 */
export function createVoiceSessionTableStatements(dialect: Dialect, table: string): string[] {
  if (dialect === "mysql" || dialect === "mariadb") {
    return [
      `CREATE TABLE IF NOT EXISTS \`${table}\` (
    \`id\` VARCHAR(191) NOT NULL,
    \`call_id\` VARCHAR(191) NOT NULL,
    \`thread_id\` VARCHAR(191) NOT NULL,
    \`owner\` VARCHAR(191) NULL,
    \`body\` LONGTEXT NOT NULL,
    \`started_at\` BIGINT NOT NULL,
    \`ended_at\` BIGINT NULL,
    \`end_reason\` VARCHAR(191) NULL,

    INDEX \`${table}_ended_at_started_at_idx\`(\`ended_at\`, \`started_at\`),
    PRIMARY KEY (\`id\`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
    ];
  }

  const key = dialect === "sqlite" ? `"id" TEXT NOT NULL PRIMARY KEY,` : `"id" TEXT NOT NULL,`;
  const constraint =
    dialect === "sqlite" ? "" : `,\n\n    CONSTRAINT "${table}_pkey" PRIMARY KEY ("id")`;
  return [
    `CREATE TABLE IF NOT EXISTS "${table}" (
    ${key}
    "call_id" TEXT NOT NULL,
    "thread_id" TEXT NOT NULL,
    "owner" TEXT,
    "body" TEXT NOT NULL,
    "started_at" BIGINT NOT NULL,
    "ended_at" BIGINT,
    "end_reason" TEXT${constraint}
)`,
    `CREATE INDEX IF NOT EXISTS "${table}_ended_at_started_at_idx" ON "${table}"("ended_at", "started_at")`,
  ];
}
