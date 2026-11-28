// Kills a process that is writing to the store, three times, and checks the store each time.
// Pass: the record count is a whole number of groups, SQLite's integrity check passes, and
// every stored output has its content file.
//
//   node scripts/kill-test.mjs            run the check
//   node scripts/kill-test.mjs write DIR  the writer (started by the check)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hashText } from "../dist/records.js";
import { Store } from "../dist/store.js";

// Each group is 20 outputs with content files and 480 verdicts, stored as one unit.
const GROUP = 500;
const OUTPUTS = 20;
// Three different waits after the first group, so the kills land at different points.
const KILL_AFTER_MS = [40, 95, 170];

function writer(directory) {
  const store = new Store(directory);
  const tag = `${process.pid}-${Date.now()}`;
  for (let group = 0; ; group += 1) {
    const contents = [];
    const records = [];
    for (let index = 0; index < GROUP; index += 1) {
      const content = `${tag} group ${group} item ${index}`;
      if (index < OUTPUTS) {
        contents.push(content);
        records.push({
          v: 1,
          kind: "output",
          content: hashText(content),
          parent: null,
          locator: null,
        });
      } else {
        records.push({
          v: 1,
          kind: "verdict",
          check: "c".repeat(64),
          outputs: [hashText(content)],
          context: null,
          grader: "g".repeat(64),
          value: { type: "yes" },
          note: null,
        });
      }
    }
    store.commit({ contents, records });
    if (group === 0) {
      process.stdout.write("first group committed\n");
    }
  }
}

function killAfterFirstGroup(directory, waitMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "write", directory], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let ready = false;
    let killRequested = false;
    child.once("error", reject);
    child.stdout.once("data", () => {
      ready = true;
      setTimeout(() => {
        killRequested = child.kill("SIGKILL");
      }, waitMs);
    });
    child.once("exit", (code, signal) => {
      // The writer loops forever, so the only acceptable ending is our own kill.
      if (!ready) {
        reject(new Error(`the writer exited (code ${code}) before its first group`));
      } else if (!killRequested || signal !== "SIGKILL") {
        reject(new Error(`the writer ended by itself: code ${code}, signal ${signal}`));
      } else {
        resolve();
      }
    });
  });
}

if (process.argv[2] === "write") {
  writer(process.argv[3]);
} else {
  const directory = mkdtempSync(join(tmpdir(), "molabel-kill-"));
  let failed = false;
  let before = 0;
  try {
    for (const [index, waitMs] of KILL_AFTER_MS.entries()) {
      await killAfterFirstGroup(directory, waitMs);
      const store = new Store(directory);
      const outputs = store.count("output");
      const readable = store.list("output").length;
      const stored = outputs + store.count("verdict");
      const integrity = store.integrity();
      store.close();
      const ok =
        stored > before &&
        stored % GROUP === 0 &&
        outputs === (stored / GROUP) * OUTPUTS &&
        readable === outputs &&
        integrity === "ok";
      failed ||= !ok;
      console.log(
        `kill ${index + 1} after ${waitMs} ms: ${stored} records in ${stored / GROUP} groups, ${readable} of ${outputs} outputs have their file, integrity ${integrity} -> ${ok ? "pass" : "FAIL"}`,
      );
      before = stored;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}
