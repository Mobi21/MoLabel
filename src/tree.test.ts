import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT_STOPPED, runCli } from "./cli.ts";
import { loadConfig } from "./config.ts";
import { makePlan } from "./plan.ts";
import { CASES_TEXT, configText, withProject } from "./project.test-data.ts";
import { runPlan } from "./runner.ts";
import { Store } from "./store.ts";

/**
 * An agent that starts a grandchild holding its stderr open for 30 s, and records both
 * process ids in `pids`. On Windows the grandchild is detached, or Node would end it with
 * its parent. With `hang`, the agent waits too; without it, the agent exits at once and the
 * grandchild outlives it.
 */
function treeAgent(pids: string, hang: boolean): string {
  return `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
  stdio: ["ignore", "ignore", "inherit"],
  detached: process.platform === "win32",
  windowsHide: true,
});
writeFileSync(join(${JSON.stringify(pids)}, String(grandchild.pid)), "");
writeFileSync(join(${JSON.stringify(pids)}, String(process.pid)), "");
${hang ? "setTimeout(() => {}, 30_000);" : "process.exit(0);"}
`;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(condition: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

/** Runs `use` with a folder for process ids, and kills whatever is left in it afterwards. */
async function withPids<T>(use: (pids: string, listed: () => number[]) => Promise<T>): Promise<T> {
  const pids = mkdtempSync(join(tmpdir(), "molabel-pids-"));
  const listed = () => readdirSync(pids).map(Number);
  try {
    return await use(pids, listed);
  } finally {
    for (const pid of listed()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    rmSync(pids, { recursive: true, force: true });
  }
}

test("a timeout ends the command's whole process tree", async () => {
  await withPids(async (pids, listed) => {
    await withProject(
      {
        "molabel.toml": configText({
          run: [process.execPath, "{project}/agent.mjs"],
          timeout: 1,
          concurrency: 4,
        }),
        "cases.jsonl": CASES_TEXT,
        "agent.mjs": treeAgent(pids, false),
      },
      async (directory) => {
        const store = new Store(join(directory, ".molabel"));
        try {
          const config = loadConfig(directory);
          const started = Date.now();
          await runPlan(
            makePlan(config, [], { heldOut: false, discarded: new Set() }),
            config,
            () => ({ project: directory, failureNote: null }),
            store,
          );
          const took = Date.now() - started;
          const trials = store.list("trial").map((entry) => entry.record);
          assert.equal(trials.length, 4);
          assert.ok(trials.every((trial) => trial.status === "failed"));
          assert.ok(trials.every((trial) => trial.reason === "timed out after 1 s"));
          assert.ok(took < 15_000, `the run took ${took} ms`);
          assert.equal(listed().length, 8);
          assert.ok(
            await waitFor(() => listed().every((pid) => !alive(pid)), 5000),
            "a grandchild outlived the timeout",
          );
        } finally {
          store.close();
        }
      },
    );
  });
});

test("stopping a run ends every running command's tree and stores none of their trials", async () => {
  await withPids(async (pids, listed) => {
    await withProject(
      {
        "molabel.toml": configText({
          run: [process.execPath, "{project}/agent.mjs"],
          timeout: 20,
          concurrency: 2,
        }),
        "cases.jsonl": CASES_TEXT,
        "agent.mjs": treeAgent(pids, true),
      },
      async (directory) => {
        const store = new Store(join(directory, ".molabel"));
        try {
          const config = loadConfig(directory);
          const stop = new AbortController();
          const started = Date.now();
          const running = runPlan(
            makePlan(config, [], { heldOut: false, discarded: new Set() }),
            config,
            () => ({ project: directory, failureNote: null }),
            store,
            () => {},
            stop.signal,
          );
          assert.ok(await waitFor(() => listed().length === 4, 10_000), "the agents did not start");
          stop.abort();
          const summary = await running;
          const took = Date.now() - started;
          assert.ok(took < 15_000, `the run took ${took} ms`);
          assert.equal(summary.ran, 0);
          assert.equal(store.list("trial").length, 0);
          assert.ok(
            await waitFor(() => listed().every((pid) => !alive(pid)), 5000),
            "a process outlived the stop",
          );
        } finally {
          store.close();
        }
      },
    );
  });
});

/** A project whose agent hangs with a grandchild, two at a time. */
function hangingProject(pids: string): Record<string, string> {
  return {
    "molabel.toml": configText({
      run: [process.execPath, "{project}/agent.mjs"],
      timeout: 20,
      concurrency: 2,
    }),
    "cases.jsonl": CASES_TEXT,
    "agent.mjs": treeAgent(pids, true),
  };
}

test("a stopped run --go exits 130 and says how to resume", async () => {
  await withPids(async (pids, listed) => {
    await withProject(hangingProject(pids), async (directory) => {
      const stop = new AbortController();
      const running = runCli(["run", "--go"], { cwd: directory, stop: stop.signal });
      assert.ok(await waitFor(() => listed().length === 4, 10_000), "the agents did not start");
      stop.abort();
      const result = await running;
      assert.equal(result.exitCode, EXIT_STOPPED);
      assert.equal(
        result.stderr,
        "molabel: stopped after storing 0 trials. Run the same command to resume.\n",
      );
      assert.ok(await waitFor(() => listed().every((pid) => !alive(pid)), 5000));
    });
  });
});

test("Ctrl+C ends every running command's tree", {
  skip: process.platform === "win32" && "Windows has no SIGINT to send to one process",
}, async () => {
  await withPids(async (pids, listed) => {
    await withProject(hangingProject(pids), async (directory) => {
      const bin = fileURLToPath(new URL("./bin.ts", import.meta.url));
      const molabel = spawn(process.execPath, [bin, "run", "--go"], {
        cwd: directory,
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      molabel.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const closed = new Promise<number | null>((resolve) => molabel.once("close", resolve));
      assert.ok(await waitFor(() => listed().length === 4, 10_000), "the agents did not start");
      molabel.kill("SIGINT");
      assert.equal(await closed, EXIT_STOPPED, stderr);
      assert.ok(await waitFor(() => listed().every((pid) => !alive(pid)), 5000));
    });
  });
});
