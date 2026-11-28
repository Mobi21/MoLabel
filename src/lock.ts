import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY = 5;

/** Another process holds the run lock. `holder` is its process id, when it could be read. */
export class LockedError extends Error {
  readonly holder: number | null;

  constructor(holder: number | null) {
    super(
      `another molabel run --go (process ${holder ?? "unknown"}) is running in this project. Wait for it to end, or stop it, then run again.`,
    );
    this.holder = holder;
  }
}

/** The store folder is a link, or a file molabel writes is in the way. Nothing was written. */
export class StoreFolderError extends Error {}

/** Refuses a store folder that is a link, so nothing molabel writes lands somewhere else. */
export function requireRealStoreFolder(directory: string): void {
  if (lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    throw new StoreFolderError(
      `${directory} is a link, so molabel will not write through it. Make it a real folder, then run again.`,
    );
  }
}

/**
 * Writes `text` to a new file at `path` and renames it over `target`. "wx" makes the write
 * fail when anything, a link included, is already at `path`, so it never writes through one.
 */
export function replaceFile(path: string, text: string, target: string): void {
  try {
    writeFileSync(path, text, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new StoreFolderError(
        `${path} is there already, so molabel will not write it. If no molabel is running, delete it, then run again.`,
      );
    }
    throw error;
  }
  renameSync(path, target);
}

export interface RunLock {
  release(): void;
}

function readHolder(file: string): number | null {
  try {
    const pid = Number(readFileSync(file, "utf8"));
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Takes the run lock of a store folder, or throws `LockedError` at once. The lock is an
 * exclusive SQLite lock on `run.lock`, held by an open transaction. The operating system drops
 * it when the holder ends, killed or not, so a lock never outlives its process. `run.pid`
 * names the holder for the message a second run prints.
 *
 * Every command that writes to the store folder takes this lock first, so this is where the
 * folder is made, with a `.gitignore` of `*` that keeps the store and the worktrees `compare`
 * keeps in it out of the project's `git status`.
 */
export function takeRunLock(directory: string): RunLock {
  requireRealStoreFolder(directory);
  mkdirSync(directory, { recursive: true });
  const ignore = join(directory, ".gitignore");
  try {
    // "wx" never writes over a file the user put there, nor through a link.
    writeFileSync(ignore, "*\n", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  const pidFile = join(directory, "run.pid");
  const db = new DatabaseSync(join(directory, "run.lock"), { timeout: 0 });
  try {
    db.exec("begin exclusive");
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) {
      throw new LockedError(readHolder(pidFile));
    }
    throw error;
  }
  try {
    replaceFile(`${pidFile}.${process.pid}.tmp`, String(process.pid), pidFile);
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    release() {
      // Before the lock is dropped, so a run that takes it next keeps its own run.pid.
      rmSync(pidFile, { force: true });
      db.close();
    },
  };
}
