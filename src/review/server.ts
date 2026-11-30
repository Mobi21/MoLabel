import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Config } from "../config.ts";
import { reviewerGrader } from "../person.ts";
import { keyOf, RECORD_VERSION, type ReviewRecord, type VerdictRecord } from "../records.ts";
import type { Store } from "../store.ts";
import { reviewPage } from "./page.ts";
import {
  answerValue,
  buildQueue,
  currentAnswers,
  masked,
  pickOrder,
  type QueueItem,
  type Shown,
  shuffled,
} from "./queue.ts";

/** The header the page sends its token in. */
export const TOKEN_HEADER = "x-molabel-token";
const BODY_LIMIT = 64 * 1024;
const NOTE_LIMIT = 1000;

export interface ReviewOptions {
  readonly config: Config;
  readonly store: Store;
  readonly reviewer: string;
  /** The shuffle's seed; a random one when absent. It is stored either way. */
  readonly seed?: number;
  /** Stop after this many answers. */
  readonly limit?: number | null;
  /** One line per event. Never given the token. */
  readonly log?: (line: string) => void;
  readonly stop?: AbortSignal;
}

export interface ReviewSession {
  /** The address to open: the token is after the `#`, so it never reaches the server. */
  readonly url: string;
  readonly port: number;
  readonly token: string;
  readonly seed: number;
  readonly total: number;
  /** Settles when the review ends: closed by the page, at the limit, or stopped. */
  readonly ended: Promise<{
    readonly answered: number;
    readonly why: "closed" | "limit" | "stopped";
  }>;
  close(): Promise<void>;
}

/** What the page sees of an item: no variant name, key, trial number or path. */
export interface ItemPayload {
  readonly id: string;
  readonly question: string;
  readonly answer: "pass_fail" | "scale" | "pick";
  readonly scale: { readonly min: number; readonly max: number } | null;
  /** The output to assess, or null for a pick. */
  readonly output: string | null;
  /** For a pick, the outputs in the order shown, labelled only A, B, C and on. */
  readonly options: readonly { readonly label: string; readonly text: string }[] | null;
  readonly key: string | null;
  readonly previous: { readonly answer: string; readonly note: string | null } | null;
}

export interface QueueState {
  readonly total: number;
  readonly left: number;
  readonly item: ItemPayload | null;
}

function securityHeaders(nonce: string): Record<string, string> {
  return {
    "content-security-policy": [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      "connect-src 'self'",
      "img-src 'none'",
      "font-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-src 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cache-control": "no-store",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
  };
}

function sameToken(given: string | string[] | undefined, token: string): boolean {
  if (typeof given !== "string") {
    return false;
  }
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const LABELS = "ABCDEFGHI";

function shownAnswer(verdict: VerdictRecord): string {
  const value = verdict.value;
  if (value.type === "pick") {
    return LABELS[value.index] ?? "?";
  }
  if (value.type === "same") {
    return "the same";
  }
  if (value.type === "na") {
    return "does not apply";
  }
  return value.type === "score"
    ? String(value.score)
    : value.type === "unknown"
      ? "cannot say"
      : value.type === "yes"
        ? "pass"
        : "fail";
}

/**
 * Serves the review page on 127.0.0.1 at a random free port. Every request must name this
 * host and port, and come from no other origin; every /api request must carry the token. A
 * request that fails a check gets an empty 403. GET never changes anything.
 */
export async function startReview(options: ReviewOptions): Promise<ReviewSession> {
  const { config, store, reviewer } = options;
  const log = options.log ?? (() => {});
  const token = randomBytes(32).toString("base64url");
  const nonce = randomBytes(18).toString("base64");
  const seed = options.seed ?? randomInt(0, 2 ** 31);
  const { items, noOutput } = buildQueue(config, store);
  const order = shuffled(items, seed);
  const byId = new Map(order.map((item) => [item.id, item]));
  const graders = new Map(
    [...new Set(order.map((item) => item.check))].map((check) => {
      const grader = reviewerGrader(check, reviewer);
      return [check.name, { record: grader, key: keyOf(grader) }];
    }),
  );
  const session: ReviewRecord = {
    v: RECORD_VERSION,
    kind: "review",
    split: config.split,
    cases: config.cases.map((entry) => entry.key),
    reviewer,
    seed,
    checks: [...new Set(order.map((item) => item.check.key))],
    at: new Date().toISOString(),
  };
  // A trial that wrote no stage has nothing to show; its slot is unknown, under the check's
  // own person grader, so it does not wait for a person for ever.
  const missing: VerdictRecord[] = noOutput.map((wanted) => ({
    ...wanted.verdict,
    value: { type: "unknown", reason: `the trial wrote no ${wanted.check.stage} stage` },
  }));
  store.commit({
    records: [
      ...[...graders.values()].map((grader) => grader.record),
      ...config.checks
        .filter((check) => check.test.type === "person")
        .flatMap((check) => [check.record, check.grader]),
      session,
      ...missing.filter((verdict) => !store.has("verdict", keyOf(verdict))),
    ],
  });

  let answers = currentAnswers(config, store);
  let answered = 0;
  /**
   * The outputs in the order shown: for a pick answered before, the order it was answered in,
   * so a correction's index means the same; otherwise the order the seed gives.
   */
  const shownFor = (item: QueueItem): readonly Shown[] => {
    if (item.check.test.answer !== "pick") {
      return item.outputs;
    }
    const previous = answers.get(item.item);
    if (previous !== undefined) {
      const order = previous.outputs.map((output) =>
        item.outputs.find((entry) => entry.output === output),
      );
      if (order.every((entry) => entry !== undefined)) {
        return order as Shown[];
      }
    }
    return pickOrder(item, seed);
  };
  const payload = (item: QueueItem): ItemPayload => {
    const previous = answers.get(item.item);
    const test = item.check.test;
    const shown = shownFor(item);
    const pick = test.answer === "pick";
    return {
      id: item.id,
      question: masked(test.question, config.mask),
      answer: test.answer,
      scale: test.scale,
      output: pick ? null : masked(shown[0]?.text ?? "", config.mask),
      options: pick
        ? shown.map((entry, index) => ({
            label: LABELS[index] as string,
            text: masked(entry.text, config.mask),
          }))
        : null,
      key: item.key === null ? null : masked(item.key, config.mask),
      previous:
        previous === undefined ? null : { answer: shownAnswer(previous), note: previous.note },
    };
  };
  const state = (): QueueState => {
    const next = order.find((item) => !answers.has(item.item));
    return {
      total: order.length,
      left: order.filter((item) => !answers.has(item.item)).length,
      item: next === undefined ? null : payload(next),
    };
  };

  let finish: (why: "closed" | "limit" | "stopped") => void = () => {};
  const ended = new Promise<{ answered: number; why: "closed" | "limit" | "stopped" }>(
    (resolve) => {
      finish = (why) => resolve({ answered, why });
    },
  );

  const answer = (body: unknown): QueueState | null => {
    const { id, answer: given, note } = (body ?? {}) as Record<string, unknown>;
    const item = typeof id === "string" ? byId.get(id) : undefined;
    if (item === undefined) {
      return null;
    }
    const shown = shownFor(item);
    const value = answerValue(given, item.check, shown.length);
    if (
      typeof value === "string" ||
      (note !== null && note !== undefined && typeof note !== "string")
    ) {
      return null;
    }
    const grader = graders.get(item.check.name);
    if (grader === undefined) {
      return null;
    }
    const before = answers.get(item.item);
    const revision = before === undefined ? 1 : (before.revision ?? 1) + 1;
    const verdict: VerdictRecord = {
      ...item.base,
      outputs: shown.map((entry) => entry.output),
      grader: grader.key,
      value,
      note:
        typeof note === "string" && note.trim() !== "" ? note.trim().slice(0, NOTE_LIMIT) : null,
      ...(revision === 1 ? {} : { revision }),
    };
    store.commit({ records: [verdict] });
    answers = currentAnswers(config, store);
    answered += 1;
    log(`answered ${answered}${revision > 1 ? " (a correction)" : ""}; ${state().left} left`);
    return state();
  };

  const server = createServer();
  let port = 0;
  const headers = securityHeaders(nonce);
  const send = (
    response: ServerResponse,
    status: number,
    type: string | null,
    body: string,
  ): void => {
    response.writeHead(status, {
      ...headers,
      ...(type === null ? {} : { "content-type": type }),
      "content-length": Buffer.byteLength(body),
    });
    response.end(body);
  };
  const refuse = (response: ServerResponse): void => send(response, 403, null, "");
  const json = (response: ServerResponse, value: unknown): void =>
    send(response, 200, "application/json; charset=utf-8", JSON.stringify(value));
  const allowed = (request: IncomingMessage): boolean => {
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!hosts.includes(request.headers.host ?? "")) {
      return false;
    }
    const origin = request.headers.origin;
    return origin === undefined || hosts.some((host) => origin === `http://${host}`);
  };
  const readBody = (request: IncomingMessage): Promise<unknown> =>
    new Promise((resolve) => {
      let size = 0;
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= BODY_LIMIT) {
          chunks.push(chunk);
        }
      });
      request.on("end", () => {
        if (size > BODY_LIMIT) {
          resolve(undefined);
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          resolve(undefined);
        }
      });
      request.on("error", () => resolve(undefined));
    });

  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const path = (request.url ?? "/").split("?")[0] as string;
      if (!allowed(request)) {
        refuse(response);
        return;
      }
      if (path === "/" && request.method === "GET") {
        send(response, 200, "text/html; charset=utf-8", reviewPage(nonce));
        return;
      }
      if (!path.startsWith("/api/") || !sameToken(request.headers[TOKEN_HEADER], token)) {
        refuse(response);
        return;
      }
      if (request.method === "GET" && path === "/api/next") {
        json(response, state());
        return;
      }
      if (request.method === "GET" && path.startsWith("/api/item/")) {
        const item = byId.get(decodeURIComponent(path.slice("/api/item/".length)));
        if (item === undefined) {
          send(response, 404, null, "");
          return;
        }
        json(response, { ...state(), item: payload(item) });
        return;
      }
      const isJson = (request.headers["content-type"] ?? "").startsWith("application/json");
      if (request.method !== "POST" || !isJson) {
        refuse(response);
        return;
      }
      const body = await readBody(request);
      if (path === "/api/answer") {
        const next = answer(body);
        if (next === null) {
          send(response, 400, null, "");
          return;
        }
        json(response, next);
        if (options.limit != null && answered >= options.limit) {
          finish("limit");
        }
        return;
      }
      if (path === "/api/close") {
        json(response, { closed: true });
        finish("closed");
        return;
      }
      refuse(response);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  const onStop = () => finish("stopped");
  options.stop?.addEventListener("abort", onStop, { once: true });
  const close = async (): Promise<void> => {
    options.stop?.removeEventListener("abort", onStop);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  void ended.then(close);
  log(`serving ${order.length} items to review, reviewer ${reviewer}`);
  return {
    url: `http://127.0.0.1:${port}/#${token}`,
    port,
    token,
    seed,
    total: order.length,
    ended,
    close,
  };
}
