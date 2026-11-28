import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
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
import { findRepo, GitError, type Repo, resolveRef, workingTreeHash } from "./variants.ts";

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
