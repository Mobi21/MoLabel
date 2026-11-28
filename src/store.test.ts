import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  hashText,
  keyOf,
  type OutputRecord,
  RECORD_VERSION,
  type VariantRecord,
} from "./records.ts";
import { SAMPLES } from "./samples.test-data.ts";
import { Store, writeAll } from "./store.ts";

function withStore(run: (store: Store, directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "molabel-store-"));
  const store = new Store(directory);
  try {
    run(store, directory);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function output(content: string): OutputRecord {
  return {
    v: RECORD_VERSION,
    kind: "output",
    content: hashText(content),
    parent: null,
    locator: null,
  };
}

test("a stored record is read back under its key", () => {
  withStore((store) => {
    const sample = SAMPLES.find((record) => record.kind === "case");
    assert.ok(sample?.kind === "case");
    assert.equal(store.commit({ records: [sample] }).written, 1);
    assert.deepEqual(store.get("case", keyOf(sample))?.record, sample);
    assert.equal(store.has("case", keyOf(sample)), true);
    assert.equal(store.has("trial", keyOf(sample)), false);
  });
});

test("a second write of the same key changes nothing", () => {
  withStore((store) => {
    const verdict = SAMPLES.find((record) => record.kind === "verdict");
    assert.ok(verdict?.kind === "verdict");
    assert.equal(store.commit({ records: [verdict] }).written, 1);
    const changed = { ...verdict, value: { type: "yes" } as const };
    assert.equal(store.commit({ records: [changed] }).written, 0);
    assert.equal(store.count("verdict"), 1);
    assert.deepEqual(store.get("verdict", keyOf(verdict))?.record.value, verdict.value);
  });
});

test("records come back in the order they were written", () => {
  withStore((store) => {
    const records = ["one", "two", "three"].map(output);
    store.commit({ contents: ["one", "two", "three"], records });
    const listed = store.list("output");
    assert.deepEqual(
      listed.map((stored) => stored.record.content),
      records.map((record) => record.content),
    );
    assert.ok(
      listed.every((stored, index) => index === 0 || stored.seq > (listed[index - 1]?.seq ?? 0)),
    );
  });
});

test("content is stored once and read back byte for byte", () => {
  withStore((store, directory) => {
    const first = store.commit({ contents: ["héllo\n"], records: [output("héllo\n")] });
    const second = store.commit({ contents: ["héllo\n"], records: [] });
    assert.deepEqual(first.contents, second.contents);
    const [hash] = first.contents;
    assert.ok(hash !== undefined);
    assert.equal(store.readContent(hash)?.toString("utf8"), "héllo\n");
    const files = readdirSync(join(directory, "objects"), { recursive: true }).filter((name) =>
      String(name).endsWith(hash),
    );
    assert.equal(files.length, 1);
  });
});

test("a group with an output whose content was never stored is refused whole", () => {
  withStore((store) => {
    const orphan = output("never written");
    const kept = output("written");
    assert.throws(
      () => store.commit({ contents: ["written"], records: [kept, orphan] }),
      /is not stored/,
    );
    assert.equal(store.count("output"), 0);
  });
});

test("a refused group leaves no rows and no new content files", () => {
  withStore((store, directory) => {
    const orphan = output("never written");
    assert.throws(() => store.commit({ contents: ["supplied"], records: [orphan] }));
    assert.equal(store.count("output"), 0);
    assert.equal(store.readContent(hashText("supplied")), undefined);
    assert.deepEqual(readdirSync(join(directory, "objects")), []);
  });
});

test("an output must name its content by a SHA-256 hash", () => {
  withStore((store) => {
    for (const content of ["", "abc", "../../store.db", "G".repeat(64)]) {
      const bad = { ...output("x"), content };
      assert.throws(() => store.commit({ records: [bad] }), /not a SHA-256 hash/, content);
    }
    assert.equal(store.count("output"), 0);
  });
});

test("an output may name content stored by an earlier group", () => {
  withStore((store) => {
    store.commit({ contents: ["shared"], records: [] });
    const part = { ...output("shared"), parent: "a".repeat(64), locator: "part/1" };
    assert.equal(store.commit({ records: [part] }).written, 1);
  });
});

test("a write waits a bounded time for another writer, then fails", () => {
  const directory = mkdtempSync(join(tmpdir(), "molabel-store-"));
  const store = new Store(directory, { busyTimeoutMs: 50 });
  const other = new DatabaseSync(join(directory, "store.db"));
  try {
    other.exec("begin immediate");
    const started = Date.now();
    assert.throws(() => store.commit({ records: [] }), /locked|busy/i);
    assert.ok(Date.now() - started >= 40, "it waited before failing");
    other.exec("rollback");
    assert.equal(store.commit({ contents: ["after"], records: [output("after")] }).written, 1);
  } finally {
    other.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an output whose content file has gone missing is not returned", () => {
  withStore((store, directory) => {
    const lost = output("lost later");
    const kept = output("kept");
    store.commit({ contents: ["lost later", "kept"], records: [lost, kept] });
    rmSync(join(directory, "objects", lost.content.slice(0, 2), lost.content));
    assert.equal(store.count("output"), 2);
    assert.equal(store.get("output", keyOf(lost)), undefined);
    assert.deepEqual(
      store.list("output").map((stored) => stored.key),
      [keyOf(kept)],
    );
  });
});

test("a retry is stored beside the failed attempt it replaces", () => {
  withStore((store) => {
    const trial = SAMPLES.find((record) => record.kind === "trial");
    assert.ok(trial?.kind === "trial");
    const failed = { ...trial, status: "failed", stages: [], reason: "timeout" } as const;
    const retry = { ...trial, attempt: 1 };
    assert.equal(store.commit({ records: [failed] }).written, 1);
    assert.equal(store.commit({ records: [retry] }).written, 1);
    assert.equal(store.get("trial", keyOf(failed))?.record.status, "failed");
    assert.equal(store.get("trial", keyOf(retry))?.record.status, "complete");
  });
});

test("every byte is written when a write call takes only part of what it is given", () => {
  const taken: number[] = [];
  const bytes = Buffer.from("0123456789");
  writeAll(7, bytes, (_file, _bytes, offset, length) => {
    taken.push(offset);
    return Math.min(3, length);
  });
  assert.deepEqual(taken, [0, 3, 6, 9]);
  assert.throws(() => writeAll(7, bytes, () => 0), /no progress/);
});

test("a failed group stores none of its records", () => {
  withStore((store) => {
    const good = output("good");
    // A value that cannot be turned into JSON makes the second record fail after the first was inserted.
    const bad = {
      v: RECORD_VERSION,
      kind: "variant",
      name: "bad",
      settings: { size: 1n },
      tree: null,
    } as unknown as VariantRecord;
    assert.throws(() => store.commit({ contents: ["good"], records: [good, bad] }));
    assert.equal(store.count("output"), 0);
    assert.equal(store.integrity(), "ok");
    assert.equal(store.commit({ records: [good] }).written, 1);
  });
});

test("a store reopened from disk holds what was written", () => {
  const directory = mkdtempSync(join(tmpdir(), "molabel-store-"));
  try {
    const first = new Store(directory);
    first.commit({ records: SAMPLES.filter((sample) => sample.kind !== "output") });
    first.close();
    const second = new Store(directory);
    assert.equal(
      SAMPLES.every((sample) => second.has(sample.kind, keyOf(sample)) || sample.kind === "output"),
      true,
    );
    assert.equal(second.count("verdict"), 1);
    second.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("records stored before the plan kind existed still load", () => {
  const directory = mkdtempSync(join(tmpdir(), "molabel-store-"));
  try {
    // Rows exactly as the first version of the store wrote them, before "plan" was added.
    const db = new DatabaseSync(join(directory, "store.db"));
    db.exec(
      "create table record (seq integer primary key autoincrement, kind text not null, key text not null, body text not null, unique (kind, key))",
    );
    const insert = db.prepare("insert into record (kind, key, body) values (?, ?, ?)");
    const old = SAMPLES.filter((sample) => sample.kind !== "plan" && sample.kind !== "output");
    for (const sample of old) {
      insert.run(sample.kind, keyOf(sample), JSON.stringify(sample));
    }
    db.close();
    const store = new Store(directory);
    for (const sample of old) {
      assert.deepEqual(store.get(sample.kind, keyOf(sample))?.record, sample);
    }
    assert.deepEqual(store.list("plan"), []);
    store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("records stored before the run kind existed still load", () => {
  const directory = mkdtempSync(join(tmpdir(), "molabel-store-"));
  try {
    // Rows as the store wrote them before "run" was added: every other kind, and a plan
    // whose slots have no check.
    const db = new DatabaseSync(join(directory, "store.db"));
    db.exec(
      "create table record (seq integer primary key autoincrement, kind text not null, key text not null, body text not null, unique (kind, key))",
    );
    const insert = db.prepare("insert into record (kind, key, body) values (?, ?, ?)");
    const old = SAMPLES.filter((sample) => sample.kind !== "run" && sample.kind !== "output");
    for (const sample of old) {
      insert.run(sample.kind, keyOf(sample), JSON.stringify(sample));
    }
    db.close();
    const store = new Store(directory);
    for (const sample of old) {
      assert.deepEqual(store.get(sample.kind, keyOf(sample))?.record, sample);
    }
    assert.deepEqual(store.list("run"), []);
    const run = SAMPLES.find((sample) => sample.kind === "run");
    assert.ok(run);
    assert.equal(store.commit({ records: [run] }).written, 1);
    store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("records stored before the decision kind existed still load", () => {
  const directory = mkdtempSync(join(tmpdir(), "molabel-store-"));
  try {
    // Rows as the store wrote them before "decision" was added: every other kind.
    const db = new DatabaseSync(join(directory, "store.db"));
    db.exec(
      "create table record (seq integer primary key autoincrement, kind text not null, key text not null, body text not null, unique (kind, key))",
    );
    const insert = db.prepare("insert into record (kind, key, body) values (?, ?, ?)");
    const old = SAMPLES.filter((sample) => sample.kind !== "decision" && sample.kind !== "output");
    for (const sample of old) {
      insert.run(sample.kind, keyOf(sample), JSON.stringify(sample));
    }
    db.close();
    const store = new Store(directory);
    for (const sample of old) {
      assert.deepEqual(store.get(sample.kind, keyOf(sample))?.record, sample);
    }
    assert.deepEqual(store.list("decision"), []);
    const decision = SAMPLES.find((sample) => sample.kind === "decision");
    assert.ok(decision);
    assert.equal(store.commit({ records: [decision] }).written, 1);
    store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("records stored before the discard kind existed still load", () => {
  const directory = mkdtempSync(join(tmpdir(), "molabel-store-"));
  try {
    // Rows as the store wrote them before "discard" was added, with a look that names no
    // evaluation, as looks were stored before PR5.
    const db = new DatabaseSync(join(directory, "store.db"));
    db.exec(
      "create table record (seq integer primary key autoincrement, kind text not null, key text not null, body text not null, unique (kind, key))",
    );
    const insert = db.prepare("insert into record (kind, key, body) values (?, ?, ?)");
    const old = SAMPLES.filter(
      (sample) => sample.kind !== "discard" && sample.kind !== "output",
    ).map((sample) => {
      if (sample.kind !== "decision") {
        return sample;
      }
      const { evaluation: _, ...before } = sample;
      return before;
    });
    for (const sample of old) {
      insert.run(sample.kind, keyOf(sample), JSON.stringify(sample));
    }
    db.close();
    const store = new Store(directory);
    for (const sample of old) {
      assert.deepEqual(store.get(sample.kind, keyOf(sample))?.record, sample);
    }
    assert.deepEqual(store.list("discard"), []);
    const discard = SAMPLES.find((sample) => sample.kind === "discard");
    assert.ok(discard);
    assert.equal(store.commit({ records: [discard] }).written, 1);
    store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("records stored before the calibration and usage kinds existed still load", () => {
  const directory = mkdtempSync(join(tmpdir(), "molabel-store-"));
  try {
    // Rows as the store wrote them before PR7: every kind but the two it added.
    const db = new DatabaseSync(join(directory, "store.db"));
    db.exec(
      "create table record (seq integer primary key autoincrement, kind text not null, key text not null, body text not null, unique (kind, key))",
    );
    const insert = db.prepare("insert into record (kind, key, body) values (?, ?, ?)");
    const added = new Set(["calibration", "usage", "output"]);
    const old = SAMPLES.filter((sample) => !added.has(sample.kind));
    for (const sample of old) {
      insert.run(sample.kind, keyOf(sample), JSON.stringify(sample));
    }
    db.close();
    const store = new Store(directory);
    for (const sample of old) {
      assert.deepEqual(store.get(sample.kind, keyOf(sample))?.record, sample);
    }
    assert.deepEqual(store.list("calibration"), []);
    assert.deepEqual(store.list("usage"), []);
    const fresh = SAMPLES.filter(
      (sample) => sample.kind === "calibration" || sample.kind === "usage",
    );
    assert.equal(store.commit({ records: fresh }).written, 2);
    store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("records stored before the review kind existed still load", () => {
  const directory = mkdtempSync(join(tmpdir(), "molabel-store-"));
  try {
    const db = new DatabaseSync(join(directory, "store.db"));
    db.exec(
      "create table record (seq integer primary key autoincrement, kind text not null, key text not null, body text not null, unique (kind, key))",
    );
    const insert = db.prepare("insert into record (kind, key, body) values (?, ?, ?)");
    const old = SAMPLES.filter((sample) => sample.kind !== "review" && sample.kind !== "output");
    for (const sample of old) {
      insert.run(sample.kind, keyOf(sample), JSON.stringify(sample));
    }
    db.close();
    const store = new Store(directory);
    for (const sample of old) {
      assert.deepEqual(store.get(sample.kind, keyOf(sample))?.record, sample);
    }
    assert.deepEqual(store.list("review"), []);
    const review = SAMPLES.filter((sample) => sample.kind === "review");
    assert.equal(store.commit({ records: review }).written, 1);
    store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
