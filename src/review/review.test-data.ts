import { request } from "node:http";
import { join } from "node:path";
import { runCli } from "../cli.ts";
import { loadConfig } from "../config.ts";
import { withProject } from "../project.test-data.ts";
import { Store } from "../store.ts";
import { type ReviewSession, startReview } from "./server.ts";

/** Names and settings no output contains, so finding them in a response means a leak. */
export const VARIANTS = ["variant-alpha-77", "variant-beta-88"];

/**
 * Six cases. Even cases give the same output on both variants, so one answer covers both.
 * Odd cases differ, and two carry script tags. Every output names SECRETWORD, which is masked.
 */
const AGENT = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const n = Number(readFileSync(process.env.MOLABEL_INPUT, "utf8"));
const side = JSON.parse(process.env.MOLABEL_SETTINGS).side;
const extra = n === 1 ? "<script>alert(1)</script>" : n === 3 ? "</script><b>bold</b>" : "";
const text = n % 2 === 0 ? "same answer " + n : "answer " + n + " from side " + side + extra;
writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), text + " SECRETWORD");
`;

export function reviewConfig(options: { people?: "none"; scale?: boolean } = {}): string {
  return [
    `run = ${JSON.stringify([process.execPath, "{project}/agent.mjs"])}`,
    'cases = "cases.jsonl"',
    'stages = ["answer"]',
    'mask = ["secretword"]',
    ...(options.people === "none" ? ['people = "none"'] : []),
    "",
    `[variants.${VARIANTS[0]}]`,
    'side = "L"',
    "",
    `[variants.${VARIANTS[1]}]`,
    'side = "R"',
    "",
    "[checks.fine]",
    'by = "person"',
    'stage = "answer"',
    'question = "Is this answer fine?"',
    ...(options.scale
      ? [
          "",
          "[checks.stars]",
          'by = "person"',
          'stage = "answer"',
          'question = "How good is it?"',
          'answer = "scale"',
          "min = 1",
          "max = 5",
        ]
      : []),
    "",
    "[claims.fine-holds]",
    'text = "the first variant is fine as often"',
    'measure = "fine"',
    `left = "${VARIANTS[0]}"`,
    `right = "${VARIANTS[1]}"`,
  ].join("\n");
}

export function reviewFiles(
  options: Parameters<typeof reviewConfig>[0] = {},
): Record<string, string> {
  return {
    "molabel.toml": reviewConfig(options),
    "cases.jsonl": Array.from({ length: 6 }, (_, index) =>
      JSON.stringify({
        id: `c${index}`,
        input: String(index),
        family: `f${index}`,
        group: `g${index}`,
      }),
    ).join("\n"),
    "agent.mjs": AGENT,
  };
}

export interface Raw {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** A request with full control of Host and Origin, which fetch does not give. */
export function raw(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: {
          host: `127.0.0.1:${port}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...options.headers,
        },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Runs the trials, starts a review session on the project, and closes it after `use`. */
export async function withReview<T>(
  options: Parameters<typeof reviewConfig>[0] & { seed?: number },
  use: (session: ReviewSession, directory: string, logs: string[]) => Promise<T>,
): Promise<T> {
  return withProject(reviewFiles(options), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const store = new Store(join(directory, ".molabel"));
    const logs: string[] = [];
    const session = await startReview({
      config: loadConfig(directory),
      store,
      reviewer: "tester",
      seed: options.seed ?? 42,
      log: (line) => logs.push(line),
    });
    try {
      return await use(session, directory, logs);
    } finally {
      await session.close();
      store.close();
    }
  });
}

/** The token header and the server's own Host, as the page sends them. */
export function asPage(session: ReviewSession): Record<string, string> {
  return { "x-molabel-token": session.token, origin: `http://127.0.0.1:${session.port}` };
}
