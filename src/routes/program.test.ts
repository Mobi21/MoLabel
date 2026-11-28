import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findProgram, shimTarget } from "./program.ts";

/** The shim npm writes for a package whose bin is a native program, as installed for opencode. */
const EXE_SHIM = `@ECHO off\r
GOTO start\r
:find_dp0\r
SET dp0=%~dp0\r
EXIT /b\r
:start\r
SETLOCAL\r
CALL :find_dp0\r
"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r
`;

/** The shim npm writes for a package whose bin is a script, as installed for codex. */
const SCRIPT_SHIM = `@ECHO off\r
GOTO start\r
:find_dp0\r
SET dp0=%~dp0\r
EXIT /b\r
:start\r
SETLOCAL\r
CALL :find_dp0\r
\r
IF EXIST "%dp0%\\node.exe" (\r
  SET "_prog=%dp0%\\node.exe"\r
) ELSE (\r
  SET "_prog=node"\r
  SET PATHEXT=%PATHEXT:;.JS;=;%\r
)\r
\r
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r
`;

function withFolder(use: (folder: string) => void): void {
  // A space in the path, as under "C:\Users\Some One".
  const folder = join(mkdtempSync(join(tmpdir(), "molabel-program-")), "with space");
  mkdirSync(folder);
  try {
    use(folder);
  } finally {
    rmSync(join(folder, ".."), { recursive: true, force: true });
  }
}

function touch(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
}

test("an npm shim for a native program starts that program", () => {
  withFolder((folder) => {
    const exe = join(folder, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    touch(exe);
    assert.deepEqual(shimTarget(join(folder, "opencode.cmd"), EXE_SHIM, "node-path"), [exe]);
  });
});

test("an npm shim for a script starts node on it, preferring a node.exe beside the shim", () => {
  withFolder((folder) => {
    const script = join(folder, "node_modules", "@openai", "codex", "bin", "codex.js");
    touch(script);
    const shim = join(folder, "codex.cmd");
    assert.deepEqual(shimTarget(shim, SCRIPT_SHIM, "node-path"), ["node-path", script]);
    touch(join(folder, "node.exe"));
    assert.deepEqual(shimTarget(shim, SCRIPT_SHIM, "node-path"), [
      join(folder, "node.exe"),
      script,
    ]);
  });
});

test("a shim whose target is missing, or that is not an npm shim, is not followed", () => {
  withFolder((folder) => {
    assert.equal(shimTarget(join(folder, "opencode.cmd"), EXE_SHIM, "node"), null);
    assert.equal(shimTarget(join(folder, "x.cmd"), "@echo off\r\nwhoami\r\n", "node"), null);
  });
});

test("on Windows, PATH is searched by PATHEXT and a .cmd shim is resolved", () => {
  withFolder((folder) => {
    const empty = join(folder, "empty");
    mkdirSync(empty);
    const exe = join(folder, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    touch(exe);
    // The extensionless file npm also writes is a shell script and is skipped on Windows.
    writeFileSync(join(folder, "opencode"), "#!/bin/sh\n");
    writeFileSync(join(folder, "opencode.cmd"), EXE_SHIM);
    writeFileSync(join(folder, "plain.cmd"), "@echo off\r\nwhoami\r\n");
    const env = { PATH: `${empty};${folder}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    const found = findProgram("opencode", env, "win32");
    assert.deepEqual(found, { ok: true, argv: [exe], path: join(folder, "opencode.cmd") });
    const plain = findProgram("plain", env, "win32");
    assert.equal(plain.ok, false);
    assert.match(plain.ok ? "" : plain.detail, /cannot start without a shell/);
    assert.deepEqual(findProgram("missing", env, "win32"), {
      ok: false,
      detail: "missing is not on PATH",
    });
  });
});

test("on POSIX, the first executable file of that name on PATH is used", {
  skip: process.platform === "win32",
}, () => {
  withFolder((folder) => {
    const first = join(folder, "a");
    const second = join(folder, "b");
    touch(join(first, "claude"));
    touch(join(second, "claude"));
    chmodSync(join(second, "claude"), 0o755);
    const found = findProgram("claude", { PATH: `${first}:${second}` }, "linux");
    assert.deepEqual(found, {
      ok: true,
      argv: [join(second, "claude")],
      path: join(second, "claude"),
    });
  });
});
