import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { takeRunLock } from "./lock.ts";

test("the lock writes the store's .gitignore once, and keeps one the user wrote", () => {
  const folder = mkdtempSync(join(tmpdir(), "molabel-lock-"));
  try {
    const fresh = join(folder, "fresh", ".molabel");
    takeRunLock(fresh).release();
    assert.equal(readFileSync(join(fresh, ".gitignore"), "utf8"), "*\n");

    const theirs = join(folder, "theirs", ".molabel");
    mkdirSync(theirs, { recursive: true });
    writeFileSync(join(theirs, ".gitignore"), "store.db\n# mine\n");
    takeRunLock(theirs).release();
    assert.equal(readFileSync(join(theirs, ".gitignore"), "utf8"), "store.db\n# mine\n");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
