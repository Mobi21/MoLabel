import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the stub CLI does when its arguments start with `when`. */
export interface StubReply {
  /** Matched against the arguments the route passes, joined by spaces. */
  readonly when: string;
  /** A file whose text is printed on stdout. */
  readonly stdoutFile?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  /** Start a child that never ends, write its pid to this file, and never end either. */
  readonly hangWithChild?: string;
}

/**
 * A stand-in CLI. It reads its input to the end first, as a real CLI does, so a route that left
 * the input open would hang it. Then it does what the first reply matching its arguments says,
 * and writes the input it got to `<stub>.input`.
 */
const STUB = `
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const [plan, ...args] = process.argv.slice(2);
const replies = JSON.parse(readFileSync(plan, "utf8"));
const joined = args.join(" ");
const reply = replies.find((entry) => joined.startsWith(entry.when));
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  writeFileSync(plan + ".input", input);
  if (reply === undefined) { process.stderr.write("stub: no reply for " + joined + "\\n"); process.exit(9); }
  if (reply.hangWithChild) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    writeFileSync(reply.hangWithChild, String(child.pid));
    setInterval(() => {}, 1000);
    return;
  }
  if (reply.stdoutFile) process.stdout.write(readFileSync(reply.stdoutFile, "utf8"));
  if (reply.stdout) process.stdout.write(reply.stdout);
  if (reply.stderr) process.stderr.write(reply.stderr);
  process.exitCode = reply.code ?? 0;
});
`;

export const RECORDED = join(import.meta.dirname, "recorded");

export function recorded(name: string): string {
  return join(RECORDED, name);
}

export function recordedText(name: string): string {
  return readFileSync(recorded(name), "utf8");
}

/** Runs `use` with the command that starts a stub CLI giving `replies`, and the stub's folder. */
export async function withStub<T>(
  replies: readonly StubReply[],
  use: (command: string[], folder: string) => Promise<T>,
): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), "molabel-stub-"));
  try {
    const script = join(folder, "stub.mjs");
    const plan = join(folder, "plan.json");
    writeFileSync(script, STUB);
    writeFileSync(plan, JSON.stringify(replies));
    return await use([process.execPath, script, plan], folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The input the stub last read. */
export function stubInput(folder: string): string {
  return readFileSync(join(folder, "plan.json.input"), "utf8");
}

/** Whether a process with this id is running. */
export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Waits up to `ms` for the process to end, and says whether it did. */
export async function ended(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isRunning(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isRunning(pid);
}
