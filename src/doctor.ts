import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { canonicalJson, hashText } from "./records.ts";
import { makeRoute } from "./routes/index.ts";
import type { Login, Route, RouteSettings, RouteType } from "./routes/types.ts";
import { userCacheFolder } from "./worktrees.ts";

/** How long doctor's test question may take on one route. */
export const TEST_TIMEOUT_MS = 20_000;
export const TEST_PROMPT = "Reply with the single word: ready";
/** Overrides where doctor keeps its last result: an absolute file path. */
export const DOCTOR_CACHE_ENV = "MOLABEL_DOCTOR_CACHE";
/** Bump when a row's shape or meaning changes, so an old cache is not read. */
const CACHE_VERSION = 1;

/** Keys doctor names, never shows, when they are set but no route uses them. */
const KNOWN_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "TOGETHER_API_KEY",
];

export type Status = "ready" | "not installed" | "not logged in" | "error";

export interface DoctorRow {
  readonly name: string;
  readonly type: RouteType;
  readonly model: string | null;
  readonly status: Status;
  readonly version: string | null;
  readonly login: Login;
  readonly limit: string;
  /** Why a route is not ready, or how it is logged in. Never a key or a token. */
  readonly detail: string | null;
  /** How long the test question took, or null when none was asked. */
  readonly seconds: number | null;
  readonly suggested: "judge" | "fallback" | null;
}

export interface DoctorResult {
  readonly checkedAt: string;
  readonly fromCache: boolean;
  readonly rows: readonly DoctorRow[];
  readonly judge: string | null;
  readonly fallback: string | null;
  /** Names of key variables that are set but that no route names. */
  readonly unusedKeys: readonly string[];
}

/** Detects a route, then asks it the test question unless it is missing or logged out. */
export async function checkRoute(route: Route): Promise<Omit<DoctorRow, "suggested">> {
  const { name, type, model } = route.settings;
  const base = { name, type, model, version: null, login: "unknown" as Login, limit: "unknown" };
  const detected = await route.detect();
  if (!detected.installed) {
    return { ...base, status: "not installed", detail: detected.detail, seconds: null };
  }
  const known = { ...base, version: detected.version, login: detected.login };
  if (detected.login === "not logged in") {
    return { ...known, status: "not logged in", detail: detected.detail, seconds: null };
  }
  const answer = await route.ask(TEST_PROMPT, { timeoutMs: TEST_TIMEOUT_MS });
  const limit = await route.limits();
  if (answer.ok) {
    return { ...known, limit, status: "ready", detail: detected.detail, seconds: answer.seconds };
  }
  if (answer.kind === "logged-out") {
    return {
      ...known,
      limit,
      login: "not logged in",
      status: "not logged in",
      detail: answer.message,
      seconds: answer.seconds,
    };
  }
  return {
    ...known,
    limit,
    status: "error",
    detail: `${answer.kind}: ${answer.message}`,
    seconds: answer.seconds,
  };
}

/**
 * The judge is the first ready route, in the order given; the fallback is the next ready
 * route of another type, so one outage does not take out both, else the next ready route. A
 * fake route is never suggested, because its answers are scripted.
 */
export function suggest(rows: readonly Omit<DoctorRow, "suggested">[]): {
  judge: string | null;
  fallback: string | null;
} {
  const ready = rows.filter((row) => row.status === "ready" && row.type !== "fake");
  const judge = ready[0];
  const fallback = ready.slice(1).find((row) => row.type !== judge?.type) ?? ready[1] ?? null;
  return { judge: judge?.name ?? null, fallback: fallback?.name ?? null };
}

/** The routes doctor checks: the project's, then each default whose name they do not use. */
export function routesToCheck(
  project: readonly RouteSettings[],
  defaults: readonly RouteSettings[],
): RouteSettings[] {
  const names = new Set(project.map((route) => route.name));
  return [...project, ...defaults.filter((route) => !names.has(route.name))];
}

function cacheFile(env: NodeJS.ProcessEnv): string {
  const override = env[DOCTOR_CACHE_ENV];
  if (override !== undefined && override !== "" && isAbsolute(override)) {
    return override;
  }
  return join(userCacheFolder(env), "doctor.json");
}

/**
 * What a cached result depends on: the routes, where programs are found, and which key
 * variables are set. Only whether a key is set goes in, never its value.
 */
function cacheKey(routes: readonly RouteSettings[], env: NodeJS.ProcessEnv): string {
  const keyNames = [...new Set([...KNOWN_KEYS, ...routes.flatMap((route) => route.keyEnv ?? [])])];
  return hashText(
    canonicalJson({
      v: CACHE_VERSION,
      routes: routes.map((route) => ({ ...route, command: route.command ?? null })),
      path: env.PATH ?? env.Path ?? "",
      pathext: env.PATHEXT ?? "",
      keys: keyNames.map((name) => [name, (env[name] ?? "") !== ""]),
    }),
  );
}

interface Cached {
  readonly key: string;
  readonly result: Omit<DoctorResult, "fromCache">;
}

function readCache(file: string, key: string): Omit<DoctorResult, "fromCache"> | null {
  try {
    const cached = JSON.parse(readFileSync(file, "utf8")) as Cached;
    return cached.key === key ? cached.result : null;
  } catch {
    return null;
  }
}

function writeCache(file: string, cached: Cached): void {
  mkdirSync(dirname(file), { recursive: true });
  // Written whole and then moved, so a reader never sees half a file.
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify(cached, null, 2));
  renameSync(part, file);
}

/**
 * The cached result for these routes, PATH and keys, or null when doctor has not checked
 * them. Starts nothing and asks no model.
 */
export function cachedDoctor(
  routes: readonly RouteSettings[],
  env: NodeJS.ProcessEnv = process.env,
): DoctorResult | null {
  const cached = readCache(cacheFile(env), cacheKey(routes, env));
  return cached === null ? null : { ...cached, fromCache: true };
}

export interface DoctorOptions {
  readonly routes: readonly RouteSettings[];
  readonly env?: NodeJS.ProcessEnv;
  readonly fresh?: boolean;
  readonly now?: () => Date;
}

/**
 * Checks every route at once, each with its own 20 s test question, and caches the result
 * with the time it was checked. The cache is used while the routes, PATH and the set keys are
 * unchanged, unless `fresh`.
 */
export async function doctor(options: DoctorOptions): Promise<DoctorResult> {
  const env = options.env ?? process.env;
  const file = cacheFile(env);
  const key = cacheKey(options.routes, env);
  if (!options.fresh) {
    const cached = readCache(file, key);
    if (cached !== null) {
      return { ...cached, fromCache: true };
    }
  }
  const checked = await Promise.all(
    options.routes.map((settings) => checkRoute(makeRoute(settings, env))),
  );
  const { judge, fallback } = suggest(checked);
  const used = new Set(options.routes.flatMap((route) => route.keyEnv ?? []));
  const result = {
    checkedAt: (options.now?.() ?? new Date()).toISOString(),
    rows: checked.map((row) => ({
      ...row,
      suggested: row.name === judge ? "judge" : row.name === fallback ? "fallback" : null,
    })) satisfies DoctorRow[],
    judge,
    fallback,
    unusedKeys: KNOWN_KEYS.filter((name) => (env[name] ?? "") !== "" && !used.has(name)),
  };
  writeCache(file, { key, result });
  return { ...result, fromCache: false };
}

function ago(checkedAt: string, now: Date): string {
  const seconds = Math.max(0, Math.round((now.getTime() - Date.parse(checkedAt)) / 1000));
  if (seconds < 120) {
    return `${seconds} s ago`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

/** Doctor's table, one row per route, then why each route that is not ready is not. */
export function doctorText(result: DoctorResult, now: Date = new Date()): string {
  const header = [
    "Route",
    "Type",
    "Model",
    "Status",
    "Version",
    "Login",
    "Limit",
    "Took",
    "Suggested",
  ];
  const cells = result.rows.map((row) => [
    row.name,
    row.type,
    row.model ?? "default",
    row.status,
    row.version ?? "-",
    row.login,
    row.limit,
    row.seconds === null ? "-" : `${row.seconds.toFixed(1)} s`,
    row.suggested ?? "-",
  ]);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...cells.map((row) => (row[column] as string).length)),
  );
  const format = (row: readonly string[]) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] as number))
      .join("  ")
      .trimEnd();
  const lines = [format(header), ...cells.map(format)];
  const notes = result.rows.filter((row) => row.status !== "ready" && row.detail !== null);
  if (notes.length > 0) {
    lines.push("", ...notes.map((row) => `${row.name}: ${row.detail}`));
  }
  lines.push(
    "",
    result.judge === null
      ? "No route is ready, so no judge can be suggested."
      : `Suggested judge: ${result.judge}. Fallback: ${result.fallback ?? "none"}.`,
  );
  if (result.unusedKeys.length > 0) {
    lines.push(
      `Set but used by no route: ${result.unusedKeys.join(", ")}. An openai-http route with key_env can use one.`,
    );
  }
  lines.push(
    result.fromCache
      ? `Checked ${result.checkedAt} (${ago(result.checkedAt, now)}). molabel doctor --fresh checks again.`
      : `Checked ${result.checkedAt}.`,
  );
  return `${lines.join("\n")}\n`;
}
