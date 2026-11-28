import { cutAnswer, detectCli, exitMessage, failed, QUICK_TIMEOUT_MS } from "./cli-common.ts";
import { field, jsonLines, numberOrNull, programOf, runModelCli } from "./program.ts";
import {
  type Answer,
  type AskOptions,
  type Login,
  type Route,
  type RouteSettings,
  UNKNOWN,
} from "./types.ts";

/**
 * Reads `claude -p --output-format json` output: one JSON object with `result`, `is_error`,
 * `usage` and `total_cost_usd`. A failure, such as not being logged in, has `is_error` true and
 * the reason in `result`.
 */
export function readClaude(stdout: string, seconds: number): Answer | null {
  const reply = jsonLines(stdout).findLast((event) => event.type === "result");
  if (reply === undefined) {
    return null;
  }
  const result = reply.result;
  if (reply.is_error === true) {
    return failed(
      typeof result === "string" && result !== "" ? result : "claude reported an error",
      seconds,
    );
  }
  if (typeof result !== "string") {
    return null;
  }
  const usage = reply.usage;
  const input = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
    .map((key) => numberOrNull(field(usage, key)))
    .filter((value) => value !== null);
  return {
    ok: true,
    text: result,
    usage: {
      inputTokens: input.length === 0 ? null : input.reduce((sum, value) => sum + value, 0),
      outputTokens: numberOrNull(field(usage, "output_tokens")),
      costUsd: numberOrNull(reply.total_cost_usd),
    },
    seconds,
  };
}

/** The login state from `claude auth status`, reading only `loggedIn` and `authMethod`. */
export function claudeLogin(stdout: string): { login: Login; detail: string | null } {
  const status = jsonLines(stdout.replace(/\r?\n/g, " "))[0];
  if (status === undefined || typeof status.loggedIn !== "boolean") {
    return { login: "unknown", detail: "claude auth status printed no login state" };
  }
  const method = typeof status.authMethod === "string" ? status.authMethod : null;
  return status.loggedIn
    ? { login: "logged in", detail: method === null ? null : `by ${method}` }
    : { login: "not logged in", detail: "run claude and log in" };
}

export function claudeRoute(settings: RouteSettings, env: NodeJS.ProcessEnv = process.env): Route {
  return {
    settings,
    detect: () =>
      detectCli("claude", settings, env, async (program) => {
        const { ended } = await runModelCli([...program.argv, "auth", "status"], {
          timeoutMs: QUICK_TIMEOUT_MS,
        });
        return claudeLogin(ended.stdout);
      }),
    async ask(prompt: string, options: AskOptions): Promise<Answer> {
      const program = programOf("claude", settings.command, env);
      if (!program.ok) {
        return { ok: false, kind: "error", message: program.detail, seconds: 0 };
      }
      const model = settings.model === null ? [] : ["--model", settings.model];
      const { ended, seconds } = await runModelCli(
        [...program.argv, "-p", "--output-format", "json", ...model],
        { ...options, input: prompt },
      );
      return (
        cutAnswer(ended, seconds, options.timeoutMs) ??
        readClaude(ended.stdout, seconds) ??
        (ended.code === 0
          ? { ok: false, kind: "malformed", message: "claude printed no result", seconds }
          : failed(exitMessage(ended), seconds))
      );
    },
    limits: async () => UNKNOWN,
  };
}
