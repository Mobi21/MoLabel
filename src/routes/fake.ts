import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { field, numberOrNull } from "./program.ts";
import {
  type Answer,
  type AskOptions,
  type Route,
  type RouteSettings,
  UNKNOWN,
  type Usage,
} from "./types.ts";

/**
 * One scripted reply. The first reply whose `when` is part of the prompt, or that has no
 * `when`, is given. Each holds exactly one of `text` (a normal reply), `malformed` (output the
 * route cannot read), `error`, `limit` (a usage limit) or `hang` (no reply until the timeout).
 */
export type FakeReply = { readonly when: string | null } & (
  | { readonly kind: "text"; readonly text: string; readonly usage: Usage }
  | { readonly kind: "malformed" | "error" | "limit"; readonly message: string }
  | { readonly kind: "hang" }
);

const KINDS = ["text", "malformed", "error", "limit", "hang"] as const;

/** Reads a fake route's script: `{"replies": [...]}`. Throws with the reason when it is wrong. */
export function parseFakeScript(text: string): FakeReply[] {
  const script: unknown = JSON.parse(text);
  const replies = field(script, "replies");
  if (!Array.isArray(replies)) {
    throw new Error('a fake script is {"replies": [...]}');
  }
  return replies.map((reply, index): FakeReply => {
    const when = field(reply, "when");
    if (when !== undefined && typeof when !== "string") {
      throw new Error(`reply ${index + 1}: when must be text`);
    }
    const kinds = KINDS.filter((kind) => field(reply, kind) !== undefined);
    if (kinds.length !== 1) {
      throw new Error(`reply ${index + 1} must hold one of ${KINDS.join(", ")}`);
    }
    const kind = kinds[0] as (typeof KINDS)[number];
    const value = field(reply, kind);
    const base = { when: when ?? null };
    if (kind === "hang") {
      return { ...base, kind };
    }
    if (typeof value !== "string") {
      throw new Error(`reply ${index + 1}: ${kind} must be text`);
    }
    if (kind !== "text") {
      return { ...base, kind, message: value };
    }
    const usage = field(reply, "usage");
    return {
      ...base,
      kind,
      text: value,
      usage: {
        inputTokens: numberOrNull(field(usage, "inputTokens")),
        outputTokens: numberOrNull(field(usage, "outputTokens")),
        costUsd: numberOrNull(field(usage, "costUsd")),
      },
    };
  });
}

/** Waits until `ms` pass or `stop` is aborted. */
async function wait(ms: number, stop: AbortSignal | undefined): Promise<void> {
  try {
    await sleep(ms, undefined, stop === undefined ? {} : { signal: stop });
  } catch {}
}

/** A route that replays replies from a script file, so everything runs with no model and no cost. */
export function fakeRoute(settings: RouteSettings): Route {
  const script = settings.script;
  return {
    settings,
    detect: async () =>
      script !== null && existsSync(script)
        ? { installed: true, version: "fake", login: "not needed", detail: null }
        : { installed: false, detail: `no script file ${script ?? "named"}` },
    async ask(prompt: string, options: AskOptions): Promise<Answer> {
      const startedAt = performance.now();
      const seconds = () => (performance.now() - startedAt) / 1000;
      let replies: FakeReply[];
      try {
        replies = parseFakeScript(readFileSync(script ?? "", "utf8"));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          kind: "error",
          message: `fake script ${script}: ${message}`,
          seconds: 0,
        };
      }
      const reply = replies.find((entry) => entry.when === null || prompt.includes(entry.when));
      if (reply === undefined) {
        return {
          ok: false,
          kind: "error",
          message: "no scripted reply matches the prompt",
          seconds: 0,
        };
      }
      if (reply.kind === "hang") {
        await wait(options.timeoutMs, options.stop);
        return options.stop?.aborted
          ? { ok: false, kind: "error", message: "stopped", seconds: seconds() }
          : {
              ok: false,
              kind: "timeout",
              message: `no reply in ${options.timeoutMs / 1000} s`,
              seconds: seconds(),
            };
      }
      if (reply.kind === "text") {
        return { ok: true, text: reply.text, usage: reply.usage, seconds: seconds() };
      }
      return { ok: false, kind: reply.kind, message: reply.message, seconds: seconds() };
    },
    limits: async () => UNKNOWN,
  };
}
