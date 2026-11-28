import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../config.ts";
import { CASES_TEXT, configText, withProject } from "../project.test-data.ts";
import { LineError } from "../toml.ts";
import { projectRoutes } from "./index.ts";

const ROUTES = `
[routes.judge]
type = "opencode-cli"
model = "opencode-go/deepseek-v4.1-flash"
timeout = 90

[routes.local]
type = "openai-http"
url = "http://localhost:11434/v1"
model = "qwen3:8b"
key_env = "OLLAMA_KEY"

[routes.scripted]
type = "fake"
script = "judge-replies.json"

[routes.mine]
type = "claude-cli"
command = ["/opt/claude/bin/claude"]
`;

test("routes are read from molabel.toml, with or without the rest of the config", async () => {
  const config = `${configText({ run: ["node", "agent.mjs"] })}\n${ROUTES}`;
  await withProject({ "molabel.toml": config, "cases.jsonl": CASES_TEXT }, (directory) => {
    const routes = projectRoutes(directory);
    assert.deepEqual(routes, loadConfig(directory).routes);
    assert.deepEqual(
      routes.map((route) => [route.name, route.type, route.model, route.timeoutS]),
      [
        ["judge", "opencode-cli", "opencode-go/deepseek-v4.1-flash", 90],
        ["local", "openai-http", "qwen3:8b", 60],
        ["scripted", "fake", null, 60],
        ["mine", "claude-cli", null, 60],
      ],
    );
    assert.equal(routes[1]?.keyEnv, "OLLAMA_KEY");
    assert.equal(routes[2]?.script, join(directory, "judge-replies.json"));
    assert.deepEqual(routes[3]?.command, ["/opt/claude/bin/claude"]);
  });
  await withProject({ "molabel.toml": ROUTES }, (directory) => {
    assert.equal(projectRoutes(directory).length, 4);
  });
  await withProject({}, (directory) => {
    assert.deepEqual(projectRoutes(directory), []);
  });
});

test("a key in molabel.toml, or a wrong route, is refused with its line", async () => {
  const cases: [string, RegExp][] = [
    [
      '[routes.a]\ntype = "openai-http"\nurl = "http://x"\nkey = "sk-123"',
      /a key never goes in molabel\.toml/,
    ],
    [
      '[routes.a]\ntype = "openai-http"\nurl = "http://x"\nkey_env = "sk-123abc"',
      /names an environment variable/,
    ],
    ['[routes.a]\ntype = "gpt"', /type must be one of fake, opencode-cli/],
    ['[routes.a]\ntype = "openai-http"', /needs url/],
    ['[routes.a]\ntype = "fake"', /needs script/],
    ['[routes.a]\ntype = "claude-cli"\nurl = "http://x"', /url is for openai-http routes/],
    [
      '[routes.a]\ntype = "fake"\nscript = "s.json"\ncommand = ["x"]',
      /command is for opencode-cli/,
    ],
    ['[routes.a]\ntype = "claude-cli"\ntimeout = 0', /timeout must be a number/],
    ['[routes.a]\ntype = "claude-cli"\neffort = "high"', /unknown route setting effort/],
  ];
  for (const [text, expected] of cases) {
    await withProject({ "molabel.toml": text }, (directory) => {
      assert.throws(
        () => projectRoutes(directory),
        (error: unknown) => error instanceof LineError && expected.test(error.message),
        text,
      );
    });
  }
});
