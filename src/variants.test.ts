import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { takeRunLock } from "./lock.ts";
import {
  findRepo,
  GitError,
  linkFolder,
  lockState,
  prepareWorktree,
  type Repo,
  removeLink,
  removeWorktrees,
  resolveRef,
  workingTreeHash,
} from "./variants.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Runs `use` in a fresh repository with one commit, in a folder whose path has a space. CI's
 * git has no user, so the repository sets its own.
 */
async function withRepo<T>(use: (root: string, repo: Repo) => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "molabel repo "));
  try {
    git(root, "init", "-q");
    git(root, "config", "user.name", "molabel test");
    git(root, "config", "user.email", "test@molabel.invalid");
    git(root, "config", "commit.gpgsign", "false");
    git(root, "config", "core.autocrlf", "false");
    writeFileSync(join(root, ".gitignore"), "ignored.txt\nsecret.env\nnode_modules/\n");
    writeFileSync(join(root, "agent.mjs"), "console.log(1);\n");
    writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "one");
    const repo = findRepo(root);
    assert.ok(repo);
    return await use(root, repo);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a clean working tree hashes to the tree of HEAD, the same every time", async () => {
  await withRepo((root, repo) => {
    const head = git(root, "rev-parse", "HEAD^{tree}").trim();
    assert.equal(workingTreeHash(root, repo, []), head);
    assert.equal(workingTreeHash(root, repo, []), head);
    assert.equal(resolveRef(repo, "HEAD").tree, head);
  });
});

test("the hash changes on a tracked edit, an untracked file and a listed input only", async () => {
  await withRepo((root, repo) => {
    const inputs = ["secret.env"];
    writeFileSync(join(root, "secret.env"), "A=1\n");
    const start = workingTreeHash(root, repo, inputs);
    const seen = new Set([start]);
    const changes = (what: string, edit: () => void): void => {
      edit();
      const hash = workingTreeHash(root, repo, inputs);
      assert.ok(!seen.has(hash), `${what} changes the hash`);
      seen.add(hash);
    };
    const keeps = (what: string, edit: () => void): void => {
      const before = workingTreeHash(root, repo, inputs);
      edit();
      assert.equal(workingTreeHash(root, repo, inputs), before, `${what} keeps the hash`);
    };
    changes("an edit to a tracked file", () => writeFileSync(join(root, "agent.mjs"), "2;\n"));
    changes("a new untracked file", () => writeFileSync(join(root, "notes.md"), "new\n"));
    changes("an edit to a listed input", () => writeFileSync(join(root, "secret.env"), "A=2\n"));
    changes("a deleted tracked file", () => rmSync(join(root, "package-lock.json")));
    keeps("an unlisted ignored file", () => writeFileSync(join(root, "ignored.txt"), "x\n"));
    keeps("an ignored folder", () => {
      mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
      writeFileSync(join(root, "node_modules", "dep", "index.js"), "1");
    });
    keeps("the store folder", () => {
      mkdirSync(join(root, ".molabel", "objects"), { recursive: true });
      writeFileSync(join(root, ".molabel", "store.db"), "rows");
    });
    keeps("a further edit to the store folder", () =>
      writeFileSync(join(root, ".molabel", "store.db"), "more rows"),
    );
    // A listed input that is missing is simply not part of the tree.
    keeps("a missing input", () => undefined);
    assert.equal(
      workingTreeHash(root, repo, ["missing.env"]),
      workingTreeHash(root, repo, []),
      "a listed input that does not exist adds nothing",
    );
  });
});

test("a project in a subfolder leaves out its own store folder, and the tracked one too", async () => {
  await withRepo((root) => {
    const project = join(root, "sub dir");
    mkdirSync(join(project, ".molabel"), { recursive: true });
    writeFileSync(join(project, "case.txt"), "1\n");
    // A store someone committed by mistake is still left out.
    writeFileSync(join(project, ".molabel", "tracked"), "1\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "sub");
    const repo = findRepo(project);
    assert.ok(repo);
    assert.equal(repo.prefix, "sub dir/");
    const before = workingTreeHash(project, repo, []);
    writeFileSync(join(project, ".molabel", "tracked"), "2\n");
    writeFileSync(join(project, ".molabel", "store.db"), "rows");
    assert.equal(workingTreeHash(project, repo, []), before);
    writeFileSync(join(root, "agent.mjs"), "outside the project folder\n");
    assert.notEqual(workingTreeHash(project, repo, []), before, "the whole repository counts");
  });
});

test("a .gitignore that lists the store folder does not stop hashing", async () => {
  await withRepo((root, repo) => {
    writeFileSync(join(root, ".gitignore"), "node_modules/\n.molabel/\n");
    git(root, "commit", "-q", "-am", "ignore the store");
    mkdirSync(join(root, ".molabel"));
    writeFileSync(join(root, ".molabel", "store.db"), "rows");
    assert.equal(workingTreeHash(root, repo, []), git(root, "rev-parse", "HEAD^{tree}").trim());
  });
});

test("the copy of the index is removed when hashing fails", async () => {
  await withRepo((root, repo) => {
    const temp = mkdtempSync(join(tmpdir(), "molabel-temp-"));
    const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
    try {
      Object.assign(process.env, { TMPDIR: temp, TEMP: temp, TMP: temp });
      assert.equal(tmpdir(), temp);
      // A folder outside any repository: the first git command fails.
      assert.throws(() => workingTreeHash(temp, repo, []), GitError);
      assert.deepEqual(readdirSync(temp), []);
      assert.ok(existsSync(join(root, ".git", "index")), "the real index is still there");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

test("hashing leaves git status and the index as they were", async () => {
  await withRepo((root, repo) => {
    writeFileSync(join(root, "agent.mjs"), "staged\n");
    git(root, "add", "agent.mjs");
    writeFileSync(join(root, "agent.mjs"), "staged, then edited\n");
    writeFileSync(join(root, "untracked.txt"), "u\n");
    writeFileSync(join(root, "secret.env"), "S=1\n");
    const status = git(root, "status", "--porcelain=v1", "--untracked-files=all", "--ignored");
    const index = readFileSync(join(root, ".git", "index"));
    const stashes = git(root, "stash", "list");
    workingTreeHash(root, repo, ["secret.env"]);
    assert.equal(
      git(root, "status", "--porcelain=v1", "--untracked-files=all", "--ignored"),
      status,
    );
    assert.ok(readFileSync(join(root, ".git", "index")).equals(index), "the index is unchanged");
    assert.equal(git(root, "stash", "list"), stashes);
    assert.equal(readFileSync(join(root, "agent.mjs"), "utf8"), "staged, then edited\n");
  });
});

test("a link is removed without touching its target", () => {
  const folder = mkdtempSync(join(tmpdir(), "molabel link "));
  try {
    const target = join(folder, "main", "node_modules");
    mkdirSync(join(target, "dep"), { recursive: true });
    writeFileSync(join(target, "dep", "index.js"), "kept");
    const link = join(folder, "worktree", "node_modules");
    // A folder setup made is replaced by the link.
    mkdirSync(join(link, "stale"), { recursive: true });
    linkFolder(target, link);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(readFileSync(join(link, "dep", "index.js"), "utf8"), "kept");
    linkFolder(target, link);
    assert.equal(removeLink(link), true);
    assert.equal(existsSync(link), false);
    assert.equal(readFileSync(join(target, "dep", "index.js"), "utf8"), "kept");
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

test("a worktree is made, reused, and made again when deleted or broken", async () => {
  await withRepo(async (root, repo) => {
    mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(root, "node_modules", "dep", "index.js"), "main's");
    const { commit } = resolveRef(repo, "HEAD");
    const prepare = () =>
      prepareWorktree({
        repo,
        project: root,
        ref: "HEAD",
        commit,
        setup: null,
        link: ["node_modules"],
      });

    // As compare does: the lock makes the store folder, with the .gitignore that hides it.
    takeRunLock(join(root, ".molabel")).release();
    const first = await prepare();
    assert.equal(first.made, true);
    assert.deepEqual(first.dependencies, { how: "linked", folders: ["node_modules"] });
    assert.equal(readFileSync(join(first.project, "agent.mjs"), "utf8"), "console.log(1);\n");
    assert.ok(lstatSync(join(first.project, "node_modules")).isSymbolicLink());
    // The user's git status does not list the worktrees.
    assert.equal(git(root, "status", "--porcelain=v1", "--untracked-files=all"), "");

    writeFileSync(join(first.project, "agent.mjs"), "edited in the worktree\n");
    const second = await prepare();
    assert.equal(second.made, false);
    assert.equal(
      readFileSync(join(second.project, "agent.mjs"), "utf8"),
      "console.log(1);\n",
      "a reused worktree is reset to the ref",
    );

    rmSync(first.folder, { recursive: true, force: true });
    const third = await prepare();
    assert.equal(third.made, true, "a deleted worktree is made again");
    assert.ok(existsSync(join(third.project, "agent.mjs")));

    rmSync(join(third.folder, ".git"));
    const fourth = await prepare();
    assert.equal(fourth.made, true, "a worktree with no .git is made again");
    assert.ok(existsSync(join(fourth.project, "agent.mjs")));
    assert.equal(
      readFileSync(join(root, "node_modules", "dep", "index.js"), "utf8"),
      "main's",
      "remaking a worktree leaves the linked folder alone",
    );

    assert.equal(removeWorktrees(root, repo, ["node_modules"]).length, 1);
    assert.equal(existsSync(fourth.folder), false);
    assert.equal(readFileSync(join(root, "node_modules", "dep", "index.js"), "utf8"), "main's");
    assert.doesNotMatch(git(root, "worktree", "list"), /worktrees/);
  });
});

test("setup runs when the lockfiles differ or linking fails, and again when they change", async () => {
  await withRepo(async (root, repo) => {
    const runs = join(root, "..", `${repo.root.split(/[\\/]/).at(-1)}-setup-runs`);
    const setup = [
      process.execPath,
      "-e",
      `const fs = require("fs"); fs.mkdirSync("node_modules", { recursive: true }); fs.writeFileSync("node_modules/installed", "1"); fs.appendFileSync(${JSON.stringify(runs)}, "x");`,
    ];
    try {
      writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3,"old":true}\n');
      git(root, "commit", "-q", "-am", "old lockfile");
      const old = resolveRef(repo, "HEAD");
      writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
      git(root, "commit", "-q", "-am", "new lockfile");
      mkdirSync(join(root, "node_modules"));
      const prepare = (commit: string) =>
        prepareWorktree({
          repo,
          project: root,
          ref: "HEAD~1",
          commit,
          setup,
          link: ["node_modules"],
        });

      const first = await prepare(old.commit);
      assert.deepEqual(first.dependencies, { how: "setup ran" });
      assert.match(first.linkProblem ?? "", /lockfiles differ/);
      assert.ok(!lstatSync(join(first.project, "node_modules")).isSymbolicLink());
      assert.equal(readFileSync(runs, "utf8"), "x");

      assert.deepEqual((await prepare(old.commit)).dependencies, { how: "set up already" });
      assert.equal(readFileSync(runs, "utf8"), "x", "setup runs once per lockfile");

      // The ref moves to a commit whose lockfile equals the main checkout's: it is linked.
      const now = resolveRef(repo, "HEAD");
      const linked = await prepare(now.commit);
      assert.equal(linked.dependencies.how, "linked");
      assert.ok(lstatSync(join(linked.project, "node_modules")).isSymbolicLink());

      // Back to the old lockfile: the link goes, setup runs again, and the main checkout's
      // folder is not what setup wrote into.
      assert.deepEqual((await prepare(old.commit)).dependencies, { how: "setup ran" });
      assert.equal(readFileSync(runs, "utf8"), "xx");
      assert.equal(existsSync(join(root, "node_modules", "installed")), false);

      // With nothing to link from, linking fails and setup runs.
      rmSync(join(root, "node_modules"), { recursive: true });
      const unlinkable = await prepare(now.commit);
      assert.deepEqual(unlinkable.dependencies, { how: "setup ran" });
      assert.match(
        unlinkable.linkProblem ?? "",
        /linking failed: the main checkout has no node_modules/,
      );
    } finally {
      rmSync(runs, { force: true });
    }
  });
});
