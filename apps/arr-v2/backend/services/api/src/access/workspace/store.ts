import type { Pool, PoolClient } from "pg";
import { consumeRateLimit } from "../store.js";
/** Additive namespace. No financial or legacy demo records are modified.
 * A short database row lock serializes workspace mutations across app instances.
 * HTTP email calls never occur inside this transaction. JSON documents are versioned
 * domain aggregates, not user-supplied SQL. This is a small-demo concurrency model.
 */
export class WorkspaceStore {
  private ready?: Promise<void>;
  constructor(public pool: Pool) {}
  async init() {
    if (!this.ready)
      this.ready = this.pool
        .query(
          `CREATE TABLE IF NOT EXISTS tschutes_v2_lock(id integer PRIMARY KEY); INSERT INTO tschutes_v2_lock VALUES(1) ON CONFLICT DO NOTHING;
 CREATE TABLE IF NOT EXISTS tschutes_v2_documents(kind text NOT NULL,id text NOT NULL,data jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(kind,id));
 CREATE INDEX IF NOT EXISTS tschutes_v2_created ON tschutes_v2_documents(kind,created_at);
 CREATE INDEX IF NOT EXISTS tschutes_v2_production_shift_window ON tschutes_v2_documents ((data->>'workDate'),(data->>'team'),(data->>'status')) WHERE kind='production-shift';`,
        )
        .then(() => {})
        .catch((e) => {
          this.ready = undefined;
          throw e;
        });
    await this.ready;
  }
  async transaction<T>(fn: (tx: WorkspaceTx) => Promise<T>) {
    await this.init();
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT id FROM tschutes_v2_lock WHERE id=1 FOR UPDATE");
      const result = await fn(new WorkspaceTx(c));
      await c.query("COMMIT");
      return result;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }
}
export class WorkspaceTx {
  constructor(private db: PoolClient) {}
  async limit(key: string, maximum: number, seconds: number) {
    await consumeRateLimit(this.db, key, maximum, seconds);
  }
  async get<T = any>(kind: string, id: string): Promise<T | undefined> {
    const r = await this.db.query(
      "SELECT data FROM tschutes_v2_documents WHERE kind=$1 AND id=$2",
      [kind, id],
    );
    return r.rows[0]?.data;
  }
  async list<T = any>(kind: string): Promise<T[]> {
    const r = await this.db.query(
      "SELECT data FROM tschutes_v2_documents WHERE kind=$1 ORDER BY created_at DESC",
      [kind],
    );
    return r.rows.map((r) => r.data);
  }
  async productionShiftPresence(from: string, to: string, teams: string[], hideClosed: boolean) {
    const r = await this.db.query(
      `SELECT jsonb_build_object(
        'id',id,'revision',data->'revision','operator',data->'operator','username',data->'username',
        'workDate',data->'workDate','shift',data->'shift','team',data->'team','status',data->'status',
        'queueStart',data->'segments'->0->'start','queueInitialOrderKey',data->'queueInitialOrderKey'
      ) AS data
      FROM tschutes_v2_documents
      WHERE kind='production-shift'
        AND data->>'workDate' BETWEEN $1 AND $2
        AND (cardinality($3::text[])=0 OR data->>'team'=ANY($3::text[]))
        AND ($4::boolean=false OR data->>'status'<>'closed')
      ORDER BY created_at DESC`,
      [from, to, teams, hideClosed],
    );
    return r.rows.map((row) => row.data);
  }
  async entries(kind: string): Promise<{ key: string; data: any }[]> {
    const result = await this.db.query(
      "SELECT id AS key,data FROM tschutes_v2_documents WHERE kind=$1",
      [kind],
    );
    return result.rows;
  }
  async put(kind: string, id: string, data: unknown) {
    await this.db.query(
      "INSERT INTO tschutes_v2_documents(kind,id,data) VALUES($1,$2,$3) ON CONFLICT(kind,id) DO UPDATE SET data=EXCLUDED.data",
      [kind, id, JSON.stringify(data)],
    );
  }
  async removeForUser(kind: string, user: string) {
    await this.db.query(
      "DELETE FROM tschutes_v2_documents WHERE kind=$1 AND data->>'user'=$2",
      [kind, user],
    );
  }
  async remove(kind: string, id: string) {
    await this.db.query(
      "DELETE FROM tschutes_v2_documents WHERE kind=$1 AND id=$2",
      [kind, id],
    );
  }
  async cleanup() {
    // Business records are retained until explicit Owner purge. Only capabilities expire here.
    await this.db.query(
      "DELETE FROM tschutes_v2_documents WHERE kind IN ('session','activation','production-login-failure','models-sso-code') AND (data->>'expires')::timestamptz < now()",
    );
  }
}
