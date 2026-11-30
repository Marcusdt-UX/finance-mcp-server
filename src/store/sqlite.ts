// ============================================
// SQLite via Node's built-in node:sqlite
// ============================================
// Claude Desktop runs extensions on its own bundled runtime (Electron), and
// that runtime moves with every app update. A native module such as
// better-sqlite3 is compiled for one runtime ABI and stops loading when the
// app updates (that's what broke 0.2.0/0.2.1). node:sqlite ships inside the
// runtime itself, so there is nothing to compile.
//
// This wrapper keeps the small slice of the better-sqlite3 API that db.ts
// uses (prepare/get/all/run, pragma, transaction, exec), so the queries did
// not have to change.

import { DatabaseSync, type StatementSync } from "node:sqlite";

type Params = unknown[];

/** node:sqlite rejects undefined and booleans; better-sqlite3 code passed both. */
function clean(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}
function bind(args: Params): unknown[] {
  if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
    const named: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args[0] as Record<string, unknown>)) named[k] = clean(v);
    return [named];
  }
  return args.map(clean);
}

export class Statement {
  constructor(private readonly stmt: StatementSync, private readonly names: Set<string>) {}
  /** better-sqlite3 ignores extra keys in a named-params object; node:sqlite throws. Drop them. */
  private args(args: Params): unknown[] {
    const b = bind(args);
    if (b.length === 1 && b[0] && typeof b[0] === "object") {
      const obj = b[0] as Record<string, unknown>;
      const kept: Record<string, unknown> = {};
      for (const k of Object.keys(obj)) if (this.names.has(k)) kept[k] = obj[k];
      return [kept];
    }
    return b;
  }
  get(...args: Params): unknown {
    return (this.stmt.get as (...a: unknown[]) => unknown)(...this.args(args));
  }
  all(...args: Params): unknown[] {
    return (this.stmt.all as (...a: unknown[]) => unknown[])(...this.args(args));
  }
  run(...args: Params): { changes: number; lastInsertRowid: number | bigint } {
    const r = (this.stmt.run as (...a: unknown[]) => { changes: number | bigint; lastInsertRowid: number | bigint })(...this.args(args));
    return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
  }
}

export class Database {
  private readonly db: DatabaseSync;
  private depth = 0;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
  }
  prepare(sql: string): Statement {
    const names = new Set([...sql.matchAll(/[@:$]([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
    return new Statement(this.db.prepare(sql), names);
  }
  exec(sql: string): void {
    this.db.exec(sql);
  }
  pragma(s: string): void {
    this.db.exec(`PRAGMA ${s}`);
  }
  /** better-sqlite3-style: returns a function that runs `fn` inside one transaction. */
  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return (...args: A) => {
      const outer = this.depth === 0;
      const sp = `sp${this.depth}`;
      this.db.exec(outer ? "BEGIN" : `SAVEPOINT ${sp}`);
      this.depth++;
      try {
        const out = fn(...args);
        this.depth--;
        this.db.exec(outer ? "COMMIT" : `RELEASE ${sp}`);
        return out;
      } catch (e) {
        this.depth--;
        this.db.exec(outer ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
        throw e;
      }
    };
  }
  close(): void {
    this.db.close();
  }
}
