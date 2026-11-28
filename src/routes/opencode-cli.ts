import { cutAnswer, detectCli, exitMessage, failed, QUICK_TIMEOUT_MS } from "./cli-common.ts";
import { field, jsonLines, numberOrNull, programOf, runModelCli } from "./program.ts";
import {
  type Answer,
  type AskOptions,
  failureKind,
  type Login,
  type Route,
  type RouteSettings,
  UNKNOWN,
} from "./types.ts";

/**
 * All the input the call sent: opencode counts cached input apart, under `cache.read` and
 * `cache.write`, so they are added, as claude's are.
 */
function inputTokens(tokens: unknown): number | null {
  const input = numberOrNull(field(tokens, "input"));
  if (input === null) {
    return null;
  }
  const cache = field(tokens, "cache");
  return (
    input + (numberOrNull(field(cache, "read")) ?? 0) + (numberOrNull(field(cache, "write")) ?? 0)
  );
}

/**
 * Reads `opencode run --format json` output: JSON lines whose `part.type` is "text" hold the
 * reply, the one whose `part.type` is "step-finish" holds `tokens` and `cost`, and an event of
 * type "error" holds `error.message`.
 */
export function readOpencode(stdout: string, seconds: number): Answer | null {
  const events = jsonLines(stdout);
  const error = events.find((event) => event.type === "error");
  if (error !== undefined) {
    const type = field(field(error, "error"), "type");
    const message = field(field(error, "error"), "message");
    const text = typeof message === "string" ? message : "opencode reported an error";
    // The error type, such as "provider.rate-limit", can name a limit the message does not.
    const kind = failureKind(
      `${typeof type === "string" ? type.replace(/[.-]/g, " ") : ""} ${text}`,
    );
    return { ok: false, kind, message: text, seconds };
  }
  const parts = events.map((event) => field(event, "part"));
  const texts = parts.filter((part) => field(part, "type") === "text");
  if (texts.length === 0) {
    return null;
  }
  const finish = parts.findLast((part) => field(part, "type") === "step-finish");
  const tokens = field(finish, "tokens");
  return {
    ok: true,
    text: texts.map((part) => String(field(part, "text") ?? "")).join(""),
    usage: {
      inputTokens: inputTokens(tokens),
      outputTokens: numberOrNull(field(tokens, "output")),
      costUsd: numberOrNull(field(finish, "cost")),
    },
    seconds,
  };
}

/**
 * Whether `opencode auth list --format json` lists a connection for the model's provider, the
 * part of the model before its first "/". It lists names and kinds of connection, not keys.
 */
export function opencodeLogin(
  stdout: string,
  model: string | null,
): { login: Login; detail: string | null } {
  if (model === null) {
    return { login: "unknown", detail: "no model named, so no provider to look for" };
  }
  const provider = model.split("/")[0];
  let list: unknown;
  try {
    list = JSON.parse(stdout);
  } catch {
    return { login: "unknown", detail: "opencode auth list printed no JSON" };
  }
  if (!Array.isArray(list)) {
    return { login: "unknown", detail: "opencode auth list printed no list" };
  }
  const entry = list.find((item) => field(item, "id") === provider);
  const connections = field(entry, "connections");
  return Array.isArray(connections) && connections.length > 0
    ? { login: "logged in", detail: null }
    : { login: "not logged in", detail: `opencode has no login for ${provider}` };
}

export function opencodeRoute(
  settings: RouteSettings,
  env: NodeJS.ProcessEnv = process.env,
): Route {
  return {
    settings,
    detect: () =>
      detectCli("opencode", settings, env, async (program) => {
        const { ended } = await runModelCli([...program.argv, "auth", "list", "--format", "json"], {
          timeoutMs: QUICK_TIMEOUT_MS,
        });
        return ended.code === 0
          ? opencodeLogin(ended.stdout, settings.model)
          : { login: "unknown", detail: "opencode auth list failed" };
      }),
    async ask(prompt: string, options: AskOptions): Promise<Answer> {
      const program = programOf("opencode", settings.command, env);
      if (!program.ok) {
        return { ok: false, kind: "error", message: program.detail, seconds: 0 };
      }
      const model = settings.model === null ? [] : ["-m", settings.model];
      // opencode waits for ever on an open input, so the prompt goes in and the input closes.
      const { ended, seconds } = await runModelCli(
        [...program.argv, "run", ...model, "--format", "json"],
        { ...options, input: prompt },
      );
      return (
        cutAnswer(ended, seconds, options.timeoutMs) ??
        readOpencode(ended.stdout, seconds) ??
        (ended.code === 0
          ? { ok: false, kind: "malformed", message: "opencode printed no reply text", seconds }
          : failed(exitMessage(ended), seconds))
      );
    },
    limits: async () => UNKNOWN,
  };
}
