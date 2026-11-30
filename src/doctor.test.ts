import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "./cli.ts";
import {
  cachedDoctor,
  DOCTOR_CACHE_ENV,
  doctor,
  doctorText,
  routesToCheck,
  suggest,
} from "./doctor.ts";
import { DEFAULT_ROUTE_TIMEOUT_S, DEFAULT_ROUTES } from "./routes/index.ts";
import type { RouteSettings, RouteType } from "./routes/types.ts";

const KEY = "sk-planted-doctor-key-55aa";

function fake(name: string, script: string): RouteSettings {
  return {
    name,
    type: "fake",
    model: null,
    url: null,
    keyEnv: null,
    script,
    command: null,
    timeoutS: DEFAULT_ROUTE_TIMEOUT_S,
  };
}

async function withFolder<T>(use: (folder: string) => Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), "molabel-doctor-"));
  try {
    return await use(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function row(name: string, type: RouteType, status: "ready" | "error") {
  return {
    name,
    type,
    model: null,
    status,
    version: null,
    login: "unknown" as const,
    limit: "unknown",
    detail: null,
    seconds: null,
  };
}

test("the judge is the first ready route and the fallback the next of another type", () => {
  assert.deepEqual(
    suggest([
      row("fake", "fake", "ready"),
      row("broken", "claude-cli", "error"),
      row("a", "opencode-cli", "ready"),
      row("b", "opencode-cli", "ready"),
      row("c", "codex-cli", "ready"),
    ]),
    { judge: "a", fallback: "c" },
  );
  assert.deepEqual(
    suggest([row("a", "opencode-cli", "ready"), row("b", "opencode-cli", "ready")]),
    {
      judge: "a",
      fallback: "b",
    },
  );
  assert.deepEqual(suggest([row("fake", "fake", "ready")]), { judge: null, fallback: null });
});

test("a project route replaces the default of the same name and comes first", () => {
  const mine = fake("claude", "x.json");
  const routes = routesToCheck([mine], DEFAULT_ROUTES);
  assert.deepEqual(
    routes.map((route) => [route.name, route.type]),
    [
      ["claude", "fake"],
      ["opencode", "opencode-cli"],
      ["codex", "codex-cli"],
      ["ollama", "openai-http"],
    ],
  );
});

test("doctor checks each route, caches the result, and --fresh checks again", async () => {
  await withFolder(async (folder) => {
    const good = join(folder, "good.json");
    const bad = join(folder, "bad.json");
    writeFileSync(good, JSON.stringify({ replies: [{ text: "ready" }] }));
    writeFileSync(bad, JSON.stringify({ replies: [{ limit: "usage limit reached" }] }));
    const routes = [fake("good", good), fake("bad", bad), fake("gone", join(folder, "none.json"))];
    const env = { [DOCTOR_CACHE_ENV]: join(folder, "cache", "doctor.json"), OPENAI_API_KEY: KEY };
    let clock = new Date("2026-11-28T12:00:00Z");
    const first = await doctor({ routes, env, now: () => clock });
    assert.equal(first.fromCache, false);
    assert.deepEqual(
      first.rows.map((entry) => [entry.name, entry.status, entry.detail]),
      [
        ["good", "ready", null],
        ["bad", "error", "limit: usage limit reached"],
        ["gone", "not installed", `no script file ${join(folder, "none.json")}`],
      ],
    );
    assert.deepEqual(first.unusedKeys, ["OPENAI_API_KEY"]);

    // The script is gone, so only the cache can still say ready.
    rmSync(good);
    clock = new Date("2026-11-28T12:05:00Z");
    const second = await doctor({ routes, env, now: () => clock });
    assert.equal(second.fromCache, true);
    assert.equal(second.checkedAt, "2026-11-28T12:00:00.000Z");
    assert.equal(second.rows[0]?.status, "ready");
    assert.match(doctorText(second, clock), /Checked 2026-11-28T12:00:00\.000Z \(5 min ago\)/);

    const fresh = await doctor({ routes, env, fresh: true, now: () => clock });
    assert.equal(fresh.fromCache, false);
    assert.equal(fresh.rows[0]?.status, "not installed");

    // A changed PATH is a different machine state, so the cache is not used.
    const moved = await doctor({ routes, env: { ...env, PATH: "elsewhere" } });
    assert.equal(moved.fromCache, false);
  });
});

test("doctor never prints a key, in its table or as JSON", async () => {
  await withFolder(async (folder) => {
    writeFileSync(
      join(folder, "molabel.toml"),
      [
        "[routes.local]",
        'type = "openai-http"',
        'url = "http://127.0.0.1:9/v1"',
        'model = "m"',
        'key_env = "MY_LLM_KEY"',
      ].join("\n"),
    );
    const env = {
      [DOCTOR_CACHE_ENV]: join(folder, "doctor.json"),
      PATH: join(folder, "no-programs"),
      MY_LLM_KEY: KEY,
      OPENROUTER_API_KEY: KEY,
    };
    for (const flags of [["--fresh"], ["--json"], ["--fresh", "--json"]]) {
      const result = await runCli(["doctor", ...flags], { cwd: folder, env });
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(KEY));
    }
    const result = await runCli(["doctor", "--json"], { cwd: folder, env });
    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(
      parsed.rows.map((entry: { name: string; status: string }) => [entry.name, entry.status]),
      [
        ["local", "not installed"],
        ["opencode", "not installed"],
        ["claude", "not installed"],
        ["codex", "not installed"],
        ["ollama", parsed.rows[4].status],
      ],
    );
    assert.deepEqual(parsed.unusedKeys, ["OPENROUTER_API_KEY"]);
  });
});

test("adding or changing another route preserves the checked route", async () => {
  await withFolder(async (folder) => {
    const script = join(folder, "ready.json");
    writeFileSync(script, JSON.stringify({ replies: [{ text: "ready" }] }));
    const primary = fake("primary", script),
      secondary = fake("second", script);
    const env = { [DOCTOR_CACHE_ENV]: join(folder, "cache.json") };
    await doctor({ routes: [primary], env });
    assert.deepEqual(
      cachedDoctor([primary, secondary], env)?.rows.map((row) => row.name),
      ["primary"],
    );
    rmSync(script);
    const refreshed = await doctor({ routes: [primary, secondary], env });
    assert.deepEqual(
      refreshed.rows.map((row) => row.status),
      ["ready", "not installed"],
    );
    assert.deepEqual(
      cachedDoctor([primary, { ...secondary, model: "changed" }], env)?.rows.map((row) => row.name),
      ["primary"],
    );
  });
});
