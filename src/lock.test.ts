import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StoreFolderError, takeRunLock } from "./lock.ts";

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

// Review 2, F. Before the fix, the lock wrote .gitignore, run.lock and run.pid into <folder>/elsewhere.
test("a store folder that is a link is refused, and nothing is written through it", () => {
  const folder = mkdtempSync(join(tmpdir(), "molabel-lock-"));
  try {
    const elsewhere = join(folder, "elsewhere");
    mkdirSync(elsewhere);
    const store = join(folder, ".molabel");
    symlinkSync(elsewhere, store, process.platform === "win32" ? "junction" : "dir");
    // Released at once if taken, so a lock that wrongly succeeds still lets the folder go.
    const take = () => takeRunLock(store).release();
    assert.throws(take, StoreFolderError);
    assert.throws(take, /\.molabel is a link/);
    assert.deepEqual(readdirSync(elsewhere), []);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// Review 2, G. Before the fix, the lock wrote its process id over the file in the way.
test("the lock never writes over a file at its temporary name", () => {
  const folder = mkdtempSync(join(tmpdir(), "molabel-lock-"));
  try {
    const store = join(folder, ".molabel");
    mkdirSync(store);
    const temporary = join(store, `run.pid.${process.pid}.tmp`);
    writeFileSync(temporary, "mine");
    assert.throws(
      () => takeRunLock(store).release(),
      /is there already, so molabel will not write it/,
    );
    assert.equal(readFileSync(temporary, "utf8"), "mine");
    // The failed attempt let go of the lock.
    rmSync(temporary);
    takeRunLock(store).release();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
