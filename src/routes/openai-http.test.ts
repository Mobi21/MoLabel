import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { DEFAULT_ROUTE_TIMEOUT_S } from "./index.ts";
import { openaiHttpRoute } from "./openai-http.ts";
import type { Answer, RouteSettings } from "./types.ts";

const KEY = "sk-test-planted-secret-91c2";

type Handler = (request: IncomingMessage, body: string, response: ServerResponse) => void;

/** Starts a local server that answers with `handler`, and closes it after `use`. */
async function withServer<T>(handler: Handler, use: (url: string) => Promise<T>): Promise<T> {
  const open = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    open.add(response);
    response.on("close", () => open.delete(response));
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => handler(request, body, response));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
  } finally {
    for (const response of open) {
      response.destroy();
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function settings(url: string, rest: Partial<RouteSettings> = {}): RouteSettings {
  return {
    name: "local",
    type: "openai-http",
    model: "llama-test",
    url,
    keyEnv: "TEST_LLM_KEY",
    script: null,
    command: null,
    timeoutS: DEFAULT_ROUTE_TIMEOUT_S,
    ...rest,
  };
}

const ENV = { TEST_LLM_KEY: KEY };

function json(response: ServerResponse, status: number, value: unknown, headers = {}): void {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(value));
}

function message(answer: Answer): string {
  return answer.ok ? "" : `${answer.kind}: ${answer.message}`;
}

test("openai-http sends the prompt, model and key, and reads the reply, usage and limits", async () => {
  let seen: { auth: string | undefined; body: unknown } | null = null;
  await withServer(
    (request, body, response) => {
      seen = { auth: request.headers.authorization, body: JSON.parse(body) };
      json(
        response,
        200,
        {
          choices: [{ message: { role: "assistant", content: "ready" } }],
          usage: { prompt_tokens: 14, completion_tokens: 1 },
        },
        { "x-ratelimit-remaining-requests": "99", "x-ratelimit-remaining-tokens": "40000" },
      );
    },
    async (url) => {
      const route = openaiHttpRoute(settings(url), ENV);
      assert.equal(await route.limits(), "unknown");
      const answer = await route.ask("Say ready", { timeoutMs: 5_000 });
      assert.ok(answer.ok, message(answer));
      assert.equal(answer.text, "ready");
      assert.deepEqual(answer.usage, { inputTokens: 14, outputTokens: 1, costUsd: null });
      assert.deepEqual(seen, {
        auth: `Bearer ${KEY}`,
        body: { model: "llama-test", messages: [{ role: "user", content: "Say ready" }] },
      });
      assert.equal(await route.limits(), "99 requests left, 40000 tokens left");
    },
  );
});

test("openai-http reads HTTP errors by kind and never repeats the key", async () => {
  const replies: Record<string, [number, unknown]> = {
    "401": [401, { error: { message: `bad key ${KEY}` } }],
    "429": [429, { error: { message: "rate limit reached" } }],
    "500": [500, { error: { message: "server fell over" } }],
    garbage: [200, "not json"],
    empty: [200, { choices: [] }],
  };
  await withServer(
    (_request, body, response) => {
      const prompt = (JSON.parse(body) as { messages: { content: string }[] }).messages[0]?.content;
      const [status, value] = replies[prompt ?? ""] ?? [404, {}];
      if (typeof value === "string") {
        response.writeHead(status);
        response.end(value);
        return;
      }
      json(response, status, value);
    },
    async (url) => {
      const route = openaiHttpRoute(settings(url), ENV);
      const ask = async (prompt: string) => message(await route.ask(prompt, { timeoutMs: 5_000 }));
      const unauthorized = await ask("401");
      assert.match(unauthorized, /^logged-out: HTTP 401/);
      assert.doesNotMatch(unauthorized, new RegExp(KEY));
      assert.match(unauthorized, /\*\*\*/);
      assert.match(await ask("429"), /^limit: HTTP 429/);
      assert.match(await ask("500"), /^error: HTTP 500: .*server fell over/);
      assert.match(await ask("garbage"), /^malformed: /);
      assert.match(await ask("empty"), /^malformed: /);
    },
  );
});

test("openai-http gives a timeout on a slow reply within its limit", async () => {
  await withServer(
    () => {
      // Never answers; the server closes the connection after the test.
    },
    async (url) => {
      const route = openaiHttpRoute(settings(url), ENV);
      const startedAt = Date.now();
      const answer = await route.ask("slow", { timeoutMs: 400 });
      assert.match(message(answer), /^timeout: /);
      assert.ok(Date.now() - startedAt < 3_000);
    },
  );
});

test("openai-http detects a missing key, a refused key, an unreachable endpoint and no model", async () => {
  await withServer(
    (request, _body, response) => {
      if (request.headers.authorization !== `Bearer ${KEY}`) {
        json(response, 401, {});
        return;
      }
      json(response, 200, { data: [{ id: "llama-a" }, { id: "llama-b" }] });
    },
    async (url) => {
      assert.deepEqual(await openaiHttpRoute(settings(url), {}).detect(), {
        installed: true,
        version: null,
        login: "not logged in",
        detail: "TEST_LLM_KEY is not set",
      });
      const refused = await openaiHttpRoute(settings(url), { TEST_LLM_KEY: "wrong" }).detect();
      assert.equal(refused.installed && refused.login, "not logged in");
      const good = await openaiHttpRoute(settings(url), ENV).detect();
      assert.equal(good.installed && good.login, "logged in");
      const noModel = await openaiHttpRoute(settings(url, { model: null }), ENV).ask("x", {
        timeoutMs: 5_000,
      });
      assert.equal(
        message(noModel),
        "error: no model named; set model in [routes.local]; it serves llama-a, llama-b",
      );
    },
  );
  const closed = await withServer(
    () => {},
    async (url) => url,
  );
  assert.equal((await openaiHttpRoute(settings(closed), ENV).detect()).installed, false);
});
