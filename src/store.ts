import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  type AnyRecord,
  type Hash,
  hashText,
  keyOf,
  type RecordKind,
  type RecordOf,
} from "./records.ts";

/**
 * Write-ahead logging keeps a killed writer from corrupting the file. The larger checkpoint
 * interval and page cache matter because keys are hashes, so inserts land all over the index.
 */
export const STORE_PRAGMAS = `
  pragma journal_mode = wal;
  pragma synchronous = normal;
  pragma wal_autocheckpoint = 10000;
  pragma cache_size = -65536;
`;

export const STORE_SCHEMA = `
  create table if not exists record (
    seq integer primary key autoincrement,
    kind text not null,
    key text not null,
    body text not null,
    unique (kind, key)
  );
`;

export interface Stored<K extends RecordKind = RecordKind> {
  readonly key: Hash;
  /** Position in the log. Later writes have larger numbers. */
  readonly seq: number;
  readonly record: RecordOf<K>;
}

export interface CommitResult {
  /** Records that were new. A record whose key was already stored is not counted. */
  readonly written: number;
  /** Content hashes of the files given, in order. */
  readonly contents: readonly Hash[];
}

/**
 * An append-only log of records in one SQLite file, with one file per stored content.
 * Nothing is updated or deleted. One process writes at a time.
 */
export class Store {
  readonly #db: DatabaseSync;
  readonly #objects: string;
  readonly #insert: StatementSync;
  readonly #select: StatementSync;
  readonly #selectKind: StatementSync;
  #pid = 0;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true });
    this.#objects = join(directory, "objects");
    mkdirSync(this.#objects, { recursive: true });
    this.#db = new DatabaseSync(join(directory, "store.db"));
    this.#db.exec(STORE_PRAGMAS + STORE_SCHEMA);
    this.#insert = this.#db.prepare(
      "insert or ignore into record (kind, key, body) values (?, ?, ?)",
    );
    this.#select = this.#db.prepare("select seq, body from record where kind = ? and key = ?");
    this.#selectKind = this.#db.prepare(
      "select seq, key, body from record where kind = ? order by seq",
    );
  }

  close(): void {
    this.#db.close();
  }

  #contentPath(hash: Hash): string {
    return join(this.#objects, hash.slice(0, 2), hash);
  }

  /** Writes one content file and flushes it before returning. Writing the same content twice is a no-op. */
  #writeContent(content: string | Uint8Array): Hash {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const hash = hashText(bytes);
    const path = this.#contentPath(hash);
    if (existsSync(path)) {
      return hash;
    }
    mkdirSync(join(this.#objects, hash.slice(0, 2)), { recursive: true });
    this.#pid += 1;
    const temporary = `${path}.${process.pid}.${this.#pid}.tmp`;
    const file = openSync(temporary, "w");
    try {
      writeSync(file, bytes);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
    return hash;
  }

  /**
   * Stores a group of records as one unit: after a crash either all of them are there or
   * none. Content files are written and flushed first, so a stored row never names a
   * missing file.
   */
  commit(group: {
    readonly contents?: readonly (string | Uint8Array)[];
    readonly records: readonly AnyRecord[];
  }): CommitResult {
    const contents = (group.contents ?? []).map((content) => this.#writeContent(content));
    let written = 0;
    this.#db.exec("begin immediate");
    try {
      for (const record of group.records) {
        const result = this.#insert.run(record.kind, keyOf(record), JSON.stringify(record));
        written += Number(result.changes);
      }
      this.#db.exec("commit");
    } catch (error) {
      this.#db.exec("rollback");
      throw error;
    }
    return { written, contents };
  }

  /** An output whose content file is missing is treated as not stored. */
  #visible(record: AnyRecord): boolean {
    return record.kind !== "output" || existsSync(this.#contentPath(record.content));
  }

  get<K extends RecordKind>(kind: K, key: Hash): Stored<K> | undefined {
    const row = this.#select.get(kind, key);
    if (row === undefined) {
      return undefined;
    }
    const record = JSON.parse(String(row.body)) as RecordOf<K>;
    return this.#visible(record) ? { key, seq: Number(row.seq), record } : undefined;
  }

  has(kind: RecordKind, key: Hash): boolean {
    return this.get(kind, key) !== undefined;
  }

  list<K extends RecordKind>(kind: K): Stored<K>[] {
    const found: Stored<K>[] = [];
    for (const row of this.#selectKind.all(kind)) {
      const record = JSON.parse(String(row.body)) as RecordOf<K>;
      if (this.#visible(record)) {
        found.push({ key: String(row.key), seq: Number(row.seq), record });
      }
    }
    return found;
  }

  count(kind: RecordKind): number {
    const row = this.#db.prepare("select count(*) as n from record where kind = ?").get(kind);
    return Number(row?.n ?? 0);
  }

  readContent(hash: Hash): Buffer | undefined {
    const path = this.#contentPath(hash);
    return existsSync(path) ? readFileSync(path) : undefined;
  }

  /** SQLite's own consistency check. Returns "ok" when the file is sound. */
  integrity(): string {
    const row = this.#db.prepare("pragma integrity_check").get();
    return String(row?.integrity_check ?? "");
  }
}
