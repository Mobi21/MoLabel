import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claudeLogin, claudeRoute } from "./claude-cli.ts";
import { codexLogin, codexRoute } from "./codex-cli.ts";
import { DEFAULT_ROUTE_TIMEOUT_S } from "./index.ts";
import { opencodeLogin, opencodeRoute } from "./opencode-cli.ts";
import { ended, recorded, recordedText, stubInput, withStub } from "./stub.test-data.ts";
import type { Answer, Route, RouteSettings, RouteType } from "./types.ts";

const PROMPT = "Reply with the single word: ready";

function settings(type: RouteType, command: string[], model: string | null): RouteSettings {
  return {
    name: type,
    type,
    model,
    url: null,
    keyEnv: null,
    script: null,
    command,
    timeoutS: DEFAULT_ROUTE_TIMEOUT_S,
  };
}

interface Cli {
  readonly type: RouteType;
  readonly make: (settings: RouteSettings) => Route;
  readonly model: string;
  /** The arguments the route passes to ask, as the stub sees them. */
  readonly ask: string;
  readonly version: string;
  readonly login: { readonly when: string; readonly stdoutFile: string; readonly code?: number };
  readonly usage: { inputTokens: number; outputTokens: number; costUsd: number | null };
}

const CLIS: readonly Cli[] = [
  {
    type: "opencode-cli",
    make: (route) => opencodeRoute(route),
    model: "opencode-go/deepseek-v4.1-flash",
    ask: "run -m opencode-go/deepseek-v4.1-flash --format json",
    version: "opencode v2.3.2",
    login: { when: "auth list --format json", stdoutFile: recorded("opencode-auth-list.out") },
    usage: { inputTokens: 11476 + 1792, outputTokens: 3, costUsd: 0 },
  },
  {
    type: "claude-cli",
    make: (route) => claudeRoute(route),
    model: "claude-haiku-5-5",
    ask: "-p --output-format json --model claude-haiku-5-5",
    version: "2.1.330 (Claude Code)",
    login: { when: "auth status", stdoutFile: recorded("claude-auth-in.out") },
    usage: { inputTokens: 2 + 33293 + 30273, outputTokens: 4, costUsd: 0.007087930000000001 },
  },
  {
    type: "codex-cli",
    make: (route) => codexRoute(route),
    model: "gpt-6.2-astra",
    ask: "exec --skip-git-repo-check --json -m gpt-6.2-astra -",
    version: "codex-cli 0.171.0",
    login: { when: "login status", stdoutFile: "" },
    usage: { inputTokens: 25739, outputTokens: 5, costUsd: null },
  },
];

function short(type: RouteType): string {
  return type.replace("-cli", "");
}

function failure(answer: Answer): { kind: string; message: string } {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  if (answer.ok) {
    throw new Error("unreachable");
  }
  return { kind: answer.kind, message: answer.message };
}

for (const cli of CLIS) {
  const name = short(cli.type);

  test(`${cli.type} gives the recorded reply and usage, with the prompt on its closed input`, async () => {
    await withStub(
      [{ when: cli.ask, stdoutFile: recorded(`${name}-ok.out`) }],
      async (command, folder) => {
        const route = cli.make(settings(cli.type, command, cli.model));
        const answer = await route.ask(PROMPT, { timeoutMs: 20_000 });
        assert.equal(answer.ok, true, JSON.stringify(answer));
        assert.ok(answer.ok);
        assert.equal(answer.text, "ready");
        assert.deepEqual(answer.usage, cli.usage);
        assert.equal(stubInput(folder), PROMPT);
        assert.equal(await route.limits(), "unknown");
      },
    );
  });

  test(`${cli.type} reads a logged-out reply as logged out, or as an error opencode cannot tell apart`, async () => {
    await withStub(
      [{ when: cli.ask, stdoutFile: recorded(`${name}-logged-out.out`), code: 1 }],
      async (command) => {
        const answer = await cli.make(settings(cli.type, command, cli.model)).ask(PROMPT, {
          timeoutMs: 20_000,
        });
        const { kind, message } = failure(answer);
        if (cli.type === "opencode-cli") {
          assert.equal(kind, "error");
          assert.match(message, /Model unavailable/);
        } else {
          assert.equal(kind, "logged-out");
        }
      },
    );
  });

  test(`${cli.type} reads a usage-limit reply as a limit`, async () => {
    await withStub(
      [{ when: cli.ask, stdoutFile: recorded(`${name}-limit.out`), code: 1 }],
      async (command) => {
        const answer = await cli.make(settings(cli.type, command, cli.model)).ask(PROMPT, {
          timeoutMs: 20_000,
        });
        assert.equal(failure(answer).kind, "limit");
      },
    );
  });

  test(`${cli.type} gives a timeout on a hang and leaves no process behind`, async () => {
    await withStub([], async (command, folder) => {
      const pidFile = join(folder, "child.pid");
      const plan = command[2] as string;
      const { writeFileSync } = await import("node:fs");
      writeFileSync(plan, JSON.stringify([{ when: cli.ask, hangWithChild: pidFile }]));
      // The stub must start node, read its input and spawn its child before the timeout, or
      // there is no child to check. Under a loaded test run that start once took over 1.5 s, so
      // the limit leaves room for it.
      const limit = 5_000;
      const startedAt = Date.now();
      const answer = await cli.make(settings(cli.type, command, cli.model)).ask(PROMPT, {
        timeoutMs: limit,
      });
      const took = Date.now() - startedAt;
      assert.equal(failure(answer).kind, "timeout");
      // The limit, plus the time the Windows helper may take to end the tree.
      assert.ok(took < limit + 8_000, `took ${took} ms`);
      assert.ok(existsSync(pidFile), `the stub did not reach its hang within ${limit} ms`);
      const child = Number(readFileSync(pidFile, "utf8"));
      assert.equal(await ended(child, 10_000), true, `process ${child} is still running`);
    });
  });

  test(`${cli.type} reads output it does not know as malformed`, async () => {
    await withStub([{ when: cli.ask, stdout: "<html>nope</html>\n" }], async (command) => {
      const answer = await cli.make(settings(cli.type, command, cli.model)).ask(PROMPT, {
        timeoutMs: 20_000,
      });
      assert.equal(failure(answer).kind, "malformed");
    });
  });

  test(`${cli.type} detects its version and login with the CLI's own commands`, async () => {
    const login =
      cli.type === "codex-cli"
        ? { when: cli.login.when, stdout: "Logged in using ChatGPT\n" }
        : { when: cli.login.when, stdoutFile: cli.login.stdoutFile };
    await withStub([{ when: "--version", stdout: `${cli.version}\n` }, login], async (command) => {
      const detected = await cli.make(settings(cli.type, command, cli.model)).detect();
      assert.equal(detected.installed, true);
      assert.ok(detected.installed);
      assert.equal(detected.version, cli.version);
      assert.equal(detected.login, "logged in");
      assert.doesNotMatch(JSON.stringify(detected), /example\.com|Example Org/);
    });
  });
}

test("a CLI route that is not on PATH is not installed", async () => {
  const route = opencodeRoute(
    { ...settings("opencode-cli", [], null), command: null },
    { PATH: "" },
  );
  const detected = await route.detect();
  assert.equal(detected.installed, false);
});

test("the login readers give each recorded state and read no account field", () => {
  assert.deepEqual(claudeLogin(recordedText("claude-auth-in.out")), {
    login: "logged in",
    detail: "by claude.ai",
  });
  assert.equal(claudeLogin(recordedText("claude-auth-out.out")).login, "not logged in");
  assert.equal(claudeLogin("garbage").login, "unknown");
  assert.equal(codexLogin(1, "WARNING: something\nNot logged in").login, "not logged in");
  assert.deepEqual(codexLogin(0, "Logged in using ChatGPT"), {
    login: "logged in",
    detail: "using ChatGPT",
  });
  const list = recordedText("opencode-auth-list.out");
  assert.equal(opencodeLogin(list, "opencode-go/deepseek-v4.1-flash").login, "logged in");
  assert.equal(opencodeLogin(list, "anthropic/claude-haiku-5-5").login, "not logged in");
  assert.equal(opencodeLogin("[]", "opencode-go/x").login, "not logged in");
  assert.equal(opencodeLogin(list, null).login, "unknown");
});
