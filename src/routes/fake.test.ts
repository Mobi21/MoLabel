import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeRoute } from "./fake.ts";
import { DEFAULT_ROUTE_TIMEOUT_S } from "./index.ts";
import type { Route } from "./types.ts";

async function withFake<T>(script: unknown, use: (route: Route) => Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), "molabel-fake-"));
  try {
    const file = join(folder, "replies.json");
    writeFileSync(file, typeof script === "string" ? script : JSON.stringify(script));
    return await use(
      fakeRoute({
        name: "fake",
        type: "fake",
        model: null,
        url: null,
        keyEnv: null,
        script: file,
        command: null,
        timeoutS: DEFAULT_ROUTE_TIMEOUT_S,
      }),
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const SCRIPT = {
  replies: [
    {
      when: "case-ok",
      text: '{"pass": true}',
      usage: { inputTokens: 12, outputTokens: 3, costUsd: 0 },
    },
    { when: "case-malformed", malformed: "<<not a reply>>" },
    { when: "case-error", error: "the model crashed" },
    { when: "case-limit", limit: "usage limit reached; resets at 15:00" },
    { when: "case-hang", hang: true },
    { text: "fallback" },
  ],
};

test("the fake route replays each scripted kind of reply", async () => {
  await withFake(SCRIPT, async (route) => {
    const ask = (prompt: string) => route.ask(prompt, { timeoutMs: 5_000 });
    const ok = await ask("judge case-ok please");
    assert.ok(ok.ok);
    assert.equal(ok.text, '{"pass": true}');
    assert.deepEqual(ok.usage, { inputTokens: 12, outputTokens: 3, costUsd: 0 });
    assert.deepEqual(
      await Promise.all(["case-malformed", "case-error", "case-limit"].map(ask)).then((answers) =>
        answers.map((answer) => (answer.ok ? "ok" : `${answer.kind}: ${answer.message}`)),
      ),
      [
        "malformed: <<not a reply>>",
        "error: the model crashed",
        "limit: usage limit reached; resets at 15:00",
      ],
    );
    const other = await ask("anything else");
    assert.ok(other.ok);
    assert.equal(other.text, "fallback");
    assert.deepEqual(other.usage, { inputTokens: null, outputTokens: null, costUsd: null });
  });
});

test("a scripted hang gives a timeout at the limit, and a stop ends it at once", async () => {
  await withFake(SCRIPT, async (route) => {
    const hung = await route.ask("case-hang", { timeoutMs: 300 });
    assert.equal(hung.ok, false);
    assert.equal(hung.ok ? null : hung.kind, "timeout");
    assert.ok(hung.seconds >= 0.25, `${hung.seconds}`);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    const stopped = await route.ask("case-hang", { timeoutMs: 60_000, stop: stop.signal });
    assert.equal(stopped.ok ? null : stopped.message, "stopped");
    assert.ok(stopped.seconds < 5);
  });
});

test("the fake route is installed when its script exists and needs no login", async () => {
  await withFake(SCRIPT, async (route) => {
    assert.deepEqual(await route.detect(), {
      installed: true,
      version: "fake",
      login: "not needed",
      detail: null,
    });
    assert.equal(await route.limits(), "unknown");
  });
  const missing = fakeRoute({
    name: "fake",
    type: "fake",
    model: null,
    url: null,
    keyEnv: null,
    script: join(tmpdir(), "molabel-no-such-script.json"),
    command: null,
    timeoutS: 1,
  });
  assert.equal((await missing.detect()).installed, false);
});

test("a wrong script is an error that names the problem", async () => {
  await withFake({ replies: [{ text: "a", error: "b" }] }, async (route) => {
    const answer = await route.ask("x", { timeoutMs: 1_000 });
    assert.match(
      answer.ok ? "" : answer.message,
      /must hold one of text, malformed, error, limit, hang/,
    );
  });
  await withFake("not json", async (route) => {
    const answer = await route.ask("x", { timeoutMs: 1_000 });
    assert.equal(answer.ok ? null : answer.kind, "error");
  });
  await withFake({ replies: [{ when: "only this", text: "a" }] }, async (route) => {
    const answer = await route.ask("x", { timeoutMs: 1_000 });
    assert.match(answer.ok ? "" : answer.message, /no scripted reply matches/);
  });
});
