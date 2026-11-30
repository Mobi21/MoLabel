// Writes cases.jsonl: 50 two-digit additions in 12 groups of unequal size, plus 4 cases in
// the sealed test split. Exactly 10 of the 50 need a carry, which is where the "sloppy" variant goes wrong.
// Deterministic: running it again writes the same file.
//
//   node fixtures/toy-agent/make-cases.mjs
import { writeFileSync } from "node:fs";

const GROUP_SIZES = [10, 8, 6, 5, 4, 4, 3, 3, 2, 2, 2, 1];

let seed = 20261128;
function digit(below) {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
  return Math.floor(seed / 65536) % below;
}

/** Two numbers whose sum carries from the ones place exactly when `carry` is set, never beyond. */
function addition(carry) {
  const onesA = carry ? 1 + digit(9) : digit(10);
  const onesB = carry ? 10 - onesA + digit(onesA) : digit(10 - onesA);
  const tensA = 1 + digit(carry ? 7 : 8);
  const tensB = 1 + digit(9 - tensA - (carry ? 1 : 0));
  return [tensA * 10 + onesA, tensB * 10 + onesB];
}

const lines = [];
let index = 0;
for (const [groupIndex, size] of GROUP_SIZES.entries()) {
  const group = `g${String(groupIndex + 1).padStart(2, "0")}`;
  for (let member = 0; member < size; member += 1) {
    index += 1;
    const [a, b] = addition(index % 5 === 3);
    lines.push({
      id: `c${String(index).padStart(2, "0")}`,
      family: `${group}-f${Math.floor(member / 2) + 1}`,
      group,
      input: `${a} + ${b}`,
      key: String(a + b),
    });
  }
}
for (let held = 1; held <= 4; held += 1) {
  const [a, b] = addition(held === 1);
  const group = `g${String(held).padStart(2, "0")}`;
  lines.push({
    id: `h${held}`,
    family: `${group}-held${held}`,
    group,
    input: `${a} + ${b}`,
    key: String(a + b),
    split: "test",
  });
}

writeFileSync(
  new URL("cases.jsonl", import.meta.url),
  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
);
