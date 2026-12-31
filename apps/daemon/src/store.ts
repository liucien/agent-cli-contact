import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Blueprint, NodeInstance, Run, RunEvent } from "@acc/contracts";

/** SQLite 存储（Node 内置 node:sqlite，零原生依赖）：蓝图 / 运行 / 节点实例 / 事件（审计） */
export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS blueprints (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, blueprint_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS node_instances (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT NOT NULL, round INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
  }

  saveBlueprint(bp: Blueprint) {
    this.db
      .prepare("INSERT INTO blueprints (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
      .run(bp.id, JSON.stringify(bp));
  }

  listBlueprints(): Blueprint[] {
    return (this.db.prepare("SELECT data FROM blueprints").all() as { data: string }[]).map((r) =>
      JSON.parse(r.data),
    );
  }

  saveRun(run: Run) {
    this.db
      .prepare(
        "INSERT INTO runs (id, blueprint_id, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      )
      .run(run.id, run.blueprintId, JSON.stringify(run));
  }

  getRun(id: string): Run | undefined {
    const row = this.db.prepare("SELECT data FROM runs WHERE id = ?").get(id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }

  listRuns(): Run[] {
    return (this.db.prepare("SELECT data FROM runs ORDER BY rowid DESC LIMIT 50").all() as { data: string }[]).map(
      (r) => JSON.parse(r.data),
    );
  }

  saveInstance(inst: NodeInstance) {
    this.db
      .prepare(
        "INSERT INTO node_instances (id, run_id, node_id, round, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      )
      .run(inst.id, inst.runId, inst.nodeId, inst.round, JSON.stringify(inst));
  }

  listInstances(runId: string): NodeInstance[] {
    return (
      this.db
        .prepare("SELECT data FROM node_instances WHERE run_id = ? ORDER BY rowid")
        .all(runId) as { data: string }[]
    ).map((r) => JSON.parse(r.data));
  }

  saveEvent(event: RunEvent) {
    this.db
      .prepare("INSERT OR IGNORE INTO events (id, run_id, type, data, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(event.id, event.runId, event.type, JSON.stringify(event), event.createdAt);
  }

  listEvents(runId: string): RunEvent[] {
    return (
      this.db.prepare("SELECT data FROM events WHERE run_id = ? ORDER BY created_at, rowid").all(runId) as {
        data: string;
      }[]
    ).map((r) => JSON.parse(r.data));
  }
}
