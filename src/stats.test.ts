import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clusterInterval,
  type Decision,
  decide,
  decideFrom,
  type FamilyDifference,
  familyDifferences,
  gatherEvidence,
  type PairedSlot,
  type SideCounts,
  studentTQuantile,
} from "./stats.ts";

function close(actual: number | undefined, expected: number, tolerance = 1e-12): void {
  assert.ok(
    actual !== undefined &&
      Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)),
    `${actual} is not within ${tolerance} of ${expected}`,
  );
}

// The 97.5% point of Student's t. Whole degrees of freedom: the printed table in Abramowitz
// and Stegun, Table 26.10, to its six figures, and the closed forms for 1 and 2 degrees of
// freedom, tan(0.475 pi) and 0.95 / sqrt(0.0975 / 2). Fractional degrees of freedom have no
// printed table, so the values are SciPy 1.13.1's scipy.stats.t.ppf(0.975, df), which is
// Boost's inverse of the same distribution, written down here as published output.
const T_975: readonly (readonly [number, number])[] = [
  [1, 12.706204736174694],
  [2, 4.302652729749462],
  [3, 3.1824463052837078],
  [4, 2.7764451051977934],
  [5, 2.5705818356363146],
  [7, 2.364624251592784],
  [10, 2.2281388519862744],
  [30, 2.0422724563012378],
  [100, 1.983971518523552],
  [0.5, 164.55767348048818],
  [1.5, 6.016663104427929],
  [2.5, 3.5746548420036817],
  [4.8, 2.6031338707920715],
  [14 / 11, 7.7778482111187595],
];

test("the t point matches published values for whole and fractional degrees of freedom", () => {
  for (const [df, expected] of T_975) {
    close(studentTQuantile(0.975, df), expected, 1e-12);
  }
  // The six-figure table, read as printed.
  for (const [df, printed] of [
    [1, 12.7062],
    [2, 4.30265],
    [4, 2.77645],
    [7, 2.36462],
    [10, 2.22814],
    [30, 2.04227],
  ] as const) {
    assert.equal(Number(studentTQuantile(0.975, df).toPrecision(6)), printed);
  }
  close(studentTQuantile(0.975, 1), Math.tan(0.475 * Math.PI), 1e-13);
  // Large degrees of freedom: mpmath 1.3.0 at 40 digits, inverting the same distribution
  // through its incomplete beta function. Bisection loses digits here; the expansion in
  // powers of 1 / df that replaces it above 10,000 must match to 1e-14 relative. At 10,000
  // itself bisection still runs, within its 1e-12.
  close(studentTQuantile(0.975, 10_000), 1.9602012398906263, 1e-12);
  for (const [p, df, expected] of [
    [0.975, 10_001, 1.9602012161646412],
    [0.975, 1e6, 1.959966356814107],
    [0.975, 1e8, 1.9599640082627667],
    [0.999, 10_001, 3.091047434498081],
    [0.999, 1e6, 3.09024045631652],
    [0.999, 1e8, 3.0902323876691056],
  ] as const) {
    close(studentTQuantile(p, df), expected, 1e-14);
  }
  close(studentTQuantile(0.975, 2), 0.95 / Math.sqrt(0.0975 / 2), 1e-13);
  assert.equal(studentTQuantile(0.5, 3), 0);
  assert.throws(() => studentTQuantile(0.975, 0), RangeError);
});

const family = (group: string, name: string, difference: number): FamilyDifference => ({
  group,
  family: name,
  difference,
});

test("the interval for equal groups, worked by hand", () => {
  // Three groups of two families. Differences g1: 1, 0; g2: 0.5, 0.5; g3: 0, -0.5.
  // S = 1, 1, -0.5 and n = 2, so N = 6 and the estimate is 1.5 / 6 = 0.25.
  // S - 0.25 x 2 = 0.5, 0.5, -1, whose squares sum to 1.5.
  // Variance = 3 / 2 x 1.5 / 36 = 0.0625, so the standard error is 0.25.
  // Effective groups = 36 / (4 + 4 + 4) = 3, so 2 degrees of freedom and t = 4.302652729749462.
  // Interval = 0.25 -/+ 4.302652729749462 x 0.25 = -0.8256631824373655 to 1.3256631824373655.
  const interval = clusterInterval([
    family("g1", "a", 1),
    family("g1", "b", 0),
    family("g2", "c", 0.5),
    family("g2", "d", 0.5),
    family("g3", "e", 0),
    family("g3", "f", -0.5),
  ]);
  close(interval?.estimate, 0.25);
  close(interval?.variance, 0.0625);
  close(interval?.degreesOfFreedom, 2);
  close(interval?.low, -0.8256631824373655);
  close(interval?.high, 1.3256631824373655);
});

test("the interval for unequal groups, worked by hand", () => {
  // g1 holds three families with 1, 1, 0, so S = 2 and n = 3. g2 holds one with 0, and g3 one
  // with 0.5. N = 5 and the estimate is 2.5 / 5 = 0.5.
  // S - 0.5 n = 2 - 1.5, 0 - 0.5, 0.5 - 0.5 = 0.5, -0.5, 0, whose squares sum to 0.5.
  // Variance = 3 / 2 x 0.5 / 25 = 0.03.
  // Effective groups = 25 / (9 + 1 + 1) = 25 / 11, so 14 / 11 degrees of freedom, where
  // t = 7.7778482111187595. Interval = 0.5 -/+ 7.7778482111187595 x sqrt(0.03)
  // = 0.5 -/+ 1.3471628275216394.
  const interval = clusterInterval([
    family("g1", "a", 1),
    family("g1", "b", 1),
    family("g1", "c", 0),
    family("g2", "d", 0),
    family("g3", "e", 0.5),
  ]);
  close(interval?.estimate, 0.5);
  close(interval?.variance, 0.03);
  close(interval?.degreesOfFreedom, 14 / 11);
  close(interval?.low, 0.5 - 1.3471628275216394);
  close(interval?.high, 0.5 + 1.3471628275216394);
});

test("the interval for one family per group, worked by hand", () => {
  // Four groups of one family: 0.5, 0, 1, -0.5. The estimate is 1 / 4 = 0.25.
  // S - 0.25 = 0.25, -0.25, 0.75, -0.75, whose squares sum to 1.25.
  // Variance = 4 / 3 x 1.25 / 16 = 5 / 48. Effective groups = 16 / 4 = 4, so 3 degrees of
  // freedom and t = 3.1824463052837078. Half width = 3.1824463052837078 x sqrt(5 / 48)
  // = 1.0271301283802603.
  const interval = clusterInterval([
    family("g1", "a", 0.5),
    family("g2", "b", 0),
    family("g3", "c", 1),
    family("g4", "d", -0.5),
  ]);
  close(interval?.variance, 5 / 48);
  close(interval?.low, 0.25 - 1.0271301283802603);
  close(interval?.high, 0.25 + 1.0271301283802603);
});

test("fewer than two groups give no interval", () => {
  assert.equal(clusterInterval([family("g", "a", 1), family("g", "b", 0)]), null);
  assert.equal(clusterInterval([]), null);
});

type Mark = "yes" | "no" | "unknown";
const COUNTS: Record<Mark, SideCounts> = {
  yes: { yes: 1, no: 0, unknown: 0 },
  no: { yes: 0, no: 1, unknown: 0 },
  unknown: { yes: 0, no: 0, unknown: 1 },
};

function slot(
  where: { group: string; family: string; case: string; n?: number },
  left: Mark,
  right: Mark,
): PairedSlot {
  return {
    group: where.group,
    family: where.family,
    case: where.case,
    n: where.n ?? 1,
    stage: "answer",
    check: "correct",
    left: COUNTS[left],
    right: COUNTS[right],
  };
}

test("a family's value is averaged in steps, and only over slots on both variants", () => {
  // Trial 1 has cases a (yes, no) and b (yes, yes); trial 2 has only case a (no, no).
  // Cases within trial 1: (1 + 0) / 2 = 0.5. Trial 2: 0. Trials within the family: 0.25.
  // A plain mean of the three slots would be 1 / 3.
  const where = { group: "g", family: "f" };
  const [stepped] = familyDifferences([
    slot({ ...where, case: "a", n: 1 }, "yes", "no"),
    slot({ ...where, case: "b", n: 1 }, "yes", "yes"),
    slot({ ...where, case: "a", n: 2 }, "no", "no"),
  ]);
  close(stepped?.difference, 0.25);
  // Unknown is 0.5: yes against unknown is 1 - 0.5.
  close(familyDifferences([slot({ ...where, case: "a" }, "yes", "unknown")])[0]?.difference, 0.5);
  // A part check gives its slot the mean of its parts: 2 yes and 1 unknown of 4 parts on the
  // left is (2 + 0.5) / 4 = 0.625; 1 yes of 4 on the right is 0.25.
  const parts: PairedSlot = {
    ...slot({ ...where, case: "a" }, "yes", "yes"),
    left: { yes: 2, no: 1, unknown: 1 },
    right: { yes: 1, no: 3, unknown: 0 },
  };
  close(familyDifferences([parts])[0]?.difference, 0.375);
});

test("a missing slot leaves its family averaged over the slots that remain, worked by hand", () => {
  // Three groups of one family. f1 has cases a (yes, no) and b (yes on the left, nothing on
  // the right), so b does not enter and f1 is 1, not (1 + 0) / 2. f2 is c (yes, yes) = 0 and
  // f3 is d (no, yes) = -1. The estimate is 0, the residuals 1, 0, -1 with squares summing
  // to 2, the variance 3 / 2 x 2 / 9 = 1 / 3, 3 effective groups, 2 degrees of freedom.
  // Interval = 0 -/+ 4.302652729749462 x sqrt(1 / 3) = -/+ 2.48413771175033.
  // Expected slots are 4 and 3 entered, so 25% is missing.
  const slots = [
    slot({ group: "g1", family: "f1", case: "a" }, "yes", "no"),
    slot({ group: "g2", family: "f2", case: "c" }, "yes", "yes"),
    slot({ group: "g3", family: "f3", case: "d" }, "no", "yes"),
  ];
  assert.deepEqual(
    familyDifferences(slots).map((entry) => entry.difference),
    [1, 0, -1],
  );
  const interval = clusterInterval(familyDifferences(slots));
  close(interval?.variance, 1 / 3);
  close(interval?.low, -2.48413771175033);
  close(interval?.high, 2.48413771175033);
  const decision = decide({ finished: true, expected: 4, slots, improveBy: 0, regressBy: 0 });
  assert.deepEqual(
    [decision.result, decision.reason, decision.paired],
    ["cannot tell", "incomplete", 3],
  );
});

/**
 * Slots for `groups` groups of one family and one case each. In every group the left
 * variant says `left` and the right says `right`, except where `override` gives a pair.
 */
function groupsOf(
  groups: number,
  left: Mark,
  right: Mark,
  override: Record<number, [Mark, Mark]> = {},
): PairedSlot[] {
  return Array.from({ length: groups }, (_, index) => {
    const [l, r] = override[index] ?? [left, right];
    return slot({ group: `g${index}`, family: `f${index}`, case: `c${index}` }, l, r);
  });
}

function decision(
  slots: readonly PairedSlot[],
  options: Partial<{
    finished: boolean;
    expected: number;
    improveBy: number;
    regressBy: number;
  }> = {},
): Decision {
  return decide({
    finished: options.finished ?? true,
    expected: options.expected ?? slots.length,
    slots,
    improveBy: options.improveBy ?? 0,
    regressBy: options.regressBy ?? 0,
  });
}

const summary = (made: Decision): [string, string | null, boolean] => [
  made.result,
  made.reason,
  made.weak,
];

// Ten groups where the left variant wins in all but one: the interval is well above 0.
const BETTER = groupsOf(10, "yes", "no", { 0: ["yes", "yes"] });

test("better, worse and cannot tell from the interval", () => {
  assert.deepEqual(summary(decision(BETTER)), ["better", null, false]);
  const worse = groupsOf(10, "no", "yes", { 0: ["yes", "yes"] });
  assert.deepEqual(summary(decision(worse)), ["worse", null, false]);
  const mixed = groupsOf(10, "yes", "no", { 0: ["no", "yes"], 1: ["no", "yes"], 2: ["no", "yes"] });
  assert.deepEqual(summary(decision(mixed)), ["cannot tell", null, false]);
  // The improvement setting moves the bar: the lower bound must clear it.
  const lower = decision(BETTER).interval?.low ?? 0;
  assert.deepEqual(summary(decision(BETTER, { improveBy: lower + 0.01 })), [
    "cannot tell",
    null,
    false,
  ]);
  const upper = decision(worse).interval?.high ?? 0;
  assert.deepEqual(summary(decision(worse, { regressBy: -upper + 0.01 })), [
    "cannot tell",
    null,
    false,
  ]);
});

test("two identical variants are never worse, whatever the improvement setting", () => {
  const same = groupsOf(12, "yes", "yes", { 3: ["no", "no"], 7: ["unknown", "unknown"] });
  for (const improveBy of [0, 0.05, 0.5, 1]) {
    const made = decision(same, { improveBy });
    assert.deepEqual(summary(made), ["cannot tell", null, false]);
    assert.deepEqual([made.interval?.low, made.interval?.high], [0, 0]);
  }
});

test("interim: an unfinished plan never says better or worse", () => {
  assert.deepEqual(summary(decision(BETTER, { finished: false })), ["interim", null, false]);
});

test("incomplete: more than 10% of expected slots missing", () => {
  // 10 of 11 entered is 9.1% missing, and 10 of 12 is 16.7%.
  assert.deepEqual(summary(decision(BETTER, { expected: 11 })), ["better", null, false]);
  assert.deepEqual(summary(decision(BETTER, { expected: 12 })), [
    "cannot tell",
    "incomplete",
    false,
  ]);
  // Exactly 10% is not more than 10%: 9 entered of 10 expected.
  const nine = BETTER.slice(1);
  assert.deepEqual(decision(nine, { expected: 10 }).reason, null);
});

test("too few cases: fewer than 5 effective groups", () => {
  assert.deepEqual(summary(decision(groupsOf(4, "yes", "no"))), [
    "cannot tell",
    "too few cases",
    false,
  ]);
  // Exactly 5 groups is enough, and weak.
  assert.deepEqual(summary(decision(groupsOf(5, "yes", "no"))), ["better", null, true]);
  // One group and no group at all.
  assert.equal(decision(groupsOf(1, "yes", "no")).reason, "too few cases");
  assert.equal(decision([], { expected: 0 }).reason, "too few cases");
});

test("weak: from 5 up to and including 8 effective groups", () => {
  assert.equal(decision(groupsOf(6, "yes", "no")).weak, true);
  assert.equal(decision(groupsOf(8, "yes", "no")).weak, true);
  assert.equal(decision(groupsOf(9, "yes", "no")).weak, false);
  // Twelve groups of unequal size can be fewer than 9 effective: 6, 1 x 11 has 17^2 / 47.
  const unequal = [
    ...Array.from({ length: 6 }, (_, index) =>
      slot({ group: "big", family: `big${index}`, case: `big${index}` }, "yes", "no"),
    ),
    ...groupsOf(11, "yes", "no"),
  ];
  const made = decision(unequal);
  close(made.effectiveGroups, 289 / 47);
  assert.deepEqual(summary(made), ["better", null, true]);
});

test("too many unknown verdicts: the decision must hold with unknowns counted against it", () => {
  // Better with unknowns as 0.5. Counted against it, the two unknown right sides become yes,
  // the two unknown left sides no, and the interval reaches below 0.
  const shaky = groupsOf(10, "yes", "no", {
    0: ["yes", "unknown"],
    1: ["yes", "unknown"],
    2: ["unknown", "no"],
    3: ["unknown", "no"],
    4: ["no", "yes"],
  });
  const base = decision(shaky);
  assert.deepEqual(summary(base), ["cannot tell", "too many unknown verdicts", false]);
  assert.ok((base.interval?.low ?? 0) > 0, "better before the unknowns are counted against it");
  assert.ok((base.againstUnknowns?.low ?? 1) <= 0);
  // The same for worse, with the sides swapped.
  const swapped = shaky.map((entry) => ({ ...entry, left: entry.right, right: entry.left }));
  assert.equal(decision(swapped).reason, "too many unknown verdicts");
  // A few unknowns that do not move it keep the decision.
  const firm = groupsOf(10, "yes", "no", { 0: ["unknown", "no"] });
  assert.deepEqual(summary(decision(firm)), ["better", null, false]);
  // Every verdict unknown.
  assert.deepEqual(summary(decision(groupsOf(10, "unknown", "unknown"))), [
    "cannot tell",
    "too many unknown verdicts",
    false,
  ]);
});

test("the first rule that applies wins", () => {
  // Interim and incomplete: interim.
  assert.equal(decision(BETTER, { finished: false, expected: 20 }).result, "interim");
  // Incomplete and too few cases: incomplete.
  assert.equal(decision(groupsOf(4, "yes", "no"), { expected: 8 }).reason, "incomplete");
  // Too few cases and every verdict unknown: too few cases.
  assert.equal(decision(groupsOf(4, "unknown", "unknown")).reason, "too few cases");
  // Too many unknown verdicts on a weak result: no weak mark on it.
  const weakShaky = groupsOf(6, "yes", "no", {
    0: ["unknown", "no"],
    1: ["unknown", "no"],
    2: ["yes", "unknown"],
  });
  assert.deepEqual(summary(decision(weakShaky)), [
    "cannot tell",
    "too many unknown verdicts",
    false,
  ]);
  // Weak is added to the outcome last.
  assert.deepEqual(summary(decision(groupsOf(6, "no", "yes"))), ["worse", null, true]);
});

/**
 * The reviewer's case: 18 groups of one family, ten cases per family, and in each family one
 * case where only the left variant fails. Every family difference is exactly -0.1, so the true
 * interval is -0.1 to -0.1, which is not below minus 0.1.
 */
const ONE_EXTRA_FAILURE: PairedSlot[] = Array.from({ length: 18 }, (_, g) =>
  Array.from({ length: 10 }, (_, c) =>
    slot({ group: `g${g}`, family: `f${g}`, case: `c${g}-${c}` }, c === 0 ? "no" : "yes", "yes"),
  ),
).flat();

test("a difference exactly at a threshold cannot tell, in either direction", () => {
  const worse = decision(ONE_EXTRA_FAILURE, { regressBy: 0.1 });
  assert.deepEqual(summary(worse), ["cannot tell", null, false]);
  const swapped = ONE_EXTRA_FAILURE.map((entry) => ({
    ...entry,
    left: entry.right,
    right: entry.left,
  }));
  assert.deepEqual(summary(decision(swapped, { improveBy: 0.1 })), ["cannot tell", null, false]);
  // Compensated sums give the exact bounds here.
  assert.deepEqual([worse.interval?.low, worse.interval?.high], [-0.1, -0.1]);
});

test("a bound past its threshold by a real margin still decides", () => {
  // One verdict in a million past the threshold is far above the tolerance.
  assert.deepEqual(summary(decision(ONE_EXTRA_FAILURE, { regressBy: 0.1 - 1e-6 })), [
    "worse",
    null,
    false,
  ]);
  const swapped = ONE_EXTRA_FAILURE.map((entry) => ({
    ...entry,
    left: entry.right,
    right: entry.left,
  }));
  assert.deepEqual(summary(decision(swapped, { improveBy: 0.1 - 1e-6 })), ["better", null, false]);
});

test("claims with other settings decide from the same evidence", () => {
  // An interval of -1 to -1: worse past a regression setting of 0, not past one of 1.
  const evidence = gatherEvidence(10, groupsOf(10, "no", "yes"));
  assert.deepEqual([evidence.interval?.low, evidence.interval?.high], [-1, -1]);
  const settings = { finished: true, improveBy: 0 };
  assert.equal(decideFrom(evidence, { ...settings, regressBy: 0 }).result, "worse");
  assert.equal(decideFrom(evidence, { ...settings, regressBy: 1 }).result, "cannot tell");
});
