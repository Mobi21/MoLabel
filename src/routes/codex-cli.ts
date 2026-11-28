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
 * Reads `codex exec --json` output: JSON lines where the reply is the `item.completed` event
 * whose item type is `agent_message`, usage is on `turn.completed`, and a failed turn is
 * `turn.failed` with `error.message`. The `error` events before it are retries and are skipped.
 */
export function readCodex(stdout: string, seconds: number): Answer | null {
  const events = jsonLines(stdout);
  const turnFailed = events.find((event) => event.type === "turn.failed");
  if (turnFailed !== undefined) {
    const message = field(field(turnFailed, "error"), "message");
    return failed(typeof message === "string" ? message : "codex reported a failed turn", seconds);
  }
  const messages = events
    .filter((event) => event.type === "item.completed")
    .map((event) => field(event, "item"))
    .filter((item) => field(item, "type") === "agent_message");
  const last = messages.at(-1);
  if (last === undefined || typeof field(last, "text") !== "string") {
    return null;
  }
  const usage = field(
    events.findLast((event) => event.type === "turn.completed"),
    "usage",
  );
  return {
    ok: true,
    text: field(last, "text") as string,
    usage: {
      inputTokens: numberOrNull(field(usage, "input_tokens")),
      outputTokens: numberOrNull(field(usage, "output_tokens")),
      costUsd: null,
    },
    seconds,
  };
}

/** The login state from `codex login status`, which prints "Logged in using ..." or "Not logged in". */
export function codexLogin(
  code: number | null,
  text: string,
): { login: Login; detail: string | null } {
  // Warnings can come first, so each line is looked at.
  const lines = text.split(/\r?\n/).map((part) => part.trim());
  if (lines.some((part) => /^not logged in/i.test(part))) {
    return { login: "not logged in", detail: "run codex login" };
  }
  const line = lines.find((part) => /^logged in/i.test(part));
  if (code === 0 && line !== undefined) {
    const how = line.replace(/^logged in\s*/i, "").trim();
    return { login: "logged in", detail: how === "" ? null : how };
  }
  return { login: "unknown", detail: "codex login status gave no login state" };
}

export function codexRoute(settings: RouteSettings, env: NodeJS.ProcessEnv = process.env): Route {
  return {
    settings,
    detect: () =>
      detectCli("codex", settings, env, async (program) => {
        const { ended } = await runModelCli([...program.argv, "login", "status"], {
          timeoutMs: QUICK_TIMEOUT_MS,
        });
        // codex prints the status on stderr in some versions and on stdout in others.
        return codexLogin(ended.code, `${ended.stdout}\n${ended.stderr}`.trim());
      }),
    async ask(prompt: string, options: AskOptions): Promise<Answer> {
      const program = programOf("codex", settings.command, env);
      if (!program.ok) {
        return { ok: false, kind: "error", message: program.detail, seconds: 0 };
      }
      const model = settings.model === null ? [] : ["-m", settings.model];
      const { ended, seconds } = await runModelCli(
        [...program.argv, "exec", "--skip-git-repo-check", "--json", ...model, "-"],
        { ...options, input: prompt },
      );
      return (
        cutAnswer(ended, seconds, options.timeoutMs) ??
        readCodex(ended.stdout, seconds) ??
        (ended.code === 0
          ? { ok: false, kind: "malformed", message: "codex printed no agent message", seconds }
          : failed(exitMessage(ended), seconds))
      );
    },
    limits: async () => UNKNOWN,
  };
}
