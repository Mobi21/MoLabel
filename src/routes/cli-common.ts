import type { Ended } from "../runner.ts";
import { type Found, firstLine, programOf, runModelCli } from "./program.ts";
import {
  type Answer,
  type Detected,
  failureKind,
  type Login,
  type RouteSettings,
} from "./types.ts";

/** How long `--version` or a login status command may take. */
export const QUICK_TIMEOUT_MS = 15_000;

/** The answer for a CLI that did not end by itself or could not start, else null. */
export function cutAnswer(ended: Ended, seconds: number, timeoutMs: number): Answer | null {
  if (ended.startError !== null) {
    return {
      ok: false,
      kind: "error",
      message: `could not start: ${ended.startError.message}`,
      seconds,
    };
  }
  if (ended.cut === "timeout") {
    return { ok: false, kind: "timeout", message: `no reply in ${timeoutMs / 1000} s`, seconds };
  }
  if (ended.cut === "stopped") {
    return { ok: false, kind: "error", message: "stopped", seconds };
  }
  if (ended.cut === "overflow") {
    return { ok: false, kind: "malformed", message: "printed too much output", seconds };
  }
  return null;
}

/** A failed answer from a message, its kind read from the words. */
export function failed(message: string, seconds: number): Answer {
  return { ok: false, kind: failureKind(message), message, seconds };
}

/** The last line of stderr, or how the command exited. */
export function exitMessage(ended: Ended): string {
  const last = ended.stderr.trim().split(/\r?\n/).at(-1)?.trim();
  return last ? last : `exited with code ${ended.code}`;
}

/**
 * Finds a CLI route's program and runs `--version`, then `login` to learn the login state.
 * `login` runs the CLI's own status command; MoLabel never reads a login file.
 */
export async function detectCli(
  name: string,
  settings: RouteSettings,
  env: NodeJS.ProcessEnv,
  login: (program: Found & { ok: true }) => Promise<{ login: Login; detail: string | null }>,
): Promise<Detected> {
  const program = programOf(name, settings.command, env);
  if (!program.ok) {
    return { installed: false, detail: program.detail };
  }
  const { ended } = await runModelCli([...program.argv, "--version"], {
    timeoutMs: QUICK_TIMEOUT_MS,
  });
  if (ended.startError !== null) {
    return {
      installed: false,
      detail: `could not start ${program.path}: ${ended.startError.message}`,
    };
  }
  const version = ended.code === 0 ? firstLine(ended.stdout) : null;
  return { installed: true, version, ...(await login(program)) };
}
