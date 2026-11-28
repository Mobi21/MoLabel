// A seeded simulation of the interval with no real difference between the variants. For each
// group layout and each shape of difference it makes 1,500 runs and counts how often the 95%
// interval contains zero. The floor is 91%: it catches a broken implementation, it does not
// prove 95% on real projects. The measured rates are in docs/DESIGN.md; this test prints them.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clusterInterval,
  decide,
  type FamilyDifference,
  type PairedSlot,
  type SideCounts,
} from "./stats.ts";

const RUNS = 1500;
const FLOOR = 0.91;

/** mulberry32: a small seeded generator. Only the simulation uses it, never the decision. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** A standard normal draw by Box and Muller. */
function normal(random: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

type Shape = "smooth" | "near-binary";

/**
 * One difference with mean zero. Smooth: normal. Near-binary: the left and the right variant
 * each pass one case with the same chance p, so the difference is -1, 0 or 1.
 */
function draw(shape: Shape, random: () => number, p: number): number {
  if (shape === "smooth") {
    return normal(random);
  }
  return Number(random() < p) - Number(random() < p);
}

interface Layout {
  readonly name: string;
  /** Families in each group. */
  readonly sizes: readonly number[];
  /** Whether every family in a group shares one difference, the hardest case for the interval. */
  readonly shared: boolean;
}

/**
 * One simulated run. With `shared`, each group draws one difference and all its families
 * carry it. Otherwise each family's difference is a group effect plus its own draw, smooth or
 * near-binary, around a group pass chance between 0.6 and 0.98.
 */
function simulate(layout: Layout, shape: Shape, random: () => number): FamilyDifference[] {
  const families: FamilyDifference[] = [];
  for (const [index, size] of layout.sizes.entries()) {
    const group = `g${index}`;
    const p = 0.6 + 0.38 * random();
    const shift = shape === "smooth" ? normal(random) : 0;
    const shared = draw(shape, random, p);
    for (let member = 0; member < size; member += 1) {
      const difference = layout.shared ? shared : shift + draw(shape, random, p);
      families.push({ group, family: `${group}-${member}`, difference });
    }
  }
  return families;
}

function coverage(layout: Layout, shape: Shape, seed: number): number {
  const random = generator(seed);
  let contains = 0;
  for (let run = 0; run < RUNS; run += 1) {
    const interval = clusterInterval(simulate(layout, shape, random));
    assert.ok(interval !== null);
    if (interval.low <= 0 && interval.high >= 0) {
      contains += 1;
    }
  }
  return contains / RUNS;
}

const LAYOUTS: readonly Layout[] = [
  { name: "8 equal groups of 3", sizes: Array(8).fill(3), shared: false },
  { name: "15 equal groups of 3", sizes: Array(15).fill(3), shared: false },
  { name: "40 equal groups of 3", sizes: Array(40).fill(3), shared: false },
  { name: "4,2,2,1,1,1,1,1 shared", sizes: [4, 2, 2, 1, 1, 1, 1, 1], shared: true },
  { name: "8,1,1,1,1,1,1,1 shared", sizes: [8, 1, 1, 1, 1, 1, 1, 1], shared: true },
];

test("with no real difference the interval contains zero at least 91% of the time", (t) => {
  const rows: string[] = [];
  let seed = 20261128;
  for (const layout of LAYOUTS) {
    for (const shape of ["smooth", "near-binary"] as const) {
      seed += 1;
      const rate = coverage(layout, shape, seed);
      rows.push(`${layout.name}, ${shape}: ${(rate * 100).toFixed(1)}%`);
      assert.ok(rate >= FLOOR, `${layout.name}, ${shape}: ${rate} is below ${FLOOR}`);
    }
  }
  t.diagnostic(`coverage over ${RUNS} runs each: ${rows.join("; ")}`);
});

test("sizes 20,1,1,1,1,1,1,1 give too few cases on every run", () => {
  const layout: Layout = { name: "20,1x7", sizes: [20, 1, 1, 1, 1, 1, 1, 1], shared: true };
  const random = generator(7);
  const verdict = (pass: boolean): SideCounts => ({
    yes: pass ? 1 : 0,
    no: pass ? 0 : 1,
    unknown: 0,
  });
  for (let run = 0; run < RUNS; run += 1) {
    // Near-binary verdicts on one case per family, shared within each group.
    const slots: PairedSlot[] = [];
    for (const [index, size] of layout.sizes.entries()) {
      const left = random() < 0.8;
      const right = random() < 0.8;
      for (let member = 0; member < size; member += 1) {
        slots.push({
          group: `g${index}`,
          family: `g${index}-${member}`,
          case: `g${index}-${member}`,
          n: 1,
          stage: "answer",
          check: "correct",
          left: verdict(left),
          right: verdict(right),
        });
      }
    }
    const made = decide({
      finished: true,
      expected: slots.length,
      slots,
      improveBy: 0,
      regressBy: 0,
    });
    assert.deepEqual([made.result, made.reason], ["cannot tell", "too few cases"]);
  }
});
