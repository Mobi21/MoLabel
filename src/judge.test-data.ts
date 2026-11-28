import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeRoute } from "./routes/fake.ts";
import type { Answer, Route, RouteSettings } from "./routes/types.ts";

/** A reply that gives every listed item the same answer. */
export function reply(answer: "yes" | "no", items = 1): string {
  return JSON.stringify({
    verdicts: Array.from({ length: items }, (_, index) => ({
      item: index + 1,
      answer,
      reason: `scripted ${answer}`,
    })),
  });
}

/**
 * A fake judge that answers known-answer items and trial outputs by a marker in the material:
 * "GOOD" is yes and "BAD" is no. Anything else gets `otherwise`.
 */
export function markerScript(otherwise: Record<string, unknown> = { error: "no rule" }) {
  return {
    replies: [
      {
        when: "GOOD",
        text: reply("yes"),
        usage: { inputTokens: 100, outputTokens: 5, costUsd: 0.001 },
      },
      {
        when: "BAD",
        text: reply("no"),
        usage: { inputTokens: 100, outputTokens: 5, costUsd: 0.001 },
      },
      otherwise,
    ],
  };
}

/** Five known-answer items of each answer, marked so the marker judge gets all right. */
export const KNOWN_TEXT = [
  ...Array.from({ length: 5 }, (_, index) => ({ output: `GOOD known ${index}`, answer: "yes" })),
  ...Array.from({ length: 5 }, (_, index) => ({ output: `BAD known ${index}`, answer: "no" })),
]
  .map((item) => JSON.stringify(item))
  .join("\n");

/** An agent that writes its case input as its answer, so the input decides the verdict. */
export const ECHO_AGENT = `
import { copyFileSync } from "node:fs";
import { join } from "node:path";
copyFileSync(process.env.MOLABEL_INPUT, join(process.env.MOLABEL_OUTPUT, "answer"));
`;

/** Cases whose input is the output the judge sees, in two groups of variants' worth. */
export function casesText(inputs: readonly string[]): string {
  return inputs
    .map((input, index) =>
      JSON.stringify({
        id: `c${index + 1}`,
        input,
        key: "k",
        family: `f${index}`,
        group: `g${index}`,
      }),
    )
    .join("\n");
}

export interface JudgeProject {
  readonly batch?: number;
  readonly question?: string;
  readonly people?: boolean;
  readonly variants?: readonly string[];
  readonly claim?: boolean;
}

/** molabel.toml for a project with one judged check through the fake route `judge`. */
export function judgeConfig(options: JudgeProject = {}): string {
  const variants = options.variants ?? ["only"];
  return [
    `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
    'cases = "cases.jsonl"',
    'stages = ["answer"]',
    "concurrency = 2",
    "timeout = 30",
    ...(options.people === false ? [] : ['people = "none"']),
    "",
    ...variants.flatMap((name, index) => [`[variants.${name}]`, `n = ${index}`, ""]),
    "[routes.judge]",
    'type = "fake"',
    'script = "judge.json"',
    "timeout = 2",
    "",
    "[checks.good]",
    'by = "judge"',
    'stage = "answer"',
    'route = "judge"',
    `question = ${JSON.stringify(options.question ?? "Is this output good?")}`,
    `batch = ${options.batch ?? 1}`,
    'known = "known.jsonl"',
    ...(options.claim
      ? [
          "",
          "[claims.holds]",
          'text = "the first variant is no worse"',
          'measure = "good"',
          `left = "${variants[0]}"`,
          `right = "${variants[1]}"`,
        ]
      : []),
  ].join("\n");
}

export function writeScript(directory: string, script: unknown): void {
  writeFileSync(join(directory, "judge.json"), JSON.stringify(script));
}

/** Routes that record every prompt and count calls, around the real route for the settings. */
export function recording(make: (settings: RouteSettings) => Route = fakeRoute) {
  const prompts: string[] = [];
  return {
    prompts,
    maker: (settings: RouteSettings): Route => {
      const route = make(settings);
      return {
        ...route,
        ask: (prompt, options) => {
          prompts.push(prompt);
          return route.ask(prompt, options);
        },
      };
    },
  };
}

/** A route that gives each answer in turn, for kinds the fake script cannot give. */
export function sequence(answers: readonly Answer[]) {
  let next = 0;
  return (settings: RouteSettings): Route => ({
    settings,
    detect: async () => ({ installed: true, version: null, login: "not needed", detail: null }),
    ask: async () => answers[Math.min(next++, answers.length - 1)] as Answer,
    limits: async () => "unknown",
  });
}
