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

/**
 * The sum of `values` by Neumaier's compensated summation. The rounding error of each addition
 * is carried and added back at the end, so the result is within about one rounding of the
 * exact sum however many values there are. A plain running sum of 18 copies of -0.1 is off in
 * its last place, which is enough to move a bound across a threshold of the same size.
 */
export function sumOf(values: Iterable<number>): number {
  let sum = 0;
  let carry = 0;
  for (const value of values) {
    const next = sum + value;
    carry += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + carry;
}

/** The mean over `items` grouped by each key in turn: the mean of the means of each group. */
function stepwiseMean<T>(
  items: readonly T[],
  keys: readonly ((item: T) => string)[],
  value: (item: T) => number,
): number {
  const [first, ...rest] = keys;
  if (first === undefined) {
    return sumOf(items.map(value)) / items.length;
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
  return sumOf([...groups.values()].map((group) => stepwiseMean(group, rest, value))) / groups.size;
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
  const members = new Map<string, number[]>();
  for (const family of families) {
    const group = members.get(family.group);
    if (group === undefined) {
      members.set(family.group, [family.difference]);
    } else {
      group.push(family.difference);
    }
  }
  const g = members.size;
  if (g < 2) {
    return null;
  }
  const groups = [...members.values()].map((differences) => ({
    n: differences.length,
    sum: sumOf(differences),
  }));
  const total = families.length;
  const estimate = sumOf(groups.map((group) => group.sum)) / total;
  const squares = sumOf(groups.map((group) => (group.sum - estimate * group.n) ** 2));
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

/** The polynomial with coefficients `c`, lowest power first, at x. */
function polynomial(c: readonly number[], x: number): number {
  return c.reduceRight((sum, coefficient) => sum * x + coefficient, 0);
}

/**
 * The p point of the standard normal distribution, for p from 0.5 to 1: Wichura's algorithm
 * AS 241 (PPND16, Applied Statistics 37, 1988), accurate to about 1e-16 relative.
 */
function normalQuantile(p: number): number {
  const q = p - 0.5;
  if (q <= 0.425) {
    const r = 0.180625 - q * q;
    return (
      (q *
        polynomial(
          [
            3.3871328727963665, 133.14166789178438, 1971.5909503065513, 13731.69376550946,
            45921.95393154987, 67265.7709270087, 33430.57558358813, 2509.0809287301227,
          ],
          r,
        )) /
      polynomial(
        [
          1, 42.31333070160091, 687.1870074920579, 5394.196021424751, 21213.794301586597,
          39307.89580009271, 28729.085735721943, 5226.495278852854,
        ],
        r,
      )
    );
  }
  const r = Math.sqrt(-Math.log(1 - p));
  if (r <= 5) {
    return (
      polynomial(
        [
          1.4234371107496835, 4.630337846156546, 5.769497221460691, 3.6478483247632045,
          1.2704582524523684, 0.2417807251774506, 0.022723844989269184, 0.0007745450142783414,
        ],
        r - 1.6,
      ) /
      polynomial(
        [
          1, 2.053191626637759, 1.6763848301838038, 0.6897673349851, 0.14810397642748008,
          0.015198666563616457, 0.0005475938084995345, 1.0507500716444169e-9,
        ],
        r - 1.6,
      )
    );
  }
  return (
    polynomial(
      [
        6.657904643501103, 5.463784911164114, 1.7848265399172913, 0.29656057182850487,
        0.026532189526576124, 0.0012426609473880784, 0.000027115555687434876, 2.0103343992922881e-7,
      ],
      r - 5,
    ) /
    polynomial(
      [
        1, 0.599832206555888, 0.1369298809227358, 0.014875361290850615, 0.0007868691311456133,
        0.000018463183175100548, 1.421511758316446e-7, 2.0442631033899397e-15,
      ],
      r - 5,
    )
  );
}

/**
 * Above this many degrees of freedom the t point comes from its expansion in powers of 1 / df
 * instead of bisection. Bisection loses digits there: x = df / (df + t^2) is so close to 1
 * that the incomplete beta function cancels, and at 1e8 degrees of freedom it is off by 2e-8.
 * At 10,000 and above, bisection is still within 5e-13 and the expansion's first omitted term
 * is below 1e-17 for p up to 0.999.
 */
const EXPANSION_DF = 10_000;

/**
 * The p point of Student's t distribution with `df` degrees of freedom, for p from 0.5 to 1
 * and any df above 0, whole or not. Up to `EXPANSION_DF` it inverts the distribution, written
 * through the incomplete beta function, by bisection, so it is exact to about 1e-12 relative
 * and uses no table. Above it, it uses the expansion of Hill (Algorithm 396, CACM 13, 1970)
 * in powers of 1 / df around the normal point, to four terms. Infinity when the point is
 * beyond 1e300, which happens only for df near 0.
 */
export function studentTQuantile(p: number, df: number): number {
  if (!(p >= 0.5 && p < 1) || !(df > 0)) {
    throw new RangeError(`studentTQuantile needs p in [0.5, 1) and df > 0, got ${p} and ${df}`);
  }
  const tail = 1 - p;
  if (tail === 0.5) {
    return 0;
  }
  if (df > EXPANSION_DF) {
    const z = normalQuantile(p);
    const z2 = z * z;
    const g1 = (z * (z2 + 1)) / 4;
    const g2 = (z * ((5 * z2 + 16) * z2 + 3)) / 96;
    const g3 = (z * (((3 * z2 + 19) * z2 + 17) * z2 - 15)) / 384;
    const g4 = (z * ((((79 * z2 + 776) * z2 + 1482) * z2 - 1920) * z2 - 945)) / 92160;
    return z + (g1 + (g2 + (g3 + g4 / df) / df) / df) / df;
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

/**
 * How far past a threshold a bound must be, as a share, before it decides. Every value here is
 * a share from -1 to 1. With compensated sums, a bound computed by `clusterInterval` is within
 * a few dozen roundings of 2^-53 of the exact one, below 1e-14, once t is at most 2.78, as it is
 * with 5 or more effective groups. 1e-9 is 10^5 times that, so roundoff never decides, and it is
 * one verdict in a billion slots, so no real effect is lost. It always errs toward "cannot tell":
 * "better" needs the lower bound above `improve_by` by more than this, "worse" the upper bound
 * below minus `regress_by` by more than this.
 */
export const THRESHOLD_TOLERANCE = 1e-9;

export type Outcome = "better" | "worse" | "cannot tell";
export type CannotTellReason = "incomplete" | "too few cases" | "too many unknown verdicts";

/** An estimate and its 95% interval. */
export interface Bounds {
  readonly estimate: number;
  readonly low: number;
  readonly high: number;
}

/**
 * What the paired slots of one comparison show, before any claim's settings are applied. It is
 * what a `decision` record stores, so every claim that reads the same comparison on the same
 * plan decides from the same evidence with its own settings.
 */
export interface Evidence {
  /** The comparison's expected slots in the saved plan. */
  readonly expected: number;
  /** The slots that have a verdict on both variants. */
  readonly paired: number;
  readonly sizes: GroupSizes;
  /** Whether every verdict on both sides is unknown. */
  readonly allUnknown: boolean;
  /** Unknowns as 0.5. Null with fewer than two groups, or when the interval is unbounded. */
  readonly interval: Bounds | null;
  /** Unknowns counted against "better": a no on the left and a yes on the right. */
  readonly againstBetter: Bounds | null;
  /** Unknowns counted against "worse": a yes on the left and a no on the right. */
  readonly againstWorse: Bounds | null;
}

function bounds(slots: readonly PairedSlot[], unknownAs: UnknownAs): Bounds | null {
  const interval = clusterInterval(familyDifferences(slots, unknownAs));
  // An unbounded interval, from t at a degree of freedom near 0, only arises below 5
  // effective groups, and JSON cannot store it.
  if (interval === null || !Number.isFinite(interval.low) || !Number.isFinite(interval.high)) {
    return null;
  }
  return { estimate: interval.estimate, low: interval.low, high: interval.high };
}

/** The evidence of one comparison: `slots` paired out of `expected`. */
export function gatherEvidence(expected: number, slots: readonly PairedSlot[]): Evidence {
  return {
    expected,
    paired: slots.length,
    sizes: groupSizes(familyDifferences(slots)),
    allUnknown: slots.every(
      (slot) => slot.left.yes + slot.left.no + slot.right.yes + slot.right.no === 0,
    ),
    interval: bounds(slots, UNKNOWN_AS_HALF),
    againstBetter: bounds(slots, { left: 0, right: 1 }),
    againstWorse: bounds(slots, { left: 1, right: 0 }),
  };
}

export interface Settings {
  /** Whether every trial of the plan has run and every finished trial is graded. */
  readonly finished: boolean;
  /** How much better counts as an improvement, as a share. */
  readonly improveBy: number;
  /** How much worse counts as a regression, as a share. */
  readonly regressBy: number;
}

export interface DecisionInput extends Settings {
  /** The claim's expected slots in the saved plan. */
  readonly expected: number;
  /** The slots that have a verdict on both variants. */
  readonly slots: readonly PairedSlot[];
}

export interface Decision extends Evidence {
  /** Interim never says better or worse. */
  readonly result: "interim" | Outcome;
  /** Set only on "cannot tell" when a rule before the interval decided it. */
  readonly reason: CannotTellReason | null;
  /** From 5 up to 8 effective groups, on a better, worse or plain cannot tell. */
  readonly weak: boolean;
  readonly effectiveGroups: number;
  /** The interval with every unknown counted against the decision, when it was checked. */
  readonly againstUnknowns: Bounds | null;
}

function outcome(interval: Bounds, improveBy: number, regressBy: number): Outcome {
  if (interval.low > improveBy + THRESHOLD_TOLERANCE) {
    return "better";
  }
  if (interval.high < -regressBy - THRESHOLD_TOLERANCE) {
    return "worse";
  }
  return "cannot tell";
}

/**
 * One claim's decision from the evidence of its comparison. The first rule that applies wins:
 * interim, incomplete, too few cases, too many unknown verdicts, then better, worse or cannot
 * tell, with the weak mark added last. The missing share and the group-size rules compare
 * whole numbers, such as N^2 against 5 times the sum of n^2, so a boundary such as exactly 5
 * effective groups or exactly 10% missing is never moved by rounding.
 */
export function decideFrom(evidence: Evidence, settings: Settings): Decision {
  const { sizes, interval } = evidence;
  const base = {
    ...evidence,
    reason: null,
    weak: false,
    effectiveGroups: effectiveGroups(sizes),
    againstUnknowns: null,
  };
  const cannotTell = (reason: CannotTellReason): Decision => ({
    ...base,
    result: "cannot tell",
    reason,
  });
  if (!settings.finished) {
    return { ...base, result: "interim" };
  }
  const missing = evidence.expected - evidence.paired;
  if (100 * missing > MAX_MISSING_PERCENT * evidence.expected) {
    return cannotTell("incomplete");
  }
  const squared = sizes.families * sizes.families;
  if (interval === null || squared < MIN_EFFECTIVE_GROUPS * sizes.sumOfSquares) {
    return cannotTell("too few cases");
  }
  if (evidence.allUnknown) {
    return cannotTell("too many unknown verdicts");
  }
  const result = outcome(interval, settings.improveBy, settings.regressBy);
  if (result === "cannot tell") {
    return { ...base, result, weak: squared <= WEAK_EFFECTIVE_GROUPS * sizes.sumOfSquares };
  }
  const againstUnknowns = result === "better" ? evidence.againstBetter : evidence.againstWorse;
  if (
    againstUnknowns === null ||
    outcome(againstUnknowns, settings.improveBy, settings.regressBy) !== result
  ) {
    return { ...cannotTell("too many unknown verdicts"), againstUnknowns };
  }
  return {
    ...base,
    result,
    weak: squared <= WEAK_EFFECTIVE_GROUPS * sizes.sumOfSquares,
    againstUnknowns,
  };
}

/** The decision for one claim, from its paired slots. */
export function decide(input: DecisionInput): Decision {
  return decideFrom(gatherEvidence(input.expected, input.slots), input);
}

/** The normal quantile for a two-sided 95% interval. */
const Z_95 = 1.959963984540054;

/**
 * The 95% Wilson score interval for `successes` out of `trials`, as shares. It stays inside 0
 * to 1 and is sound at 0 of n and n of n, where the plain normal interval collapses. Null for
 * no trials.
 */
export function wilson(successes: number, trials: number, z = Z_95): Bounds | null {
  if (trials === 0) {
    return null;
  }
  const share = successes / trials;
  const z2 = z * z;
  const centre = (share + z2 / (2 * trials)) / (1 + z2 / trials);
  const half =
    (z / (1 + z2 / trials)) *
    Math.sqrt((share * (1 - share)) / trials + z2 / (4 * trials * trials));
  // At 0 of n and n of n the bound is exactly 0 or 1; rounding would leave it a hair inside.
  return {
    estimate: share,
    low: successes === 0 ? 0 : Math.max(0, centre - half),
    high: successes === trials ? 1 : Math.min(1, centre + half),
  };
}

/** One slot's two sides from its parts, and how many parts were paired. */
export interface PairedParts {
  readonly left: SideCounts;
  readonly right: SideCounts;
  readonly parts: number;
}

/**
 * Pairs a slot's parts by id across the two variants and averages each side over the pairs. A
 * part on one side only, or one the check does not apply to on either side (left out of the
 * maps by the caller), is left out of both. Each side is the mean of its parts' counts, so it
 * sums to 1 like a whole-output slot and an unknown part weighs as its share of the slot. Null
 * when no part pairs, so the slot is left out as "does not apply".
 */
export function pairParts(
  left: ReadonlyMap<string, SideCounts>,
  right: ReadonlyMap<string, SideCounts>,
): PairedParts | null {
  const ids = [...left.keys()].filter((id) => right.has(id));
  if (ids.length === 0) {
    return null;
  }
  const mean = (side: ReadonlyMap<string, SideCounts>): SideCounts => {
    const counts = ids.map((id) => side.get(id) as SideCounts);
    return {
      yes: sumOf(counts.map((entry) => entry.yes)) / ids.length,
      no: sumOf(counts.map((entry) => entry.no)) / ids.length,
      unknown: sumOf(counts.map((entry) => entry.unknown)) / ids.length,
    };
  };
  return { left: mean(left), right: mean(right), parts: ids.length };
}
