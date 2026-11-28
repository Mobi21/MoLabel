/** The kinds of route MoLabel can ask a model through. */
export const ROUTE_TYPES = [
  "fake",
  "opencode-cli",
  "claude-cli",
  "codex-cli",
  "openai-http",
] as const;
export type RouteType = (typeof ROUTE_TYPES)[number];

/** One route, as `[routes.<name>]` in molabel.toml or as doctor's built-in default. */
export interface RouteSettings {
  readonly name: string;
  readonly type: RouteType;
  /** The model to ask. Null lets the CLI use its own default. */
  readonly model: string | null;
  /** openai-http: the base URL, such as http://localhost:11434/v1. */
  readonly url: string | null;
  /** openai-http: the environment variable that holds the key. Never the key itself. */
  readonly keyEnv: string | null;
  /** fake: the reply script, as an absolute path. */
  readonly script: string | null;
  /** The CLI routes: the program to start instead of the one found on PATH. */
  readonly command: readonly string[] | null;
  /** How long one ask may take. */
  readonly timeoutS: number;
}

export type Login = "logged in" | "not logged in" | "not needed" | "unknown";

export type Detected =
  | { readonly installed: false; readonly detail: string }
  | {
      readonly installed: true;
      readonly version: string | null;
      readonly login: Login;
      /** Why the login is what it is, or why it is unknown. */
      readonly detail: string | null;
    };

export interface Usage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly costUsd: number | null;
}

export const NO_USAGE: Usage = { inputTokens: null, outputTokens: null, costUsd: null };

/**
 * Why an ask gave no answer. `limit` is a usage or rate limit, `logged-out` a missing or
 * refused login or key, `malformed` output the route could not read, `timeout` a reply that
 * did not come in time, and `error` anything else.
 */
export type FailureKind = "timeout" | "limit" | "logged-out" | "malformed" | "error";

export type Answer =
  | { readonly ok: true; readonly text: string; readonly usage: Usage; readonly seconds: number }
  | {
      readonly ok: false;
      readonly kind: FailureKind;
      readonly message: string;
      readonly seconds: number;
    };

export interface AskOptions {
  readonly timeoutMs: number;
  readonly stop?: AbortSignal;
}

export interface Route {
  readonly settings: RouteSettings;
  /** Whether the route can be used, without asking a model. */
  detect(): Promise<Detected>;
  /** Sends one prompt and gives the reply text and usage, or why there is none. */
  ask(prompt: string, options: AskOptions): Promise<Answer>;
  /** What the route says of its usage limit, or "unknown" when it does not say. */
  limits(): Promise<string>;
}

export const UNKNOWN = "unknown";

const LIMIT_WORDS = /usage limit|rate limit|hit your limit|limit reached|quota|too many requests/i;
const LOGIN_WORDS =
  /not logged in|please run \/login|log ?in again|unauthorized|invalid api key|authentication/i;

/** The kind of a failure from the message a route gave, for routes that give only text. */
export function failureKind(message: string): FailureKind {
  if (LIMIT_WORDS.test(message)) {
    return "limit";
  }
  if (LOGIN_WORDS.test(message)) {
    return "logged-out";
  }
  return "error";
}
