// Perf probe for compare's worktrees: making the worktree molabel keeps for a ref, and removing
// it, each the median of 10 runs. The repository is cloned into a temporary folder first, so
// the one measured is never touched. As a like-for-like reference it times a bare
// `git worktree add --detach` and `git worktree remove --force` on the same clone.
//
//   node scripts/perf-worktree.mjs [repository]     default: this repository
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findRepo, resolveRef } from "../dist/variants.js";
import { prepareWorktree, removeWorktrees } from "../dist/worktrees.js";

const RUNS = 10;
const source = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url));

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[RUNS / 2 - 1] + sorted[RUNS / 2]) / 2;
}

async function timed(run) {
  const started = process.hrtime.bigint();
  await run();
  return Number(process.hrtime.bigint() - started) / 1e6;
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore" });

const clone = mkdtempSync(join(tmpdir(), "molabel perf "));
try {
  git(tmpdir(), "clone", "-q", source, clone);
  const files = execFileSync("git", ["ls-files"], { cwd: clone, encoding: "utf8" })
    .trim()
    .split("\n").length;
  const repo = findRepo(clone);
  const { commit } = resolveRef(repo, "HEAD");
  // The worktrees home is a temporary folder beside the clone, outside it.
  const place = { repo, project: clone, store: join(clone, ".molabel"), home: `${clone}-home` };
  mkdirSync(place.store, { recursive: true });
  const times = { add: [], remove: [], gitAdd: [], gitRemove: [] };
  for (let run = 0; run < RUNS; run += 1) {
    times.add.push(
      await timed(() => prepareWorktree({ ...place, ref: "HEAD", commit, setup: null, link: [] })),
    );
    times.remove.push(await timed(() => removeWorktrees(place)));
    const bare = join(clone, ".molabel", "bare");
    times.gitAdd.push(await timed(() => git(clone, "worktree", "add", "--detach", bare, commit)));
    times.gitRemove.push(await timed(() => git(clone, "worktree", "remove", "--force", bare)));
  }
  const ms = (values) => `${median(values).toFixed(0)} ms`;
  console.log(`${source}: ${files} files, median of ${RUNS} runs`);
  console.log(`  molabel worktree add     ${ms(times.add)}`);
  console.log(`  molabel worktree remove  ${ms(times.remove)}`);
  console.log(`  git worktree add         ${ms(times.gitAdd)}`);
  console.log(`  git worktree remove      ${ms(times.gitRemove)}`);
} finally {
  rmSync(clone, { recursive: true, force: true });
  rmSync(`${clone}-home`, { recursive: true, force: true });
}
