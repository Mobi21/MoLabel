// `molabel doctor`, end to end, with PATH holding only a stand-in `claude` CLI and no model
// called. On Windows the stand-in is installed the way npm installs a CLI, as a `.cmd` shim
// in front of a script, so doctor must read the shim to start it without a shell. On POSIX it
// is an executable script. Its folder has a space in its path.
//
//   ready      claude is ready, opencode and codex are not installed, claude is the judge
//   cache      a second doctor reads the cache and starts nothing: the stand-in logs each start
//   fresh      --fresh starts the stand-in again
//
// The project points the default `ollama` route at a closed port, so a local Ollama does not
// change the result. The cache goes to a temporary file through MOLABEL_DOCTOR_CACHE.
//
//   node scripts/doctor-test.mjs
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const RECORDED = fileURLToPath(new URL("../src/routes/recorded/claude-ok.out", import.meta.url));

function fail(message) {
  console.error(`doctor-test: ${message}`);
  process.exit(1);
}

const root = mkdtempSync(join(tmpdir(), "molabel-doctor-test-"));
try {
  const bin = join(root, "stub bin");
  const project = join(root, "project");
  const log = join(root, "starts.log");
  mkdirSync(bin);
  mkdirSync(project);
  writeFileSync(
    join(project, "molabel.toml"),
    '[routes.ollama]\ntype = "openai-http"\nurl = "http://127.0.0.1:9/v1"\n',
  );
  const stub = `
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2).join(" ");
appendFileSync(${JSON.stringify(log)}, args + "\\n");
if (args === "--version") { process.stdout.write("2.1.330 (Claude Code)\\n"); return; }
if (args === "auth status") { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); return; }
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  if (!args.startsWith("-p") || !input.includes("ready")) { process.exitCode = 2; return; }
  process.stdout.write(readFileSync(${JSON.stringify(RECORDED)}, "utf8"));
});
`;
  if (process.platform === "win32") {
    const script = join(bin, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    mkdirSync(join(script, ".."), { recursive: true });
    writeFileSync(script, stub);
    // The shim npm writes for a script bin, as installed for codex on this machine.
    writeFileSync(
      join(bin, "claude.cmd"),
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        ")",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
        "",
      ].join("\r\n"),
    );
  } else {
    writeFileSync(join(bin, "claude"), `#!${process.execPath}\n${stub}`);
    chmodSync(join(bin, "claude"), 0o755);
  }

  const env = { ...process.env, PATH: bin, MOLABEL_DOCTOR_CACHE: join(root, "doctor.json") };
  delete env.Path;
  const doctor = (...flags) => {
    const result = spawnSync(process.execPath, [BIN, "doctor", "--json", ...flags], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    if (result.status !== 0) {
      fail(`doctor ${flags.join(" ")} exited ${result.status}: ${result.stderr}${result.stdout}`);
    }
    return JSON.parse(result.stdout);
  };
  const starts = () => readFileSync(log, "utf8").trim().split("\n").length;

  const first = doctor("--fresh");
  const statuses = Object.fromEntries(first.rows.map((row) => [row.name, row.status]));
  const expected = {
    ollama: "not installed",
    opencode: "not installed",
    claude: "ready",
    codex: "not installed",
  };
  if (JSON.stringify(statuses) !== JSON.stringify(expected)) {
    fail(`statuses ${JSON.stringify(statuses)}, expected ${JSON.stringify(expected)}`);
  }
  const claude = first.rows.find((row) => row.name === "claude");
  if (claude.version !== "2.1.330 (Claude Code)" || claude.login !== "logged in") {
    fail(`claude row ${JSON.stringify(claude)}`);
  }
  if (first.judge !== "claude" || first.fallback !== null || first.fromCache) {
    fail(`judge ${first.judge}, fallback ${first.fallback}, fromCache ${first.fromCache}`);
  }
  console.log(
    `ready: claude ready (${claude.version}), opencode and codex not installed; judge claude`,
  );

  const before = starts();
  const second = doctor();
  if (!second.fromCache || starts() !== before || second.checkedAt !== first.checkedAt) {
    fail(`second doctor did not come from the cache (${starts() - before} starts)`);
  }
  console.log(`cache: second doctor came from the cache, 0 starts of the stand-in`);

  doctor("--fresh");
  if (starts() !== before + 3) {
    fail(`--fresh started the stand-in ${starts() - before} times, expected 3`);
  }
  console.log("fresh: --fresh started the stand-in 3 times (--version, auth status, the question)");
} finally {
  rmSync(root, { recursive: true, force: true });
}
