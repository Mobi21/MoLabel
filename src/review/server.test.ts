import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../cli.ts";
import { loadConfig } from "../config.ts";
import { withProject } from "../project.test-data.ts";
import { Store } from "../store.ts";
import { buildQueue, shuffled } from "./queue.ts";
import { asPage, type Raw, raw, reviewFiles, VARIANTS, withReview } from "./review.test-data.ts";
import type { QueueState } from "./server.ts";

const SECURITY = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

function assertSecure(response: Raw): void {
  for (const [name, value] of Object.entries(SECURITY)) {
    assert.equal(response.headers[name], value, name);
  }
  const policy = String(response.headers["content-security-policy"]);
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
  assert.doesNotMatch(policy, /https?:|\*/, "no remote source");
}

/** Answers the whole queue as the page would, keeping every response. */
async function answerAll(
  session: Parameters<typeof asPage>[0],
  answer: (state: QueueState) => unknown,
) {
  const responses: Raw[] = [];
  const ids: string[] = [];
  let response = await raw(session.port, "/api/next", { headers: asPage(session) });
  responses.push(response);
  for (
    let state = JSON.parse(response.body) as QueueState;
    state.item !== null;
    state = JSON.parse(response.body)
  ) {
    ids.push(state.item.id);
    response = await raw(session.port, "/api/answer", {
      method: "POST",
      headers: asPage(session),
      body: { id: state.item.id, answer: answer(state), note: null },
    });
    assert.equal(response.status, 200, response.body);
    responses.push(response);
  }
  return { responses, ids };
}

test("a request without the token, with a wrong one, or from a foreign Host or Origin gets an empty 403", async () => {
  await withReview({}, async (session) => {
    const { port, token } = session;
    const refused = [
      await raw(port, "/api/next"),
      await raw(port, "/api/next", { headers: { "x-molabel-token": `${token}x` } }),
      await raw(port, "/api/next", {
        headers: { "x-molabel-token": token.replace(/.$/, (c) => (c === "a" ? "b" : "a")) },
      }),
      await raw(port, "/api/next", {
        headers: { "x-molabel-token": token, host: `evil.example:${port}` },
      }),
      await raw(port, "/api/next", {
        headers: { "x-molabel-token": token, host: `127.0.0.1:${port + 1}` },
      }),
      await raw(port, "/api/next", {
        headers: { "x-molabel-token": token, origin: "http://evil.example" },
      }),
      await raw(port, "/", { headers: { host: "evil.example" } }),
      await raw(port, "/api/answer", {
        method: "POST",
        headers: { origin: "http://evil.example", "x-molabel-token": token },
        body: {},
      }),
    ];
    for (const response of refused) {
      assert.equal(response.status, 403);
      assert.equal(response.body, "");
      assertSecure(response);
    }
    const page = await raw(port, "/");
    assert.equal(page.status, 200);
    assertSecure(page);
    const fine = await raw(port, "/api/next", { headers: asPage(session) });
    assert.equal(fine.status, 200);
    assertSecure(fine);
    const local = await raw(port, "/api/next", {
      headers: {
        ...asPage(session),
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
      },
    });
    assert.equal(local.status, 200);
  });
});

test("GET changes nothing, and a state change needs POST with JSON", async () => {
  await withReview({}, async (session, directory) => {
    const count = () => {
      const store = new Store(join(directory, ".molabel"));
      try {
        return store.all().length;
      } finally {
        store.close();
      }
    };
    const before = count();
    const next = JSON.parse(
      (await raw(session.port, "/api/next", { headers: asPage(session) })).body,
    ) as QueueState;
    assert.ok(next.item !== null);
    await raw(session.port, `/api/item/${next.item.id}`, { headers: asPage(session) });
    assert.equal(
      (await raw(session.port, "/api/answer", { headers: asPage(session) })).status,
      403,
    );
    assert.equal((await raw(session.port, "/api/close", { headers: asPage(session) })).status, 403);
    const form = await raw(session.port, "/api/answer", {
      method: "POST",
      headers: { ...asPage(session), "content-type": "application/x-www-form-urlencoded" },
    });
    assert.equal(form.status, 403);
    assert.equal(count(), before);
  });
});

test("outputs with script tags are data, the page inserts text only, and no variant reaches the page", async () => {
  await withReview({}, async (session, directory, logs) => {
    const page = await raw(session.port, "/");
    assert.doesNotMatch(page.body, /alert\(1\)|<b>bold/);
    assert.doesNotMatch(page.body, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    assert.match(page.body, /textContent/);
    const { responses, ids } = await answerAll(session, () => "yes");
    // Six cases on two variants, with three outputs shared: nine items.
    assert.equal(ids.length, 9);
    const outputs = responses
      .map((response) => (JSON.parse(response.body) as QueueState).item?.output)
      .filter((output): output is string => typeof output === "string");
    assert.ok(outputs.some((output) => output.includes("<script>alert(1)</script>")));
    assert.ok(outputs.some((output) => output.includes("</script><b>bold</b>")));
    const config = loadConfig(directory);
    const bytes = Buffer.concat(
      responses.map((response) => Buffer.from(JSON.stringify(response.headers) + response.body)),
    );
    const forbidden = [
      ...VARIANTS,
      ...config.variants.map((variant) => variant.key),
      ...config.variants.map((variant) => variant.key.slice(0, 12)),
      directory,
      directory.replaceAll("\\", "\\\\"),
      "SECRETWORD",
      session.token,
    ];
    for (const word of forbidden) {
      assert.equal(bytes.includes(Buffer.from(word)), false, `the responses hold ${word}`);
    }
    assert.ok(outputs.every((output) => output.includes("█".repeat("SECRETWORD".length))));
    for (const line of logs) {
      assert.equal(line.includes(session.token), false);
    }
    assert.ok(logs.length > 0);
  });
});

test("the order is the same for the same seed, and replays from the stored seed", async () => {
  let first: string[] = [];
  await withReview({ seed: 7 }, async (session, directory) => {
    first = (await answerAll(session, () => "yes")).ids;
    const store = new Store(join(directory, ".molabel"));
    try {
      const [review] = store.list("review").map((entry) => entry.record);
      assert.equal(review?.seed, 7);
      assert.equal(review?.reviewer, "tester");
      const replay = shuffled(
        buildQueue(loadConfig(directory), store).items,
        review?.seed ?? 0,
      ).map((item) => item.id);
      assert.deepEqual(replay, first);
    } finally {
      store.close();
    }
  });
  await withReview({ seed: 7 }, async (session) => {
    assert.deepEqual((await answerAll(session, () => "no")).ids, first);
  });
  await withReview({ seed: 8 }, async (session) => {
    assert.notDeepEqual((await answerAll(session, () => "no")).ids, first);
  });
});

test("a corrected answer is the one the report reads, and a scale score counts between 0 and 1", async () => {
  await withReview({ scale: true }, async (session, directory) => {
    const { ids } = await answerAll(session, (state) => (state.item?.scale === null ? "yes" : 4));
    assert.equal(ids.length, 18);
    // Every pass answer is corrected to fail.
    let response = await raw(session.port, "/api/next", { headers: asPage(session) });
    for (const id of ids) {
      response = await raw(session.port, `/api/item/${id}`, { headers: asPage(session) });
      const item = (JSON.parse(response.body) as QueueState).item;
      assert.ok(item !== null);
      assert.ok(item.previous !== null);
      if (item.scale === null) {
        assert.equal(item.previous.answer, "pass");
        const corrected = await raw(session.port, "/api/answer", {
          method: "POST",
          headers: asPage(session),
          body: { id, answer: "no", note: "changed my mind" },
        });
        assert.equal(corrected.status, 200);
      }
    }
    await session.close();
    const report = JSON.parse((await runCli(["report", "--json"], { cwd: directory })).stdout);
    const fine = report.checks.find((check: { name: string }) => check.name === "fine");
    assert.deepEqual(
      fine.variants.map((row: { yes: number; no: number }) => [row.yes, row.no]),
      [
        [0, 6],
        [0, 6],
      ],
    );
    const stars = report.checks.find((check: { name: string }) => check.name === "stars");
    assert.deepEqual(
      stars.variants.map((row: { yes: number }) => row.yes),
      [4.5, 4.5],
    );
    assert.match(stars.person, /a score counts as \(score - 1\) \/ 4, from 0 to 1/);
    const store = new Store(join(directory, ".molabel"));
    try {
      const corrections = store.list("verdict").filter((entry) => entry.record.revision === 2);
      assert.equal(corrections.length, 9);
      assert.ok(corrections.every((entry) => entry.record.note === "changed my mind"));
    } finally {
      store.close();
    }
  });
});

test('with people = "none" nothing is queued and status lists no step for a person', async () => {
  await withProject(reviewFiles({ people: "none" }), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const store = new Store(join(directory, ".molabel"));
    try {
      assert.deepEqual(buildQueue(loadConfig(directory), store).items, []);
    } finally {
      store.close();
    }
    const review = await runCli(["review"], { cwd: directory });
    assert.match(review.stdout, /people = "none", so every person check is skipped/);
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.equal(
      status.blockers.some((blocker: { kind: string }) => blocker.kind === "needs-person"),
      false,
    );
    assert.equal(status.final, true);
    assert.match(status.notes.join(" "), /Check fine is for a person and is skipped/);
    assert.match(status.claims[0].line, /^skipped: its check is for a person/);
  });
  await withProject(reviewFiles(), async (directory) => {
    await runCli(["run", "--go"], { cwd: directory });
    const status = JSON.parse((await runCli(["status", "--json"], { cwd: directory })).stdout);
    assert.deepEqual(
      status.blockers.map((blocker: { kind: string; next: string[] }) => [
        blocker.kind,
        blocker.next,
      ]),
      [["needs-person", ["molabel", "review"]]],
    );
  });
});
