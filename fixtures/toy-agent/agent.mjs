// A stand-in for an agent. It reads "A + B" from MOLABEL_INPUT and writes the sum to the
// "answer" stage. With the setting carry = false it adds digit by digit and drops every
// carry, so it is wrong on exactly the cases that need one. It reports how many carries it
// made in the "usage" stage, as a measurement.
//
// For the resume test: with TOY_SIGNAL_DIR and TOY_HANG_AFTER=N set, the call after the
// Nth writes TOY_SIGNAL_DIR/signal holding its process id and then hangs. With concurrency 1
// the runner starts a call only after the previous trial is stored, so the signal means
// exactly N trials are stored.
import { closeSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function claimCallNumber(directory) {
  for (let number = 1; ; number += 1) {
    try {
      closeSync(openSync(join(directory, `call-${number}`), "wx"));
      return number;
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
    }
  }
}

const signalDirectory = process.env.TOY_SIGNAL_DIR;
if (signalDirectory) {
  const hangAfter = Number(process.env.TOY_HANG_AFTER);
  if (claimCallNumber(signalDirectory) === hangAfter + 1) {
    const signal = join(signalDirectory, "signal");
    writeFileSync(`${signal}.tmp`, String(process.pid));
    renameSync(`${signal}.tmp`, signal);
    await new Promise((resolve) => setTimeout(resolve, 120_000));
    process.exit(1);
  }
}

const settings = JSON.parse(process.env.MOLABEL_SETTINGS);
const [a, b] = readFileSync(process.env.MOLABEL_INPUT, "utf8").split("+").map(Number);

function addWithoutCarry(x, y) {
  let sum = 0;
  for (let place = 1; x > 0 || y > 0; place *= 10) {
    sum += (((x % 10) + (y % 10)) % 10) * place;
    x = Math.floor(x / 10);
    y = Math.floor(y / 10);
  }
  return sum;
}

const answer = settings.carry ? a + b : addWithoutCarry(a, b);
const carries = settings.carry ? Number(addWithoutCarry(a, b) !== a + b) : 0;
// Only the stages this case has: every declared stage unless the case lists its own.
const stages = JSON.parse(process.env.MOLABEL_STAGES ?? '["answer", "usage"]');
if (stages.includes("answer")) {
  writeFileSync(join(process.env.MOLABEL_OUTPUT, "answer"), String(answer));
}
if (stages.includes("usage")) {
  writeFileSync(join(process.env.MOLABEL_OUTPUT, "usage"), JSON.stringify({ carries }));
}
