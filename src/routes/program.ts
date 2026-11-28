import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, extname, join } from "node:path";
import { commandEnvironment, type Ended, runCommand } from "../runner.ts";
import type { AskOptions } from "./types.ts";

export type Found =
  | { readonly ok: true; readonly argv: readonly string[]; readonly path: string }
  | { readonly ok: false; readonly detail: string };

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The quoted `"%dp0%\..."` paths in an npm shim, in the order they appear. */
const SHIM_TARGET = /"%dp0%\\([^"%]+\.(?:exe|com|js|cjs|mjs))"/gi;

/**
 * What an npm `.cmd` shim starts, so it can be started without a shell. npm writes shims that
 * run either a program (`"%dp0%\...\x.exe" %*`) or node on a script
 * (`"%_prog%" "%dp0%\...\x.js" %*`), and the last quoted `%dp0%` path is the one it runs.
 */
export function shimTarget(shim: string, text: string, node: string): readonly string[] | null {
  const targets = [...text.matchAll(SHIM_TARGET)].map((match) => match[1] as string);
  const last = targets.at(-1);
  if (last === undefined) {
    return null;
  }
  const target = join(dirname(shim), ...last.split("\\"));
  if (!isFile(target)) {
    return null;
  }
  const extension = extname(target).toLowerCase();
  if (extension === ".exe" || extension === ".com") {
    return [target];
  }
  const local = join(dirname(shim), "node.exe");
  return [isFile(local) ? local : node, target];
}

/**
 * Finds `name` on PATH the way a shell would, and gives the argument list that starts it with
 * no shell. On Windows an npm `.cmd` shim is read to find the program or script behind it.
 */
export function findProgram(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Found {
  const path = env.PATH ?? env.Path ?? "";
  const folders = path.split(platform === "win32" ? ";" : delimiter).filter((part) => part !== "");
  const extensions =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter((part) => part !== "")
          .map((part) => part.toLowerCase())
      : [""];
  for (const folder of folders) {
    for (const extension of extensions) {
      const candidate = join(folder, `${name}${extension}`);
      if (!isFile(candidate)) {
        continue;
      }
      if (platform !== "win32") {
        if (isExecutable(candidate)) {
          return { ok: true, argv: [candidate], path: candidate };
        }
        continue;
      }
      if (extension === ".exe" || extension === ".com") {
        return { ok: true, argv: [candidate], path: candidate };
      }
      if (extension === ".cmd" || extension === ".bat") {
        const argv = shimTarget(candidate, readFileSync(candidate, "utf8"), process.execPath);
        if (argv !== null) {
          return { ok: true, argv, path: candidate };
        }
        return {
          ok: false,
          detail: `${candidate} is a script MoLabel cannot start without a shell; set command in its route`,
        };
      }
    }
  }
  return { ok: false, detail: `${name} is not on PATH` };
}

/** The program a CLI route starts: its `command` setting, or `name` found on PATH. */
export function programOf(
  name: string,
  command: readonly string[] | null,
  env: NodeJS.ProcessEnv,
): Found {
  if (command !== null) {
    return { ok: true, argv: command, path: command[0] as string };
  }
  return findProgram(name, env);
}

export interface CliRun {
  readonly ended: Ended;
  readonly seconds: number;
}

/**
 * Runs a model CLI in an empty folder, so that no project file shapes its answer, with no
 * shell, its input closed or given `input` and then closed, and its output read.
 */
export async function runModelCli(
  argv: readonly string[],
  options: AskOptions & { readonly input?: string },
): Promise<CliRun> {
  const folder = mkdtempSync(join(tmpdir(), "molabel-ask-"));
  const startedAt = performance.now();
  try {
    const io =
      options.input === undefined ? { stdout: true } : { stdout: true, input: options.input };
    const ended = await runCommand(
      argv,
      folder,
      commandEnvironment({}),
      options.timeoutMs,
      options.stop,
      io,
    );
    return { ended, seconds: (performance.now() - startedAt) / 1000 };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The first line a command printed, for a version. */
export function firstLine(text: string): string | null {
  const line = text.trim().split(/\r?\n/)[0]?.trim();
  return line === undefined || line === "" ? null : line;
}

/** Each line of `text` that parses as a JSON object. */
export function jsonLines(text: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        objects.push(value as Record<string, unknown>);
      }
    } catch {}
  }
  return objects;
}

/** `value[key]` when `value` is an object, else undefined. */
export function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
