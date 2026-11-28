import { readFileSync } from "node:fs";

export const EXIT_OK = 0;
export const EXIT_USAGE = 64;

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const USAGE = "Usage: molabel [--version] [--help]\n";

function packageVersion(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("version" in manifest) ||
    typeof manifest.version !== "string"
  ) {
    throw new Error("package.json has no version");
  }
  return manifest.version;
}

export function runCli(argv: readonly string[]): CliResult {
  const [first] = argv;
  if (first === "--version" || first === "-V") {
    return { exitCode: EXIT_OK, stdout: `${packageVersion()}\n`, stderr: "" };
  }
  if (first === undefined || first === "--help" || first === "-h") {
    return { exitCode: EXIT_OK, stdout: USAGE, stderr: "" };
  }
  return {
    exitCode: EXIT_USAGE,
    stdout: "",
    stderr: `molabel: unknown argument ${first}\n${USAGE}`,
  };
}
