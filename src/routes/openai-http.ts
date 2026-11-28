import { field, numberOrNull } from "./program.ts";
import {
  type Answer,
  type AskOptions,
  type Detected,
  type Route,
  type RouteSettings,
  UNKNOWN,
} from "./types.ts";

/** How long `detect` waits for the endpoint's model list. */
const DETECT_TIMEOUT_MS = 3_000;
const BODY_SNIPPET = 300;

/** Removes the key from text that could echo it, such as an error body. */
function scrub(text: string, key: string | null): string {
  return key === null || key === "" ? text : text.split(key).join("***");
}

function reasonOf(error: unknown): string {
  const cause = field(error, "cause");
  const code = field(cause, "code");
  if (typeof code === "string") {
    return code;
  }
  return error instanceof Error ? error.message : String(error);
}

/** The headers of a rate limit, as text, or null when the endpoint sends none. */
export function rateLimitText(headers: Headers): string | null {
  const parts = [
    ["requests", headers.get("x-ratelimit-remaining-requests")],
    ["tokens", headers.get("x-ratelimit-remaining-tokens")],
  ].filter((pair): pair is [string, string] => pair[1] !== null);
  return parts.length === 0 ? null : parts.map(([what, left]) => `${left} ${what} left`).join(", ");
}

/**
 * A route to any OpenAI-compatible chat completions endpoint, such as Ollama at
 * http://localhost:11434/v1. The key is read from the environment variable `keyEnv` names.
 */
export function openaiHttpRoute(
  settings: RouteSettings,
  env: NodeJS.ProcessEnv = process.env,
): Route {
  const base = (settings.url ?? "").replace(/\/+$/, "");
  const key = settings.keyEnv === null ? null : (env[settings.keyEnv] ?? null);
  let lastLimit: string | null = null;
  const headers = (): Record<string, string> => ({
    "content-type": "application/json",
    ...(key === null || key === "" ? {} : { authorization: `Bearer ${key}` }),
  });
  const servedModels = async (signal: AbortSignal): Promise<string[]> => {
    try {
      const response = await fetch(`${base}/models`, { headers: headers(), signal });
      const data = field(await response.json(), "data");
      return Array.isArray(data)
        ? data
            .map((model) => field(model, "id"))
            .filter((id): id is string => typeof id === "string")
        : [];
    } catch {
      return [];
    }
  };
  return {
    settings,
    async detect(): Promise<Detected> {
      let response: Response;
      try {
        response = await fetch(`${base}/models`, {
          headers: headers(),
          signal: AbortSignal.timeout(DETECT_TIMEOUT_MS),
        });
      } catch (error) {
        return { installed: false, detail: `nothing answers at ${base}: ${reasonOf(error)}` };
      }
      await response.body?.cancel();
      if (settings.keyEnv !== null && (key === null || key === "")) {
        return {
          installed: true,
          version: null,
          login: "not logged in",
          detail: `${settings.keyEnv} is not set`,
        };
      }
      if (response.status === 401 || response.status === 403) {
        return {
          installed: true,
          version: null,
          login: "not logged in",
          detail: `the endpoint refused the key (HTTP ${response.status})`,
        };
      }
      const login = settings.keyEnv === null ? "not needed" : "logged in";
      return { installed: true, version: null, login, detail: null };
    },
    async ask(prompt: string, options: AskOptions): Promise<Answer> {
      const startedAt = performance.now();
      const seconds = () => (performance.now() - startedAt) / 1000;
      const timeout = AbortSignal.timeout(options.timeoutMs);
      const signal =
        options.stop === undefined ? timeout : AbortSignal.any([timeout, options.stop]);
      if (settings.model === null) {
        const served = await servedModels(signal);
        const list =
          served.length === 0
            ? ""
            : `; it serves ${served.slice(0, 3).join(", ")}${served.length > 3 ? ` and ${served.length - 3} more` : ""}`;
        return {
          ok: false,
          kind: "error",
          message: `no model named; set model in [routes.${settings.name}]${list}`,
          seconds: seconds(),
        };
      }
      try {
        const response = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({
            ...(settings.model === null ? {} : { model: settings.model }),
            messages: [{ role: "user", content: prompt }],
          }),
          signal,
        });
        lastLimit = rateLimitText(response.headers) ?? lastLimit;
        const body = await response.text();
        if (!response.ok) {
          const kind =
            response.status === 429
              ? "limit"
              : response.status === 401 || response.status === 403
                ? "logged-out"
                : "error";
          const snippet = scrub(body.slice(0, BODY_SNIPPET), key).trim();
          return {
            ok: false,
            kind,
            message: `HTTP ${response.status}${snippet === "" ? "" : `: ${snippet}`}`,
            seconds: seconds(),
          };
        }
        let reply: unknown;
        try {
          reply = JSON.parse(body);
        } catch {
          return {
            ok: false,
            kind: "malformed",
            message: "the endpoint did not reply with JSON",
            seconds: seconds(),
          };
        }
        const choices = field(reply, "choices");
        const content = field(
          field(Array.isArray(choices) ? choices[0] : undefined, "message"),
          "content",
        );
        if (typeof content !== "string") {
          return {
            ok: false,
            kind: "malformed",
            message: "the reply has no choices[0].message.content",
            seconds: seconds(),
          };
        }
        const usage = field(reply, "usage");
        return {
          ok: true,
          text: content,
          usage: {
            inputTokens: numberOrNull(field(usage, "prompt_tokens")),
            outputTokens: numberOrNull(field(usage, "completion_tokens")),
            costUsd: null,
          },
          seconds: seconds(),
        };
      } catch (error) {
        if (timeout.aborted) {
          return {
            ok: false,
            kind: "timeout",
            message: `no reply in ${options.timeoutMs / 1000} s`,
            seconds: seconds(),
          };
        }
        if (options.stop?.aborted) {
          return { ok: false, kind: "error", message: "stopped", seconds: seconds() };
        }
        return {
          ok: false,
          kind: "error",
          message: scrub(`could not reach ${base}: ${reasonOf(error)}`, key),
          seconds: seconds(),
        };
      }
    },
    limits: async () => lastLimit ?? UNKNOWN,
  };
}
