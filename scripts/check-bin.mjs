// Runs the installed `molabel` command the way a user would and checks what it prints.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const printed = execSync("molabel --version", { encoding: "utf8" });
if (
  printed !==
  `${version}
`
) {
  console.error(
    `molabel --version printed ${JSON.stringify(printed)}, expected ${JSON.stringify(`${version}
`)}`,
  );
  process.exit(1);
}
console.log(`installed molabel prints ${version}`);
