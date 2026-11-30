import { type Config, PRACTICE } from "./config.ts";
import type { DoctorResult } from "./doctor.ts";
import { isJudge, judgeStatus, UNCHECKED } from "./judge.ts";
import { type ClaimDecision, claimHeadline, openedText, type Report } from "./report.ts";
import type { Store } from "./store.ts";

/**
 * What can stand between a project and a final decision, in the order to resolve them. The
 * names are stable: an agent may branch on them.
 */
export type BlockerKind =
  | "no-config"
  | "config-error"
  | "no-checks"
  | "no-claims"
  | "route-unchecked"
  | "route-not-ready"
  | "judge-no-known"
  | "judge-unchecked"
  | "judge-failed"
  | "tree-changed"
  | "trials-to-run"
  | "trials-to-retry"
  | "plan-not-saved"
  | "usage-limit"
  | "to-grade"
  | "to-import"
  | "needs-person";

export interface Blocker {
  readonly kind: BlockerKind;
  /** One line for a person or an agent. */
  readonly message: string;
  /** The command that resolves it, as an argument list, or null when the fix is an edit. */
  readonly next: readonly string[] | null;
}

export interface Status {
  /** Bumped when the shape changes. */
  readonly v: 1;
  /** True when nothing blocks: each claim's result is final. */
  readonly final: boolean;
  readonly blockers: readonly Blocker[];
  /** Facts that do not block a decision, such as trials out of attempts. */
  readonly notes: readonly string[];
  /** Each claim's result line, as `molabel report` gives it. Empty when the config is unread. */
  readonly claims: readonly { readonly name: string; readonly line: string }[];
}

/** The usage limit the last `grade` stopped at, kept in the store folder until a grade ends. */
export interface LimitMark {
  readonly check: string;
  readonly message: string;
  readonly at: string;
}

const MOLABEL = "molabel";

/** The status of a config that could not be read. */
export function configStatus(missing: boolean, message: string): Status {
  return {
    v: 1,
    final: false,
    blockers: [
      missing
        ? {
            kind: "no-config",
            message:
              "There is no molabel.toml. Write one with run, cases, stages, a variant, a check and a claim.",
            next: null,
          }
        : { kind: "config-error", message: `Fix molabel.toml: ${message}`, next: null },
    ],
    notes: [],
    claims: [],
  };
}

export interface StatusInput {
  readonly config: Config;
  readonly store: Store | null;
  readonly report: Report;
  /** Doctor's cached result for this project's routes, or null when it has none. */
  readonly doctor: DoctorResult | null;
  readonly limit: LimitMark | null;
  /** Whether the working tree is hashed, so a changed tree can be told from new trials. */
  readonly hashed: boolean;
}

/**
 * Variants whose trials are stored under the same name but another key, which in a hashed
 * repository means the working tree changed since they ran.
 */
function changedVariants(config: Config, store: Store | null): string[] {
  if (store === null) {
    return [];
  }
  const current = new Set(config.variants.map((variant) => variant.key));
  const names = new Set(config.variants.map((variant) => variant.name));
  const cases = new Set(config.cases.map((entry) => entry.key));
  const ran = new Set(
    store
      .list("trial")
      .filter((entry) => cases.has(entry.record.case))
      .map((entry) => entry.record.variant),
  );
  const changed = new Set<string>();
  for (const entry of store.list("variant")) {
    const { name } = entry.record;
    if (names.has(name) && !current.has(entry.key) && ran.has(entry.key)) {
      changed.add(name);
    }
  }
  return config.variants.map((variant) => variant.name).filter((name) => changed.has(name));
}

/**
 * Everything that stands between the project and a final decision, read without a lock and
 * without asking any model. The only step for a person is reviewing a person check, which
 * is listed only when one exists and people is not "none".
 */
export function projectStatus(input: StatusInput): Status {
  const { config, store, report, doctor, limit } = input;
  const blockers: Blocker[] = [];
  const notes: string[] = [];
  if (config.checks.length === 0) {
    blockers.push({
      kind: "no-checks",
      message: "No checks are declared. Add a [checks.<name>] table to molabel.toml.",
      next: null,
    });
  }
  if (config.claims.length === 0) {
    blockers.push({
      kind: "no-claims",
      message:
        "No claims are declared. Add a [claims.<name>] table with text, measure, left and right to molabel.toml.",
      next: null,
    });
  }

  // A judge whose check applies to no planned case needs no route and no check.
  const needed = new Set(
    report.checks.filter((entry) => entry.judge?.needed === true).map((entry) => entry.name),
  );
  const judges = config.checks.filter(isJudge).filter((check) => needed.has(check.name));
  const routeNames = [...new Set(judges.map((check) => check.test.route.name))];
  for (const name of routeNames) {
    const row = doctor?.rows.find((entry) => entry.name === name);
    if (row === undefined) {
      blockers.push({
        kind: "route-unchecked",
        message: `Route ${name}, which a judge asks, has not been checked.`,
        next: [MOLABEL, "doctor"],
      });
    } else if (row.status !== "ready") {
      blockers.push({
        kind: "route-not-ready",
        message: `Route ${name} is ${row.status}${row.detail === null ? "" : `: ${row.detail}`}. Fix it, then check again.`,
        next: [MOLABEL, "doctor", "--fresh"],
      });
    }
  }
  for (const check of judges) {
    const status = judgeStatus(check, store, config.split);
    if (check.test.known === null) {
      blockers.push({
        kind: "judge-no-known",
        message: `The judge of check ${check.name} has no known-answer items. Set known in [checks.${check.name}] to a file of items.`,
        next: null,
      });
    } else if (status.state === "not checked" && status.reason !== UNCHECKED) {
      // The known-answer file could not be read.
      blockers.push({
        kind: "judge-no-known",
        message: `The known-answer items of check ${check.name} cannot be read: ${status.reason}.`,
        next: null,
      });
    } else if (status.state === "not checked") {
      blockers.push({
        kind: "judge-unchecked",
        message: `The judge of check ${check.name} has not passed its check yet, so its verdicts do not count.`,
        next: [MOLABEL, "calibrate"],
      });
    } else if (status.state === "failed") {
      const { yes, no } = status.record;
      blockers.push({
        kind: "judge-failed",
        message: `The judge of check ${check.name} failed its check (yes ${yes.right}/${yes.items}, no ${no.right}/${no.items} right). Change its route, model or question, then check it again.`,
        next: null,
      });
    }
  }

  const { trials } = report.unfinished;
  const counts = report.trialCounts;
  const changed = input.hashed ? changedVariants(config, store) : [];
  if (counts.toRun > 0 && changed.length > 0) {
    blockers.push({
      kind: "tree-changed",
      message: `The working tree changed since the trials of ${changed.join(", ")} ran, so ${counts.toRun} trials run again.`,
      next: [MOLABEL, "run", "--go"],
    });
  } else if (counts.toRun > 0) {
    blockers.push({
      kind: "trials-to-run",
      message: `${counts.toRun} trials have not run.`,
      next: [MOLABEL, "run", "--go"],
    });
  }
  if (counts.toRetry > 0) {
    blockers.push({
      kind: "trials-to-retry",
      message: `${counts.toRetry} trials failed and can be tried again.`,
      next: [MOLABEL, "run", "--go"],
    });
  }
  if (trials === 0 && !report.planSaved) {
    blockers.push({
      kind: "plan-not-saved",
      message: "Every trial is stored, but no run has saved this plan yet.",
      next: [MOLABEL, "run", "--go"],
    });
  }
  if (counts.exhausted > 0) {
    notes.push(
      `${counts.exhausted} trials used all their attempts. Their slots stay missing, which can make a claim "cannot tell: incomplete".`,
    );
  }
  const ungraded = report.unfinished.ungraded;
  if (ungraded > 0 && limit !== null) {
    blockers.push({
      kind: "usage-limit",
      message: `Grading stopped at a usage limit on check ${limit.check} (${limit.message}). Once it resets, ${ungraded} slots are left to grade.`,
      next: [MOLABEL, "grade"],
    });
  } else if (ungraded > 0) {
    blockers.push({
      kind: "to-grade",
      message:
        report.unfinished.ungradedParts === undefined
          ? `${ungraded} slots have trials but no verdict.`
          : `${ungraded} slots have trials but no verdict, with ${report.unfinished.ungradedParts} parts to grade.`,
      next: [MOLABEL, "grade"],
    });
  }

  // grade never grades an imported trial, so its missing verdicts can come only from an import.
  for (const entry of report.unfinished.toImport ?? []) {
    blockers.push({
      kind: "to-import",
      message: `${entry.slots} slots of trials imported from ${entry.source} have no verdict, and only an import from ${entry.source} can give them: import a file with their rows.`,
      next: [MOLABEL, "import", `<file of ${entry.source} rows>`],
    });
  }

  // Only when a check is marked for a person and people is not "none". Ungraded slots come
  // first, so a person reviews outputs that code checks and judges have already seen.
  const forPerson = report.unfinished.forPerson;
  if (forPerson > 0) {
    blockers.push({
      kind: "needs-person",
      message: `${forPerson} slots of a person check need a person's answer. A person answers them in a local page.`,
      next: [MOLABEL, "review"],
    });
  }
  for (const check of config.checks) {
    if (check.test.type === "person" && config.people === "none") {
      notes.push(`Check ${check.name} is for a person and is skipped, because people = "none".`);
    }
  }

  for (const entry of report.imported ?? []) {
    notes.push(
      `${entry.trials} trials of ${entry.variant} were imported from ${entry.source}, graded there; MoLabel ran none of them.`,
    );
  }
  const claims = report.claims.list.map((claim) => ({
    name: claim.name,
    line: claimHeadline(claim, report),
  }));
  // A second judge gates nothing, so its check and its grading are notes, never blockers.
  for (const entry of report.secondJudges ?? []) {
    if (entry.usageLimit !== undefined)
      notes.push(
        `The second judge ${entry.second} paused at a usage limit: ${entry.usageLimit}. Run molabel grade to resume its sample.`,
      );
    if (entry.status !== null) {
      notes.push(
        `The second judge ${entry.second} of check ${entry.first} is not asked until it passes its check (${entry.status}); molabel calibrate checks it.`,
      );
    } else if (entry.pending > 0) {
      notes.push(
        `${entry.pending} sampled items still need an answer from one or both of ${entry.first} and ${entry.second}; molabel grade resumes grading.`,
      );
    }
  }
  for (const entry of report.sealed ?? []) {
    notes.push(`${openedText(entry)[0]?.toUpperCase()}${openedText(entry).slice(1)}.`);
  }
  // A command for another split names it. On a sealed split no command is given: opening it
  // again is a person's decision, never a step to follow.
  const split = report.split;
  const sealed = config.splits.get(split) === "sealed";
  const placed = blockers.map((blocker) =>
    split === PRACTICE || blocker.next === null
      ? blocker
      : sealed
        ? {
            ...blocker,
            message: `${blocker.message} Split ${split} is sealed, so no command is given: a person decides whether to open it again.`,
            next: null,
          }
        : blocker.next[1] === "doctor"
          ? blocker
          : { ...blocker, next: [...blocker.next, "--split", split] },
  );
  return { v: 1, final: placed.length === 0, blockers: placed, notes, claims };
}

/** `status` as lines: one per blocker with its command, or the final results. */
export function statusText(status: Status): string {
  const lines: string[] = [];
  if (status.final) {
    lines.push("Nothing blocks a decision. Each claim's result is final:");
    for (const claim of status.claims) {
      lines.push(`  ${claim.name}: ${claim.line}`);
    }
    lines.push("Next: molabel report");
  } else {
    lines.push(
      `${status.blockers.length === 1 ? "1 thing blocks" : `${status.blockers.length} things block`} a final decision, in the order to resolve them:`,
    );
    status.blockers.forEach((blocker, index) => {
      const next = blocker.next === null ? "edit molabel.toml" : blocker.next.join(" ");
      lines.push(`  ${index + 1}. ${blocker.message} Next: ${next}`);
    });
  }
  for (const note of status.notes) {
    lines.push(`Note: ${note}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Whether `gate` passes, and why each claim does or does not fail it. */
export interface GateResult {
  readonly passed: boolean;
  /** Each claim, its result line, and whether it fails the gate in the mode asked. */
  readonly claims: readonly {
    readonly name: string;
    readonly line: string;
    readonly fails: boolean;
  }[];
}

/** Whether one claim's decision fails the gate. */
export function gateFails(decision: ClaimDecision, strict: boolean): boolean {
  // Every slot left out as not applying is a final "cannot tell": the evaluation completed.
  if (decision.state === "nothing applies") {
    return false;
  }
  if (decision.state !== "decided") {
    return strict;
  }
  if (decision.result === "worse") {
    return strict || !decision.weak;
  }
  if (decision.result === "interim" || decision.reason === "incomplete") {
    return strict;
  }
  return false;
}

/**
 * The gate. By default a claim fails it only when its final result is "worse" and not weak.
 * With `strict`, a claim also fails when the evaluation did not complete for it: no saved
 * plan, refused, an unchecked judge, interim, "cannot tell: incomplete", or a weak "worse".
 * A final "cannot tell" for any other reason passes both.
 */
export function gate(report: Report, strict: boolean): GateResult {
  const claims = report.claims.list.map((claim) => {
    const fails = gateFails(claim.decision, strict);
    return { name: claim.name, line: claimHeadline(claim, report), fails };
  });
  const passed = claims.every((claim) => !claim.fails) && (!strict || claims.length > 0);
  return { passed, claims };
}
