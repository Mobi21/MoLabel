// Every repository, worktrees home, link target and sentinel these tests make is inside one
// sandbox folder per test, so a wrong delete can reach nothing outside it.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { test } from "node:test";
import { takeRunLock } from "./lock.ts";
import { findRepo, type Repo, resolveRef } from "./variants.ts";
import {
  lockState,
  prepareWorktree,
  projectWorktrees,
  RECORD_FILE,
  removeLink,
  removeWorktrees,
  WorktreeError,
  worktreeName,
  worktreesHome,
} from "./worktrees.ts";

const LINK = process.platform === "win32" ? "junction" : "dir";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

interface Box {
  /** The sandbox folder; everything below is inside it. */
  readonly box: string;
  readonly root: string;
  readonly repo: Repo;
  readonly home: string;
  readonly store: string;
  prepare(options?: {
    ref?: string;
    commit?: string;
    setup?: readonly string[] | null;
    link?: readonly string[];
    home?: string;
  }): ReturnType<typeof prepareWorktree>;
  clean(): ReturnType<typeof removeWorktrees>;
}

/**
 * Runs `use` with a fresh repository of one commit in `<box>/repo`, whose path has a space, and
 * a worktrees home in `<box>/home`. CI's git has no user, so the repository sets its own.
 */
async function sandbox<T>(use: (box: Box) => T | Promise<T>): Promise<T> {
  const box = mkdtempSync(join(tmpdir(), "molabel sandbox "));
  try {
    const root = join(box, "repo");
    mkdirSync(root);
    git(root, "init", "-q");
    git(root, "config", "user.name", "molabel test");
    git(root, "config", "user.email", "test@molabel.invalid");
    git(root, "config", "commit.gpgsign", "false");
    git(root, "config", "core.autocrlf", "false");
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    writeFileSync(join(root, "agent.mjs"), 'import "only-main";\n');
    writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "one");
    const repo = findRepo(root);
    assert.ok(repo);
    const home = join(box, "home");
    const store = join(root, ".molabel");
    // As compare does: the lock makes the store folder, with the .gitignore that hides it.
    takeRunLock(store).release();
    return await use({
      box,
      root,
      repo,
      home,
      store,
      prepare: (options = {}) =>
        prepareWorktree({
          repo,
          project: root,
          store,
          home: options.home ?? home,
          ref: options.ref ?? "HEAD",
          commit: options.commit ?? resolveRef(repo, "HEAD").commit,
          setup: options.setup ?? null,
          link: options.link ?? [],
        }),
      clean: () => removeWorktrees({ repo, project: root, store, home }),
    });
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

/** A folder holding a file `sentinel`, which every test that deletes checks survives. */
function sentinelFolder(path: string): string {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "sentinel"), "keep me");
  return join(path, "sentinel");
}

function isInside(child: string, parent: string): boolean {
  const path = relative(parent, child);
  return !isAbsolute(path) && path.split(sep)[0] !== "..";
}

test("the worktrees home is the per-user cache folder, or the override", () => {
  const home = process.platform === "win32" ? "C:\\cache" : "/cache";
  assert.equal(worktreesHome({ MOLABEL_WORKTREES: home, XDG_CACHE_HOME: "/xdg" }, "linux"), home);
  assert.throws(() => worktreesHome({ MOLABEL_WORKTREES: "relative" }, "linux"), WorktreeError);
  if (process.platform === "win32") {
    assert.equal(
      worktreesHome({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32"),
      "C:\\Users\\u\\AppData\\Local\\molabel\\worktrees",
    );
  } else {
    assert.equal(worktreesHome({ XDG_CACHE_HOME: "/xdg" }, "linux"), "/xdg/molabel/worktrees");
    assert.match(worktreesHome({ XDG_CACHE_HOME: "relative" }, "linux"), /\/\.cache\/molabel\//);
    assert.match(worktreesHome({}, "darwin"), /\/Library\/Caches\/molabel\/worktrees$/);
  }
});

test("a ref with slashes, dots, spaces or shell characters names one folder in the home", () => {
  const base = join(tmpdir(), "home", "project");
  for (const ref of ["../../x", "a/b", "..", ". .", "a\\..\\b", "$(rm -rf ~)", "x;y|z", ""]) {
    const name = worktreeName(ref);
    assert.match(name, /^[A-Za-z0-9._-]*-[0-9a-f]{8}$/, ref);
    assert.equal(dirname(join(base, name)), base, ref);
  }
  assert.notEqual(worktreeName("a/b"), worktreeName("a_b"), "two refs never share a folder");
});

test("a link is removed without touching its target", () => {
  const folder = mkdtempSync(join(tmpdir(), "molabel link "));
  try {
    const sentinel = sentinelFolder(join(folder, "target"));
    const link = join(folder, "link");
    symlinkSync(join(folder, "target"), link, LINK);
    assert.equal(removeLink(link), true);
    assert.equal(existsSync(link), false);
    assert.equal(readFileSync(sentinel, "utf8"), "keep me");
    assert.equal(removeLink(link), false, "nothing is left to remove");
    mkdirSync(link);
    assert.equal(removeLink(link), false, "a real folder is not a link and is left alone");
    assert.ok(existsSync(link));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("lockfiles that differ only in line endings are the same", () => {
  const folder = mkdtempSync(join(tmpdir(), "molabel lock "));
  try {
    mkdirSync(join(folder, "a"));
    mkdirSync(join(folder, "b"));
    writeFileSync(join(folder, "a", "package-lock.json"), '{\n  "v": 3\n}\n');
    writeFileSync(join(folder, "b", "package-lock.json"), '{\r\n  "v": 3\r\n}\r\n');
    assert.equal(lockState(join(folder, "a")), lockState(join(folder, "b")));
    writeFileSync(join(folder, "b", "package-lock.json"), '{\r\n  "v": 4\r\n}\r\n');
    assert.notEqual(lockState(join(folder, "a")), lockState(join(folder, "b")));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a worktree is made outside the repository, recorded, reused, and made again", async () => {
  await sandbox(async ({ root, home, store, prepare, clean }) => {
    const first = await prepare();
    assert.equal(first.made, true);
    assert.ok(isInside(first.folder, home), "the worktree is in the home");
    assert.ok(!isInside(first.folder, root), "and not in the repository");
    assert.equal(first.folder, join(projectWorktrees(home, root), worktreeName("HEAD")));
    assert.equal(readFileSync(join(first.project, "agent.mjs"), "utf8"), 'import "only-main";\n');
    const record = JSON.parse(readFileSync(join(store, RECORD_FILE), "utf8"));
    assert.equal(record.worktrees[worktreeName("HEAD")].path, first.folder);
    assert.equal(git(root, "status", "--porcelain=v1", "--untracked-files=all"), "");

    writeFileSync(join(first.project, "agent.mjs"), "edited in the worktree\n");
    const second = await prepare();
    assert.equal(second.made, false);
    assert.equal(
      readFileSync(join(second.project, "agent.mjs"), "utf8"),
      'import "only-main";\n',
      "a reused worktree is reset to the ref",
    );

    rmSync(first.folder, { recursive: true, force: true });
    const third = await prepare();
    assert.equal(third.made, true, "a deleted worktree is made again");
    assert.ok(existsSync(join(third.project, "agent.mjs")));

    assert.deepEqual(clean(), { removed: [third.folder], left: [] });
    assert.equal(existsSync(third.folder), false);
    assert.doesNotMatch(git(root, "worktree", "list"), /\/home\//);
  });
});

test("a worktree made under an earlier home is removed and made in the new one", async () => {
  await sandbox(async ({ box, prepare }) => {
    const old = await prepare();
    const moved = await prepare({ home: join(box, "new home") });
    assert.equal(moved.made, true);
    assert.ok(isInside(moved.folder, join(box, "new home")));
    assert.equal(existsSync(old.folder), false);
  });
});

// Finding 1. Before the fix, linkFolder deleted <worktree>/node_modules and the sentinel in it.
test("linking never deletes a folder molabel did not link, and falls back to setup", async () => {
  await sandbox(async ({ root, prepare }) => {
    mkdirSync(join(root, "node_modules"));
    const first = await prepare();
    const sentinel = sentinelFolder(join(first.project, "node_modules"));
    const linked = await prepare({ link: ["node_modules"] });
    assert.deepEqual(linked.dependencies, { how: "none" });
    assert.match(linked.linkProblem ?? "", /already has node_modules, which molabel did not link/);
    assert.equal(readFileSync(sentinel, "utf8"), "keep me");
    assert.ok(!lstatSync(join(first.project, "node_modules")).isSymbolicLink());
  });
});

// Finding 1. Before the fix, linking `sub/node_modules` through the junction `sub` deleted
// <box>/outside/node_modules, the sentinel in it included.
test("nothing is linked or deleted under a link inside the worktree", async () => {
  await sandbox(async ({ box, root, prepare }) => {
    mkdirSync(join(root, "sub", "node_modules"), { recursive: true });
    const first = await prepare();
    const sentinel = sentinelFolder(join(box, "outside", "node_modules"));
    symlinkSync(join(box, "outside"), join(first.project, "sub"), LINK);
    await assert.rejects(prepare({ link: ["sub/node_modules"] }), /sub in the worktree is a link/);
    assert.equal(readFileSync(sentinel, "utf8"), "keep me");
  });
});

// Finding 2. Before the fix, `git checkout --detach --force` ran in the main checkout through
// the junction, which threw away the user's uncommitted edit and detached their branch.
test("a worktree folder that links to the main checkout is refused and left untouched", async () => {
  await sandbox(async ({ root, prepare, clean }) => {
    const first = await prepare();
    rmSync(first.folder, { recursive: true, force: true });
    symlinkSync(root, first.folder, LINK);
    writeFileSync(join(root, "agent.mjs"), "the user's uncommitted edit\n");
    const branch = git(root, "symbolic-ref", "HEAD");
    await assert.rejects(prepare(), (error: Error) => {
      assert.ok(error instanceof WorktreeError);
      assert.match(error.message, /is a link\. It touched nothing there/);
      return true;
    });
    assert.equal(readFileSync(join(root, "agent.mjs"), "utf8"), "the user's uncommitted edit\n");
    assert.equal(git(root, "symbolic-ref", "HEAD"), branch);
    const cleaned = clean();
    assert.deepEqual(cleaned.removed, []);
    assert.match(cleaned.left.join("\n"), /is a link/);
    assert.ok(existsSync(join(root, "agent.mjs")), "clean deleted nothing through the link");
  });
});

test("a folder molabel did not make, or that fails a check, is never used or deleted", async () => {
  await sandbox(async ({ root, home, prepare }) => {
    // Where the worktree would go, before molabel made it.
    const folder = join(projectWorktrees(home, root), worktreeName("HEAD"));
    const sentinel = sentinelFolder(folder);
    await assert.rejects(prepare(), /molabel has no record of making it, so it is left alone/);
    assert.equal(readFileSync(sentinel, "utf8"), "keep me");
    rmSync(folder, { recursive: true });

    // A worktree whose .git file is gone is no longer known to be this repository's.
    const made = await prepare();
    rmSync(join(made.folder, ".git"));
    const kept = sentinelFolder(join(made.folder, "kept"));
    await assert.rejects(prepare(), /has no \.git file of a linked worktree/);
    assert.equal(readFileSync(kept, "utf8"), "keep me");
  });
});

// Finding 2. Before the fix, clean read the worktrees folder through the junction and deleted
// every folder in <box>/victim, the sentinel's included.
test("clean does not look through a linked worktrees folder", async () => {
  await sandbox(async ({ box, root, home, prepare, clean }) => {
    const made = await prepare();
    const base = projectWorktrees(home, root);
    rmSync(made.folder, { recursive: true });
    rmSync(base, { recursive: true });
    const sentinel = sentinelFolder(join(box, "victim", worktreeName("HEAD")));
    symlinkSync(join(box, "victim"), base, LINK);
    const cleaned = clean();
    assert.deepEqual(cleaned.removed, []);
    assert.match(cleaned.left.join("\n"), /is a link/);
    assert.equal(readFileSync(sentinel, "utf8"), "keep me");
  });
});

// Finding 2. Before the fix, clean deleted every folder in the worktrees folder.
test("clean removes only the worktrees it recorded, and names the folders it leaves", async () => {
  await sandbox(async ({ root, home, prepare, clean }) => {
    const made = await prepare();
    const sentinel = sentinelFolder(join(projectWorktrees(home, root), "mine"));
    const cleaned = clean();
    assert.deepEqual(cleaned.removed, [made.folder]);
    assert.equal(cleaned.left.length, 1);
    assert.match(cleaned.left[0] ?? "", /mine: molabel has no record of making it/);
    assert.equal(readFileSync(sentinel, "utf8"), "keep me");
  });
});

// Finding 2. Before the fix, `git worktree prune` dropped the user's own registration of a
// worktree whose folder was missing, such as one on a drive that is not mounted.
test("clean forgets only its own worktrees, never the user's", async () => {
  await sandbox(async ({ box, root, prepare, clean }) => {
    const theirs = join(box, "their worktree");
    git(root, "worktree", "add", "-q", "--detach", theirs, "HEAD");
    rmSync(theirs, { recursive: true, force: true });
    const made = await prepare();
    rmSync(made.folder, { recursive: true });
    clean();
    assert.match(git(root, "worktree", "list", "--porcelain"), /their worktree/);
    assert.doesNotMatch(git(root, "worktree", "list", "--porcelain"), /\/home\//);
  });
});

// Finding 2. A link inside a worktree that molabel did not make, such as one setup made, is
// removed with the worktree, and what it points to is not.
test("deleting a worktree never follows a link inside it", async () => {
  await sandbox(async ({ box, prepare, clean }) => {
    const made = await prepare();
    const sentinel = sentinelFolder(join(box, "elsewhere"));
    mkdirSync(join(made.project, "deep", "er"), { recursive: true });
    symlinkSync(join(box, "elsewhere"), join(made.project, "deep", "er", "link"), LINK);
    assert.deepEqual(clean().removed, [made.folder]);
    assert.equal(existsSync(made.folder), false);
    assert.equal(readFileSync(sentinel, "utf8"), "keep me");
  });
});

// Finding 3. Before the fix, the junction from the old config stayed, and setup wrote
// node_modules/installed into the main checkout's node_modules through it.
test("a link dropped from the config is removed before setup runs", async () => {
  await sandbox(async ({ root, prepare }) => {
    mkdirSync(join(root, "node_modules"));
    const linked = await prepare({ link: ["node_modules"] });
    assert.equal(linked.dependencies.how, "linked");
    const setup = [
      process.execPath,
      "-e",
      'const fs = require("fs"); fs.mkdirSync("node_modules", { recursive: true }); fs.writeFileSync("node_modules/installed", "1");',
    ];
    const set = await prepare({ setup, link: [] });
    assert.deepEqual(set.dependencies, { how: "setup ran" });
    assert.equal(existsSync(join(root, "node_modules", "installed")), false);
    assert.ok(existsSync(join(set.project, "node_modules", "installed")));
    assert.ok(!lstatSync(join(set.project, "node_modules")).isSymbolicLink());
  });
});

// Finding 4. Before the fix, the worktree was under <repo>/.molabel/worktrees, and Node found
// the main checkout's node_modules by walking up.
test("the ref cannot import a package only the main checkout has", async () => {
  await sandbox(async ({ root, prepare }) => {
    const pkg = join(root, "node_modules", "only-main");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), '{"name":"only-main","main":"index.js"}');
    writeFileSync(join(pkg, "index.js"), "");
    assert.equal(spawnSync(process.execPath, [join(root, "agent.mjs")]).status, 0);
    const made = await prepare();
    const ran = spawnSync(process.execPath, [join(made.project, "agent.mjs")], {
      encoding: "utf8",
    });
    assert.notEqual(ran.status, 0, "the ref imported the main checkout's package");
    assert.match(ran.stderr, /ERR_MODULE_NOT_FOUND/);
  });
});

test("a home inside the repository is refused", async () => {
  await sandbox(async ({ root, prepare }) => {
    await assert.rejects(
      prepare({ home: join(root, "cache") }),
      /worktrees must be kept outside the repository/,
    );
  });
});

test("an unreadable record makes molabel touch no worktree", async () => {
  await sandbox(async ({ store, prepare, clean }) => {
    const made = await prepare();
    writeFileSync(join(store, RECORD_FILE), "{not json");
    await assert.rejects(prepare(), /cannot be read/);
    assert.throws(() => clean(), /cannot be read/);
    assert.ok(existsSync(join(made.project, "agent.mjs")));
  });
});

test("setup runs when the lockfiles differ or linking fails, and again when they change", async () => {
  await sandbox(async ({ box, root, repo, prepare }) => {
    const runs = join(box, "setup-runs");
    const setup = [
      process.execPath,
      "-e",
      `const fs = require("fs"); fs.mkdirSync("node_modules", { recursive: true }); fs.writeFileSync("node_modules/installed", "1"); fs.appendFileSync(${JSON.stringify(runs)}, "x");`,
    ];
    writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3,"old":true}\n');
    git(root, "commit", "-q", "-am", "old lockfile");
    const old = resolveRef(repo, "HEAD");
    writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
    git(root, "commit", "-q", "-am", "new lockfile");
    const now = resolveRef(repo, "HEAD");
    mkdirSync(join(root, "node_modules"));
    const at = (commit: string) =>
      prepare({ ref: "HEAD~1", commit, setup, link: ["node_modules"] });

    const first = await at(old.commit);
    assert.deepEqual(first.dependencies, { how: "setup ran" });
    assert.match(first.linkProblem ?? "", /lockfiles differ/);
    assert.ok(!lstatSync(join(first.project, "node_modules")).isSymbolicLink());
    assert.equal(readFileSync(runs, "utf8"), "x");

    assert.deepEqual((await at(old.commit)).dependencies, { how: "set up already" });
    assert.equal(readFileSync(runs, "utf8"), "x", "setup runs once per lockfile");

    // The lockfiles match now, but setup's node_modules is in the way: it is not deleted,
    // and setup runs again for the new lockfile.
    const matching = await at(now.commit);
    assert.deepEqual(matching.dependencies, { how: "setup ran" });
    assert.match(matching.linkProblem ?? "", /already has node_modules/);
    assert.equal(readFileSync(runs, "utf8"), "xx");
    assert.equal(existsSync(join(root, "node_modules", "installed")), false);

    // In a fresh worktree with matching lockfiles, it is linked.
    rmSync(first.folder, { recursive: true, force: true });
    const linked = await at(now.commit);
    assert.equal(linked.dependencies.how, "linked");
    assert.ok(lstatSync(join(linked.project, "node_modules")).isSymbolicLink());

    // Back to the old lockfile: the link goes, setup runs again, and the main checkout's
    // folder is not what setup wrote into.
    assert.deepEqual((await at(old.commit)).dependencies, { how: "setup ran" });
    assert.equal(readFileSync(runs, "utf8"), "xxx");
    assert.equal(existsSync(join(root, "node_modules", "installed")), false);

    // With nothing to link from, linking fails and setup runs.
    rmSync(join(root, "node_modules"), { recursive: true });
    rmSync(linked.folder, { recursive: true, force: true });
    const unlinkable = await at(now.commit);
    assert.deepEqual(unlinkable.dependencies, { how: "setup ran" });
    assert.match(
      unlinkable.linkProblem ?? "",
      /linking failed: the main checkout has no node_modules/,
    );
  });
});

/** Rewrites the record by hand, as a stale or mistaken record would read. */
function editRecord(store: string, edit: (worktrees: Record<string, unknown>) => void): void {
  const file = join(store, RECORD_FILE);
  const record = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { v: 1, worktrees: {} as Record<string, unknown> };
  edit(record.worktrees);
  writeFileSync(file, JSON.stringify(record));
}

function entry(path: string, links: string[] = []) {
  return { ref: "HEAD", path, marker: "not molabel's", links, lock: null, setup: null };
}

/** The worktrees git lists, with "/" as the separator and a "\n" after each. */
function listed(root: string): string {
  return git(root, "worktree", "list", "--porcelain").replaceAll("\\", "/");
}

// Review 2, A. Before the fix, git took the relative path for the last names of the user's
// worktree and removed its registration, and removed the user's registration at the recorded
// path, which does not hold molabel's marker.
test("clean and remaking forget no registration that is not exactly molabel's", async () => {
  await sandbox(async ({ box, root, store, prepare, clean }) => {
    const name = worktreeName("HEAD");
    const theirs = join(box, "their worktree");
    const lookalike = join(box, "theirs", name);
    const prefix = join(box, name.slice(0, 6));
    for (const path of [theirs, lookalike, prefix]) {
      git(root, "worktree", "add", "-q", "--detach", path, "HEAD");
      rmSync(path, { recursive: true, force: true });
    }
    const all = ["/their worktree\n", `/theirs/${name}\n`, `/${name.slice(0, 6)}\n`];
    editRecord(store, (worktrees) => {
      worktrees.relative = entry("their worktree");
      worktrees.lookalike = entry(lookalike);
      worktrees.longer = entry(join(box, name));
    });
    const cleaned = clean();
    for (const path of all) {
      assert.ok(listed(root).includes(path), `${path} is still registered`);
    }
    assert.deepEqual(cleaned.removed, []);
    assert.equal(cleaned.left.length, 3);
    for (const left of cleaned.left) {
      assert.match(left, /molabel removed nothing from git/);
    }

    // Remaking a worktree whose record names the user's path.
    editRecord(store, (worktrees) => {
      worktrees[name] = entry(lookalike);
    });
    const made = await prepare();
    assert.equal(made.made, true);
    assert.match(made.notes.join("\n"), /does not hold molabel's marker/);
    for (const path of all) {
      assert.ok(listed(root).includes(path), `${path} is still registered`);
    }
  });
});

// Review 2, B. Before the fix, linking gave up on the link in the way, and setup wrote through
// it into <box>/outside.
test("setup does not run where a link path is a link molabel did not make", async () => {
  await sandbox(async ({ box, root, prepare }) => {
    mkdirSync(join(root, "node_modules"));
    const runs = join(box, "setup-runs");
    const setup = [
      process.execPath,
      "-e",
      `const fs = require("fs"); fs.mkdirSync("node_modules", { recursive: true }); fs.writeFileSync("node_modules/installed", "1"); fs.appendFileSync(${JSON.stringify(runs)}, "x");`,
    ];
    const first = await prepare();
    const sentinel = sentinelFolder(join(box, "outside"));
    symlinkSync(join(box, "outside"), join(first.project, "node_modules"), LINK);
    for (const link of [["node_modules"], []]) {
      await assert.rejects(
        prepare({ setup, link: link.length > 0 ? link : ["node_modules/sub"] }),
        /node_modules in the worktree is a link molabel did not make/,
      );
    }
    assert.equal(existsSync(runs), false, "setup did not run");
    assert.deepEqual(readdirSync(join(box, "outside")), ["sentinel"]);
    assert.equal(readFileSync(sentinel, "utf8"), "keep me");
  });
});

// Review 2, C. Before the fix, the recorded "../their link" was unlinked outside the worktree.
test("a recorded link is removed only inside the worktree, and only if it is a link", async () => {
  await sandbox(async ({ box, store, prepare }) => {
    const made = await prepare();
    const kept = sentinelFolder(join(made.project, "kept"));
    const target = sentinelFolder(join(box, "target"));
    const theirs = join(dirname(made.folder), "their link");
    symlinkSync(join(box, "target"), theirs, LINK);
    editRecord(store, (worktrees) => {
      const own = worktrees[worktreeName("HEAD")] as { links: string[] };
      own.links = ["kept", "../their link", ".git", "..cache"];
    });
    const again = await prepare();
    assert.ok(lstatSync(theirs).isSymbolicLink(), "the link outside the worktree is still there");
    assert.equal(readFileSync(kept, "utf8"), "keep me");
    assert.equal(readFileSync(target, "utf8"), "keep me");
    const notes = again.notes.join("\n");
    assert.match(notes, /kept as a link, but it is not one, so molabel left it alone/);
    assert.match(notes, /"\.\.\/their link" as a link, which molabel left alone/);
    assert.match(notes, /"\.git" as a link, which molabel left alone/);
    assert.doesNotMatch(notes, /\.\.cache/, "a name that begins with two dots is a name");
  });
});

// Review 2, D and E. Before the fix, <repo>/..cache was taken to be outside the repository,
// because its path from the repository begins with two dots, and the worktree was made there.
test("a worktrees home in the repository is refused, however it is spelled", async () => {
  await sandbox(async ({ box, root, prepare }) => {
    for (const home of [
      join(root, "..cache"),
      root,
      `${root}${sep}sub${sep}..${sep}cache`,
      `${root}${sep}..${sep}repo${sep}x`,
    ]) {
      await assert.rejects(
        prepare({ home }),
        /worktrees must be kept outside the repository/,
        home,
      );
    }
    for (const made of ["..cache", "cache", "x", "sub"]) {
      assert.equal(existsSync(join(root, made)), false, `nothing was made at ${made}`);
    }
    const beside = await prepare({ home: join(box, "..cache") });
    assert.ok(
      isInside(beside.folder, join(box, "..cache")),
      "a home named ..cache outside is fine",
    );
  });
});

// Review 2, F. Before the fix, worktrees.json was written into <box>/elsewhere.
test("a store folder that is a link is refused before anything is written through it", async () => {
  await sandbox(async ({ box, store, prepare, clean }) => {
    rmSync(store, { recursive: true });
    mkdirSync(join(box, "elsewhere"));
    symlinkSync(join(box, "elsewhere"), store, LINK);
    await assert.rejects(prepare(), /\.molabel is a link/);
    assert.throws(() => clean(), /\.molabel is a link/);
    assert.deepEqual(readdirSync(join(box, "elsewhere")), []);
  });
});

// Review 2, G. Before the fix, the record was written over the file in the way.
test("the record is never written over a file at its temporary name", async () => {
  await sandbox(async ({ store, prepare }) => {
    const temporary = join(store, `${RECORD_FILE}.${process.pid}.tmp`);
    writeFileSync(temporary, "mine");
    await assert.rejects(prepare(), /is there already, so molabel will not write it/);
    assert.equal(readFileSync(temporary, "utf8"), "mine");
  });
});

// Review 2, H. Before the fix, setup ran in <worktree>/app at a ref with no app folder, and at
// one where app is a link, through it.
test("at a ref without the project's folder, or where it is a link, nothing runs", async () => {
  await sandbox(async ({ box, root, home }) => {
    const one = resolveRef(findRepo(root) as Repo, "HEAD").commit;
    mkdirSync(join(root, "app"));
    writeFileSync(join(root, "app", "agent.mjs"), "");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "two");
    // Three has app as a link to ../outside, made in git alone, so no link is needed on disk.
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: "../outside",
      encoding: "utf8",
    }).trim();
    const entries = git(root, "ls-tree", "HEAD")
      .split("\n")
      .filter((line) => line !== "" && !line.endsWith("\tapp"));
    const tree = execFileSync("git", ["mktree"], {
      cwd: root,
      input: `${[...entries, `120000 blob ${blob}\tapp`].join("\n")}\n`,
      encoding: "utf8",
    }).trim();
    const three = git(root, "commit-tree", tree, "-p", "HEAD", "-m", "three").trim();

    const project = join(root, "app");
    const repo = findRepo(project) as Repo;
    assert.equal(repo.prefix, "app/");
    const store = join(project, ".molabel");
    takeRunLock(store).release();
    const sentinel = sentinelFolder(join(projectWorktrees(home, project), "outside"));
    const runs = join(box, "setup-runs");
    const setup = [
      process.execPath,
      "-e",
      `require("fs").writeFileSync("installed", "1"); require("fs").appendFileSync(${JSON.stringify(runs)}, "x");`,
    ];
    const at = (ref: string, commit: string) =>
      prepareWorktree({ repo, project, store, home, ref, commit, setup, link: [] });

    const missing = await at("one", one);
    assert.equal(missing.projectProblem, "one has no app/ folder, where the project is");
    const linked = await at("three", three);
    assert.match(linked.projectProblem ?? "", /app in the worktree of three is a (link|file), not/);
    assert.equal(existsSync(runs), false, "setup did not run");
    assert.deepEqual(readdirSync(dirname(sentinel)), ["sentinel"]);
  });
});
