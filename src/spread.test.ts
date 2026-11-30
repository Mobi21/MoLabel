import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Spreading an array into a call passes each element as an argument, and a call overflows the
 * stack at about 120,000 of them. Every spread into a call in src/ is listed here with why its
 * length cannot grow with the user's data: rows, cases, trials, verdicts, parts or sources.
 */
const BOUNDED = new Map([
  ["grade.ts", ["current.push(...piece)", "spent.push(...result.usage)"]],
  ["report.ts", ["Math.max(...rows.map("]],
  ["doctor.ts", ["Math.max(title.length, ...cells.map(", 'lines.push("", ...notes.map(']],
  ["cli.ts", ['lines.push("Left alone:", ...left.map(']],
  ["worktrees.ts", ["notes.push(...removeRecordedLinks("]],
]);
// piece: at most one judge batch. result.usage: one record per call of one batch.
// report rows: one table row per variant or measurement. doctor cells and notes: one per route found.
// worktree links: one per path in the config's `link` list. Left alone: one per git worktree
// `clean` found and did not remove.

test("no call spreads a collection that grows with the user's data", () => {
  const folder = fileURLToPath(new URL(".", import.meta.url));
  const files = readdirSync(folder, { recursive: true })
    .map(String)
    .filter(
      (name) => name.endsWith(".ts") && !name.includes(".test") && !name.includes("test-data"),
    );
  const found: string[] = [];
  for (const name of files) {
    const allowed = BOUNDED.get(name) ?? [];
    for (const [index, line] of readFileSync(join(folder, name), "utf8").split("\n").entries()) {
      if (/\b(push|unshift|max|min|concat|apply)\(\s*([^()]*,\s*)?\.\.\./.test(line)) {
        if (!allowed.some((text) => line.includes(text))) {
          found.push(`${name}:${index + 1}: ${line.trim()}`);
        }
      }
    }
  }
  assert.deepEqual(found, []);
});

test("no source file holds a raw NUL byte, which makes git treat it as binary", () => {
  const src = fileURLToPath(new URL(".", import.meta.url));
  const withNul = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .filter((file) => readFileSync(join(src, file)).includes(0));
  assert.deepEqual(withNul, []);
});
