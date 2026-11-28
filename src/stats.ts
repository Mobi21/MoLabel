/**
 * The decision rule, as pure functions: no input, no output, no random numbers. The rule is
 * written out in docs/DESIGN.md under "The decision", and this file follows it step by step.
 */

/** One side of one slot: its verdicts, one per part, or a single verdict for a whole output. */
export interface SideCounts {
  readonly yes: number;
  readonly no: number;
  readonly unknown: number;
}

/** A slot of the plan that has a verdict on both variants, so it enters the comparison. */
export interface PairedSlot {
  readonly group: string;
  readonly family: string;
  readonly case: string;
  readonly n: number;
  readonly stage: string;
  readonly check: string;
  readonly left: SideCounts;
  readonly right: SideCounts;
}

/** What an unknown verdict counts as on each side: 0.5 normally, 0 or 1 when counted against. */
export interface UnknownAs {
  readonly left: number;
  readonly right: number;
}

export const UNKNOWN_AS_HALF: UnknownAs = { left: 0.5, right: 0.5 };

/** A side's value: yes is 1, no is 0, unknown counts as `unknownAs`, averaged over its parts. */
export function sideValue(side: SideCounts, unknownAs: number): number {
  return (side.yes + unknownAs * side.unknown) / (side.yes + side.no + side.unknown);
}

export interface FamilyDifference {
  readonly group: string;
  readonly family: string;
  /** The family's left value minus its right value. */
  readonly difference: number;
}

/** The mean over `items` grouped by each key in turn: the mean of the means of each group. */
function stepwiseMean<T>(
  items: readonly T[],
  keys: readonly ((item: T) => string)[],
  value: (item: T) => number,
): number {
  const [first, ...rest] = keys;
  if (first === undefined) {
    return items.reduce((sum, item) => sum + value(item), 0) / items.length;
  }
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = first(item);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [item]);
    } else {
      group.push(item);
    }
  }
  let sum = 0;
  for (const group of groups.values()) {
    sum += stepwiseMean(group, rest, value);
  }
  return sum / groups.size;
}

/**
 * Each family's left value minus its right value. A family's value is an average taken in
 * steps: checks within a stage, stages within a trial of a case, cases within a trial, and
 * trials within the family. Both sides are averaged over the same slots, so the difference of
 * the two averages is the stepwise average of the slot differences.
 */
export function familyDifferences(
  slots: readonly PairedSlot[],
  unknownAs: UnknownAs = UNKNOWN_AS_HALF,
): FamilyDifference[] {
  const byFamily = new Map<string, PairedSlot[]>();
  for (const slot of slots) {
    const family = byFamily.get(slot.family);
    if (family === undefined) {
      byFamily.set(slot.family, [slot]);
    } else {
      family.push(slot);
    }
  }
  return [...byFamily.entries()].map(([family, members]) => ({
    group: (members[0] as PairedSlot).group,
    family,
    difference: stepwiseMean(
      members,
      [(slot) => String(slot.n), (slot) => slot.case, (slot) => slot.stage],
      (slot) => sideValue(slot.left, unknownAs.left) - sideValue(slot.right, unknownAs.right),
    ),
  }));
}

/** How the families fall into groups. `families` squared over `sumOfSquares` is the effective number. */
export interface GroupSizes {
  readonly groups: number;
  readonly families: number;
  /** The sum over groups of the number of families in the group, squared. */
  readonly sumOfSquares: number;
}

export function groupSizes(families: readonly FamilyDifference[]): GroupSizes {
  const sizes = new Map<string, number>();
  for (const family of families) {
    sizes.set(family.group, (sizes.get(family.group) ?? 0) + 1);
  }
  let sumOfSquares = 0;
  for (const size of sizes.values()) {
    sumOfSquares += size * size;
  }
  return { groups: sizes.size, families: families.length, sumOfSquares };
}

/** N squared over the sum of n squared. It is G for equal groups, and falls when one dominates. */
export function effectiveGroups(sizes: GroupSizes): number {
  return sizes.sumOfSquares === 0 ? 0 : (sizes.families * sizes.families) / sizes.sumOfSquares;
}

export interface Interval {
  readonly estimate: number;
  readonly variance: number;
  readonly degreesOfFreedom: number;
  /** The 97.5% point of the t distribution at those degrees of freedom. */
  readonly t: number;
  readonly low: number;
  readonly high: number;
}

/**
 * The cluster-robust 95% interval of the mean family difference. With G groups, N families,
 * n families in a group and S the sum of their differences: the estimate is the sum of S
 * over N, the variance is G / (G - 1) times the sum over groups of (S - estimate x n)^2,
 * divided by N^2, and the interval is the estimate plus or minus t(0.975, effective groups
 * minus 1) times the square root of the variance. Null with fewer than two groups, where the
 * variance is not defined.
 */
export function clusterInterval(families: readonly FamilyDifference[]): Interval | null {
  const groups = new Map<string, { n: number; sum: number }>();
  for (const family of families) {
    const group = groups.get(family.group) ?? { n: 0, sum: 0 };
    groups.set(family.group, { n: group.n + 1, sum: group.sum + family.difference });
  }
  const g = groups.size;
  if (g < 2) {
    return null;
  }
  const total = families.length;
  let sum = 0;
  for (const group of groups.values()) {
    sum += group.sum;
  }
  const estimate = sum / total;
  let squares = 0;
  for (const group of groups.values()) {
    squares += (group.sum - estimate * group.n) ** 2;
  }
  const variance = ((g / (g - 1)) * squares) / (total * total);
  const degreesOfFreedom = effectiveGroups(groupSizes(families)) - 1;
  const t = studentTQuantile(0.975, degreesOfFreedom);
  // Zero variance gives a zero-width interval even when t is unbounded.
  const half = variance === 0 ? 0 : t * Math.sqrt(variance);
  return { estimate, variance, degreesOfFreedom, t, low: estimate - half, high: estimate + half };
}

// Lanczos approximation, g = 7, nine terms: relative error near 1e-15 for positive x.
const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
];

function logGamma(x: number): number {
  if (x < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  }
  const z = x - 1;
  let series = LANCZOS[0] as number;
  for (let index = 1; index < LANCZOS.length; index += 1) {
    series += (LANCZOS[index] as number) / (z + index);
  }
  const t = z + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(series);
}

/** The continued fraction of the incomplete beta function, by the modified Lentz method. */
function betaFraction(x: number, a: number, b: number): number {
  const tiny = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  d = 1 / (Math.abs(d) < tiny ? tiny : d);
  let fraction = d;
  for (let m = 1; m <= 10_000; m += 1) {
    const even = (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m));
    d = 1 + even * d;
    d = 1 / (Math.abs(d) < tiny ? tiny : d);
    c = 1 + even / c;
    c = Math.abs(c) < tiny ? tiny : c;
    fraction *= d * c;
    const odd = -((a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1));
    d = 1 + odd * d;
    d = 1 / (Math.abs(d) < tiny ? tiny : d);
    c = 1 + odd / c;
    c = Math.abs(c) < tiny ? tiny : c;
    const step = d * c;
    fraction *= step;
    if (Math.abs(step - 1) < 1e-16) {
      break;
    }
  }
  return fraction;
}

/** The regularized incomplete beta function I_x(a, b). */
function regularizedBeta(x: number, a: number, b: number): number {
  if (x <= 0) {
    return 0;
  }
  if (x >= 1) {
    return 1;
  }
  const front = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  // The fraction converges fast below (a + 1) / (a + b + 2); above it, use the mirror.
  return x < (a + 1) / (a + b + 2)
    ? (front * betaFraction(x, a, b)) / a
    : 1 - (front * betaFraction(1 - x, b, a)) / b;
}

/** The chance that a t variable with `df` degrees of freedom exceeds t, for t of at least 0. */
function tUpperTail(t: number, df: number): number {
  return 0.5 * regularizedBeta(df / (df + t * t), df / 2, 0.5);
}

/**
 * The p point of Student's t distribution with `df` degrees of freedom, for p from 0.5 to 1
 * and any df above 0, whole or not. It inverts the distribution, written through the
 * incomplete beta function, by bisection, so it is exact to about 1e-12 relative and uses
 * no table. Infinity when the point is beyond 1e300, which happens only for df near 0.
 */
export function studentTQuantile(p: number, df: number): number {
  if (!(p >= 0.5 && p < 1) || !(df > 0)) {
    throw new RangeError(`studentTQuantile needs p in [0.5, 1) and df > 0, got ${p} and ${df}`);
  }
  const tail = 1 - p;
  if (tail === 0.5) {
    return 0;
  }
  let low = 0;
  let high = 1;
  while (tUpperTail(high, df) > tail) {
    low = high;
    high *= 2;
    if (high > 1e300) {
      return Number.POSITIVE_INFINITY;
    }
  }
  for (let step = 0; step < 200 && high - low > 1e-14 * high; step += 1) {
    const middle = (low + high) / 2;
    if (tUpperTail(middle, df) > tail) {
      low = middle;
    } else {
      high = middle;
    }
  }
  return (low + high) / 2;
}

/** Below this many effective groups a claim cannot be decided. */
export const MIN_EFFECTIVE_GROUPS = 5;
/** Up to and including this many effective groups, a decided claim is marked weak. */
export const WEAK_EFFECTIVE_GROUPS = 8;
/** More than this percentage of expected slots missing makes a claim incomplete. */
export const MAX_MISSING_PERCENT = 10;

export type Outcome = "better" | "worse" | "cannot tell";
export type CannotTellReason = "incomplete" | "too few cases" | "too many unknown verdicts";

export interface DecisionInput {
  /** Whether every trial of the plan has run and every finished trial is graded. */
  readonly finished: boolean;
  /** The claim's expected slots in the saved plan. */
  readonly expected: number;
  /** The slots that have a verdict on both variants. */
  readonly slots: readonly PairedSlot[];
  /** How much better counts as an improvement, as a share. */
  readonly improveBy: number;
  /** How much worse counts as a regression, as a share. */
  readonly regressBy: number;
}

export interface Decision {
  /** Interim never says better or worse. */
  readonly result: "interim" | Outcome;
  /** Set only on "cannot tell" when a rule before the interval decided it. */
  readonly reason: CannotTellReason | null;
  /** From 5 up to 8 effective groups, on a better, worse or plain cannot tell. */
  readonly weak: boolean;
  readonly expected: number;
  readonly paired: number;
  readonly sizes: GroupSizes;
  readonly effectiveGroups: number;
  readonly interval: Interval | null;
  /** The interval with every unknown counted against the decision, when it was checked. */
  readonly againstUnknowns: Interval | null;
}

function outcome(interval: Interval, improveBy: number, regressBy: number): Outcome {
  if (interval.low > improveBy) {
    return "better";
  }
  if (interval.high < -regressBy) {
    return "worse";
  }
  return "cannot tell";
}

/**
 * The decision for one claim. The first rule that applies wins: interim, incomplete, too few
 * cases, too many unknown verdicts, then better, worse or cannot tell, with the weak mark
 * added last. The missing share and the group-size rules compare whole numbers, such as N^2
 * against 5 times the sum of n^2, so a boundary such as exactly 5 effective groups or exactly
 * 10% missing is never moved by rounding.
 */
export function decide(input: DecisionInput): Decision {
  const families = familyDifferences(input.slots);
  const sizes = groupSizes(families);
  const interval = clusterInterval(families);
  const base = {
    reason: null,
    weak: false,
    expected: input.expected,
    paired: input.slots.length,
    sizes,
    effectiveGroups: effectiveGroups(sizes),
    interval,
    againstUnknowns: null,
  };
  const cannotTell = (reason: CannotTellReason): Decision => ({
    ...base,
    result: "cannot tell",
    reason,
  });
  if (!input.finished) {
    return { ...base, result: "interim" };
  }
  const missing = input.expected - input.slots.length;
  if (100 * missing > MAX_MISSING_PERCENT * input.expected) {
    return cannotTell("incomplete");
  }
  const squared = sizes.families * sizes.families;
  if (interval === null || squared < MIN_EFFECTIVE_GROUPS * sizes.sumOfSquares) {
    return cannotTell("too few cases");
  }
  if (
    input.slots.every((slot) => slot.left.yes + slot.left.no + slot.right.yes + slot.right.no === 0)
  ) {
    return cannotTell("too many unknown verdicts");
  }
  const result = outcome(interval, input.improveBy, input.regressBy);
  let againstUnknowns: Interval | null = null;
  if (result !== "cannot tell") {
    // Against "better", an unknown on the left is a no and on the right a yes. Against
    // "worse", the other way round.
    const against = result === "better" ? { left: 0, right: 1 } : { left: 1, right: 0 };
    againstUnknowns = clusterInterval(familyDifferences(input.slots, against));
    if (
      againstUnknowns === null ||
      outcome(againstUnknowns, input.improveBy, input.regressBy) !== result
    ) {
      return { ...cannotTell("too many unknown verdicts"), againstUnknowns };
    }
  }
  return {
    ...base,
    result,
    weak: squared <= WEAK_EFFECTIVE_GROUPS * sizes.sumOfSquares,
    againstUnknowns,
  };
}
