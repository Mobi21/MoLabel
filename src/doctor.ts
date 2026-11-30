import { randomUUID } from "node:crypto";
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

interface CachedRoute {
  readonly checkedAt: string;
  readonly row: Omit<DoctorRow, "suggested">;
}

function readCached<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function routeFile(file: string, route: RouteSettings, env: NodeJS.ProcessEnv): string {
  const keys = route.type === "openai-http" || route.type === "fake" ? [] : KNOWN_KEYS;
  const keyNames = new Set([...keys, ...(route.keyEnv ? [route.keyEnv] : [])]);
  const key = hashText(
    canonicalJson({
      v: CACHE_VERSION,
      route: { ...route, command: route.command ?? null },
      path: env.PATH ?? env.Path ?? "",
      pathext: env.PATHEXT ?? "",
      keys: [...keyNames].map((name) => [name, Boolean(env[name])]),
    }),
  );
  return join(`${file}.routes`, `${key}.json`);
}

function writeRow(file: string, cached: CachedRoute): void {
  mkdirSync(dirname(file), { recursive: true });
  const part = `${file}.${randomUUID()}.part`;
  writeFileSync(part, JSON.stringify(cached));
  renameSync(part, file);
}

// A whole-table cache can supply rows only when its original settings can be verified.
function cachedRows(
  routes: readonly RouteSettings[],
  env: NodeJS.ProcessEnv,
  promote = false,
): (CachedRoute | null)[] {
  const file = cacheFile(env);
  const rows = routes.map((route) => readCached<CachedRoute>(routeFile(file, route, env)));
  if (rows.every(Boolean)) return rows;
  const legacy = readCached<{ key: string; result: DoctorResult }>(file);
  if (!Array.isArray(legacy?.result?.rows)) return rows;
  const original = legacy.result.rows.flatMap(
    (row) => routes.find((route) => route.name === row.name) ?? [],
  );
  if (original.length !== legacy.result.rows.length || cacheKey(original, env) !== legacy.key)
    return rows;
  return rows.map((entry, i) => {
    const route = routes[i];
    if (entry || !route) return entry;
    const row = legacy.result.rows.find((row) => row.name === route.name);
    if (!row) return null;
    const saved = { checkedAt: legacy.result.checkedAt, row };
    if (promote) writeRow(routeFile(file, route, env), saved);
    return saved;
  });
}

function table(
  routes: readonly RouteSettings[],
  env: NodeJS.ProcessEnv,
  entries: CachedRoute[],
  fromCache: boolean,
): DoctorResult {
  const rows = entries.map((entry) => entry.row);
  const { judge, fallback } = suggest(rows);
  const used = new Set(routes.flatMap((route) => route.keyEnv ?? []));
  return {
    // The oldest check is the age the whole table can claim.
    checkedAt: entries.map((entry) => entry.checkedAt).sort()[0] ?? new Date().toISOString(),
    fromCache,
    rows: rows.map((row) => ({
      ...row,
      suggested: row.name === judge ? "judge" : row.name === fallback ? "fallback" : null,
    })),
    judge,
    fallback,
    unusedKeys: KNOWN_KEYS.filter((name) => (env[name] ?? "") !== "" && !used.has(name)),
  };
}

/** Read the checked routes that still match, without probing missing routes. */
export function cachedDoctor(
  routes: readonly RouteSettings[],
  env: NodeJS.ProcessEnv = process.env,
): DoctorResult | null {
  const rows = cachedRows(routes, env).filter((entry): entry is CachedRoute => entry !== null);
  return rows.length ? table(routes, env, rows, true) : null;
}

export interface DoctorOptions {
  readonly routes: readonly RouteSettings[];
  readonly env?: NodeJS.ProcessEnv;
  readonly fresh?: boolean;
  readonly now?: () => Date;
}

export async function doctor(options: DoctorOptions): Promise<DoctorResult> {
  const { routes } = options;
  const env = options.env ?? process.env;
  const cached = options.fresh ? [] : cachedRows(routes, env, true);
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  const entries = await Promise.all(
    routes.map(async (route, index) => {
      const found = cached[index];
      if (found) return found;
      const entry = { checkedAt, row: await checkRoute(makeRoute(route, env)) };
      writeRow(routeFile(cacheFile(env), route, env), entry);
      return entry;
    }),
  );
  return table(routes, env, entries, cached.length === routes.length && cached.every(Boolean));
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
