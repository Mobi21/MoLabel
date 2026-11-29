import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The modules the reference is made with: this checkout's, or a built copy of another. */
export interface Modules {
  readonly loadConfig: typeof import("./config.ts").loadConfig;
  readonly makePlan: typeof import("./plan.ts").makePlan;
  readonly grade: typeof import("./grade.ts").grade;
  readonly makeReport: typeof import("./report.ts").makeReport;
  readonly reportText: typeof import("./report.ts").reportText;
  readonly evaluationHash: typeof import("./records.ts").evaluationHash;
  readonly hashText: typeof import("./records.ts").hashText;
  readonly keyOf: typeof import("./records.ts").keyOf;
  readonly Store: typeof import("./store.ts").Store;
}

const FIXTURE = fileURLToPath(new URL("../fixtures/toy-agent", import.meta.url));

/** The toy agent's answer, without running it: careful adds, sloppy drops every carry. */
function answer(input: string, carry: boolean): string {
  const [a, b] = input.split("+").map((part) => Number(part.trim())) as [number, number];
  if (carry) {
    return String(a + b);
  }
  const digits = (n: number) => String(n).split("").reverse().map(Number);
  const x = digits(a);
  const y = digits(b);
  const out: number[] = [];
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    out.push(((x[i] ?? 0) + (y[i] ?? 0)) % 10);
  }
  return Number(out.reverse().join("")).toString();
}

/**
 * A store for the toy-agent fixture made without running anything, so it has no wall-clock
 * measurements and the same records every time: the run record, every trial with its outputs,
 * then a grade and a report that stores its looks. Gives the sorted keys of every record and
 * the report's text.
 */
export async function fixtureReference(
  modules: Modules,
): Promise<{ keys: string[]; report: string }> {
  const project = join(mkdtempSync(join(tmpdir(), "molabel-compat-")), "toy-agent");
  cpSync(FIXTURE, project, { recursive: true });
  try {
    const config = modules.loadConfig(project);
    const evaluation = modules.evaluationHash(config.evaluation);
    const plan = modules.makePlan(config, [], { heldOut: false, discarded: new Set() });
    const store = new modules.Store(join(project, ".molabel"));
    try {
      const contents: string[] = [];
      const records: import("./records.ts").AnyRecord[] = [
        ...config.cases.map((entry) => entry.record),
        ...config.variants.map((variant) => variant.record),
        ...config.claims.map((claim) => claim.record),
        plan.record,
        { v: 1, kind: "run", plan: plan.key, evaluation, claimsFile: config.claimsFile } as const,
      ];
      for (const variant of config.variants) {
        for (const entry of config.cases) {
          if (entry.record.heldOut) {
            continue;
          }
          const text = answer(entry.input, variant.name === "careful");
          const outputs = [text, JSON.stringify({ carries: 0 })].map(
            (content): import("./records.ts").OutputRecord => ({
              v: 1,
              kind: "output",
              content: modules.hashText(content),
              parent: null,
              locator: null,
            }),
          ) as [import("./records.ts").OutputRecord, import("./records.ts").OutputRecord];
          contents.push(text, JSON.stringify({ carries: 0 }));
          records.push(...outputs, {
            v: 1,
            kind: "trial",
            variant: variant.key,
            case: entry.key,
            n: 1,
            attempt: 1,
            status: "complete" as const,
            stages: [
              { name: "answer", output: modules.keyOf(outputs[0]) },
              { name: "usage", output: modules.keyOf(outputs[1]) },
            ],
            evaluation,
            reason: null,
          });
        }
      }
      store.commit({ contents, records });
      await modules.grade(config, project, store);
      const first = modules.makeReport(config, store, { heldOut: false });
      store.commit({ records: first.toRecord });
      const report = modules.reportText(
        modules.makeReport(config, store, { heldOut: false }),
        config,
      );
      const keys = store
        .all()
        .map((entry) => `${entry.record.kind} ${entry.key}`)
        .sort();
      return { keys, report };
    } finally {
      store.close();
    }
  } finally {
    rmSync(join(project, ".."), { recursive: true, force: true });
  }
}
