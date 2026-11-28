import { isAbsolute, join } from "node:path";
import type { TomlTable, TomlValue } from "../toml.ts";
import { ROUTE_TYPES, type RouteSettings, type RouteType } from "./types.ts";

export const DEFAULT_ROUTE_TIMEOUT_S = 60;
const ROUTE_KEYS = new Set(["type", "model", "url", "key_env", "script", "command", "timeout"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function settingsOf(
  name: string,
  type: RouteType,
  rest: Partial<RouteSettings> = {},
): RouteSettings {
  return {
    name,
    type,
    model: null,
    url: null,
    keyEnv: null,
    script: null,
    command: null,
    timeoutS: DEFAULT_ROUTE_TIMEOUT_S,
    ...rest,
  };
}

/**
 * The routes doctor looks for when molabel.toml names none by these names: the three CLIs
 * with a cheap model, and Ollama on its usual port. OpenCode comes first because it was the
 * fastest and cheapest measured (1.7 s, cost 0).
 */
export const DEFAULT_ROUTES: readonly RouteSettings[] = [
  settingsOf("opencode", "opencode-cli", { model: "opencode-go/deepseek-v4.1-flash" }),
  settingsOf("claude", "claude-cli", { model: "claude-haiku-5-5" }),
  settingsOf("codex", "codex-cli"),
  settingsOf("ollama", "openai-http", { url: "http://localhost:11434/v1" }),
];

type Fail = (path: string, detail: string) => never;

function optionalText(table: TomlTable, key: string, path: string, fail: Fail): string | null {
  const value = table[key];
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string" || value === "") {
    fail(`${path}.${key}`, `${key} must be text`);
  }
  return value;
}

/**
 * Reads `[routes.<name>]` tables. Each has a `type`, and by type: `model`; `url` and `key_env`
 * for openai-http; `script` for fake, relative to the project; `command` to start a CLI other
 * than the one on PATH; and `timeout` in seconds for one ask.
 */
export function parseRoutes(
  value: TomlValue | undefined,
  project: string,
  fail: Fail,
): RouteSettings[] {
  if (value === undefined) {
    return [];
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    fail("routes", "routes must hold [routes.<name>] tables");
  }
  return Object.entries(value as TomlTable).map(([name, table]) => {
    const path = `routes.${name}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
      fail(
        path,
        `the route name ${JSON.stringify(name)} must start with a letter or digit and use only letters, digits, ".", "_" and "-"`,
      );
    }
    if (typeof table !== "object" || Array.isArray(table)) {
      fail(path, `${path} must be a [${path}] table`);
    }
    const entry = table as TomlTable;
    for (const key of Object.keys(entry)) {
      if (key === "key" || key === "api_key") {
        fail(
          `${path}.${key}`,
          "a key never goes in molabel.toml; put it in an environment variable and name that with key_env",
        );
      }
      if (!ROUTE_KEYS.has(key)) {
        fail(`${path}.${key}`, `unknown route setting ${key}`);
      }
    }
    const type = entry.type;
    if (typeof type !== "string" || !(ROUTE_TYPES as readonly string[]).includes(type)) {
      fail(`${path}.type`, `type must be one of ${ROUTE_TYPES.join(", ")}`);
    }
    const routeType = type as RouteType;
    const keyEnv = optionalText(entry, "key_env", path, fail);
    if (keyEnv !== null && !ENV_NAME.test(keyEnv)) {
      fail(
        `${path}.key_env`,
        "key_env names an environment variable, such as OPENAI_API_KEY, not the key",
      );
    }
    const url = optionalText(entry, "url", path, fail);
    const script = optionalText(entry, "script", path, fail);
    const command = entry.command;
    if (
      command !== undefined &&
      (!Array.isArray(command) ||
        command.length === 0 ||
        command.some((part) => typeof part !== "string" || part === ""))
    ) {
      fail(`${path}.command`, 'command must be a list of text, such as ["/usr/local/bin/claude"]');
    }
    const timeout = entry.timeout ?? DEFAULT_ROUTE_TIMEOUT_S;
    if (typeof timeout !== "number" || !(timeout > 0)) {
      fail(`${path}.timeout`, "timeout must be a number of seconds above 0");
    }
    const needs: Partial<Record<RouteType, [string, unknown]>> = {
      "openai-http": ["url", url],
      fake: ["script", script],
    };
    const need = needs[routeType];
    if (need !== undefined && need[1] === null) {
      fail(path, `a ${routeType} route needs ${need[0]}`);
    }
    const only = (key: string, value: unknown, types: readonly RouteType[]): void => {
      if (value !== null && value !== undefined && !types.includes(routeType)) {
        fail(`${path}.${key}`, `${key} is for ${types.join(" and ")} routes`);
      }
    };
    only("url", url, ["openai-http"]);
    only("key_env", keyEnv, ["openai-http"]);
    only("script", script, ["fake"]);
    only("command", command, ["opencode-cli", "claude-cli", "codex-cli"]);
    return settingsOf(name, routeType, {
      model: optionalText(entry, "model", path, fail),
      url,
      keyEnv,
      script: script === null ? null : isAbsolute(script) ? script : join(project, script),
      command: (command as string[] | undefined) ?? null,
      timeoutS: timeout,
    });
  });
}
