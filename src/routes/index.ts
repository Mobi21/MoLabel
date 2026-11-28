import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILE } from "../config.ts";
import { LineError, parseToml } from "../toml.ts";
import { claudeRoute } from "./claude-cli.ts";
import { codexRoute } from "./codex-cli.ts";
import { fakeRoute } from "./fake.ts";
import { openaiHttpRoute } from "./openai-http.ts";
import { opencodeRoute } from "./opencode-cli.ts";
import { parseRoutes } from "./settings.ts";
import type { Route, RouteSettings, RouteType } from "./types.ts";

export { DEFAULT_ROUTE_TIMEOUT_S, DEFAULT_ROUTES, parseRoutes } from "./settings.ts";

export function makeRoute(settings: RouteSettings, env: NodeJS.ProcessEnv = process.env): Route {
  const make: Record<RouteType, (settings: RouteSettings, env: NodeJS.ProcessEnv) => Route> = {
    fake: (settings) => fakeRoute(settings),
    "opencode-cli": opencodeRoute,
    "claude-cli": claudeRoute,
    "codex-cli": codexRoute,
    "openai-http": openaiHttpRoute,
  };
  return make[settings.type](settings, env);
}

/**
 * The routes molabel.toml in `project` names, or none when there is no molabel.toml. Only the
 * routes are read, so doctor works in a project whose other settings are unfinished.
 */
export function projectRoutes(project: string): RouteSettings[] {
  let text: string;
  try {
    text = readFileSync(join(project, CONFIG_FILE), "utf8");
  } catch {
    return [];
  }
  const { root, lines } = parseToml(text, CONFIG_FILE);
  return parseRoutes(root.routes, project, (path, detail) => {
    throw new LineError(CONFIG_FILE, lines.get(path) ?? null, detail);
  });
}
