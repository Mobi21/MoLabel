// Perf probe for the store: time to write 100,000 verdicts in groups of 1,000.
// Prints the median of 10 runs, and the same rows written with bare node:sqlite as a
// like-for-like reference: the same keys, bodies, table and settings, without the store.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { keyOf } from "../dist/records.js";
import { STORE_PRAGMAS, STORE_SCHEMA, Store } from "../dist/store.js";

const COUNT = 100_000;
const RUNS = 10;
const GROUP = 1_000;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[RUNS / 2 - 1] + sorted[RUNS / 2]) / 2;
}

function timed(run) {
  const started = process.hrtime.bigint();
  run();
  return Number(process.hrtime.bigint() - started) / 1e6;
}

function verdict(index) {
  return {
    v: 1,
    kind: "verdict",
    check: "c".repeat(64),
    outputs: [String(index).padStart(64, "0")],
    context: null,
    grader: "g".repeat(64),
    value: { type: "yes" },
    note: null,
  };
}

const records = Array.from({ length: COUNT }, (_, index) => verdict(index));
const rows = records.map((record) => [record.kind, keyOf(record), JSON.stringify(record)]);

const storeTimes = [];
const bareTimes = [];
for (let run = 0; run < RUNS; run += 1) {
  const directory = mkdtempSync(join(tmpdir(), "molabel-perf-"));
  try {
    const store = new Store(directory);
    storeTimes.push(
      timed(() => {
        for (let start = 0; start < COUNT; start += GROUP) {
          store.commit({ records: records.slice(start, start + GROUP) });
        }
      }),
    );
    store.close();

    const bare = new DatabaseSync(join(directory, "bare.db"));
    bare.exec(STORE_PRAGMAS + STORE_SCHEMA);
    const insert = bare.prepare("insert or ignore into record (kind, key, body) values (?, ?, ?)");
    bareTimes.push(
      timed(() => {
        for (let start = 0; start < COUNT; start += GROUP) {
          bare.exec("begin immediate");
          for (const row of rows.slice(start, start + GROUP)) insert.run(...row);
          bare.exec("commit");
        }
      }),
    );
    bare.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
console.log(
  `store: ${COUNT} verdict writes, median of ${RUNS}: ${median(storeTimes).toFixed(0)} ms`,
);
console.log(`bare node:sqlite, same rows: median of ${RUNS}: ${median(bareTimes).toFixed(0)} ms`);
