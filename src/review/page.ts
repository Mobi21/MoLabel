/**
 * The review page: one self-contained HTML file. Its script and style run only by the nonce
 * the server puts in its Content-Security-Policy. It reads the token from the address's
 * fragment, removes the fragment from the address bar, and sends the token as a header on
 * every request. Every output is inserted with textContent, never as HTML.
 */
export function reviewPage(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>MoLabel review</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; --fg: #1d1d1f; --bg: #fafaf8; --muted: #6b6b70; --line: #d9d9d6; --box: #ffffff; --accent: #2f6f4f; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e9e9e6; --bg: #161617; --muted: #a0a0a4; --line: #38383b; --box: #1f1f21; --accent: #7fc8a0; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }
  main { max-width: 880px; margin: 0 auto; padding: 24px 16px 48px; }
  header { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; color: var(--muted); font-size: 14px; }
  h1 { font-size: 20px; margin: 16px 0 12px; font-weight: 600; }
  pre { white-space: pre-wrap; word-break: break-word; background: var(--box); border: 1px solid var(--line); border-radius: 8px; padding: 14px; margin: 0 0 12px; font: 14px/1.5 ui-monospace, monospace; max-height: 55vh; overflow: auto; }
  .label { color: var(--muted); font-size: 13px; margin: 8px 0 4px; }
  .keys { display: flex; flex-wrap: wrap; gap: 8px; margin: 14px 0; }
  button { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--line); background: var(--box); color: var(--fg); cursor: pointer; }
  button:focus-visible, textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  kbd { font: 12px ui-monospace, monospace; border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 4px; padding: 0 5px; margin-right: 6px; }
  textarea { width: 100%; min-height: 56px; font: inherit; padding: 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--box); color: var(--fg); }
  .options { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
  .previous { color: var(--accent); font-size: 14px; min-height: 1.5em; }
  .message { color: var(--muted); }
</style>
</head>
<body>
<main>
  <header><span>MoLabel review</span><span id="left"></span></header>
  <section id="item" hidden>
    <h1 id="question"></h1>
    <div id="single"><div class="label">Output</div><pre id="output"></pre></div>
    <div id="options" class="options"></div>
    <div id="key-box" hidden><div class="label">Reference answer</div><pre id="key"></pre></div>
    <div class="previous" id="previous"></div>
    <div class="keys" id="keys"></div>
    <div class="label">Note (optional; Esc leaves the note)</div>
    <textarea id="note" maxlength="1000"></textarea>
  </section>
  <section id="done" hidden>
    <h1>Nothing left to review.</h1>
    <p class="message">Every item has an answer. <kbd>u</kbd> goes back one to change it.</p>
    <button id="close" type="button">Close review</button>
  </section>
  <p class="message" id="status"></p>
</main>
<script nonce="${nonce}">
"use strict";
const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
const headers = { "x-molabel-token": token };
const $ = (id) => document.getElementById(id);
let current = null;
const history_ = [];

async function call(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    referrerPolicy: "no-referrer",
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(response.status === 403 ? "refused: open the address MoLabel printed" : "HTTP " + response.status);
  }
  return response.json();
}

function key(label, keyName, answer) {
  const button = document.createElement("button");
  button.type = "button";
  const kbd = document.createElement("kbd");
  kbd.textContent = keyName;
  button.append(kbd, document.createTextNode(label));
  button.addEventListener("click", () => send(answer));
  return button;
}

function show(state) {
  $("left").textContent = state.left + " of " + state.total + " left";
  current = state.item;
  $("item").hidden = current === null;
  $("done").hidden = current !== null;
  if (current === null) { $("close").focus(); return; }
  $("question").textContent = current.question;
  const pick = current.options !== null;
  $("single").hidden = pick;
  $("output").textContent = pick ? "" : current.output;
  const options = $("options");
  options.replaceChildren();
  if (pick) {
    for (const option of current.options) {
      const box = document.createElement("div");
      const label = document.createElement("div");
      label.className = "label";
      label.textContent = "Output " + option.label;
      const text = document.createElement("pre");
      text.textContent = option.text;
      box.append(label, text);
      options.append(box);
    }
  }
  $("key-box").hidden = current.key === null;
  $("key").textContent = current.key === null ? "" : current.key;
  $("note").value = current.previous === null ? "" : (current.previous.note || "");
  $("previous").textContent = current.previous === null ? "" : "Answered before: " + current.previous.answer + ". A new answer replaces it.";
  const keys = $("keys");
  keys.replaceChildren();
  if (pick) {
    current.options.forEach((option, index) => keys.append(key(option.label + " is better", option.label.toLowerCase(), index)));
    keys.append(key("the same", "=", "same"));
  } else if (current.scale === null) {
    keys.append(key("pass", "y", "yes"), key("fail", "n", "no"));
  } else {
    for (let score = current.scale.min; score <= current.scale.max; score += 1) {
      keys.append(key(String(score), String(score), score));
    }
  }
  keys.append(key("cannot say", "s", "skip"));
  if (history_.length > 0) {
    const back = key("back one", "u", null);
    back.onclick = null;
    back.addEventListener("click", back_);
    keys.append(back);
  }
  document.activeElement && document.activeElement.blur();
}

async function send(answer) {
  if (current === null || answer === null) return;
  const note = $("note").value.trim();
  try {
    const state = await call("POST", "/api/answer", { id: current.id, answer, note: note === "" ? null : note });
    if (!history_.includes(current.id)) history_.push(current.id);
    $("status").textContent = "";
    show(state);
  } catch (error) { $("status").textContent = String(error.message); }
}

async function back_() {
  const id = history_.pop();
  if (id === undefined) return;
  try { show(await call("GET", "/api/item/" + encodeURIComponent(id))); } catch (error) { $("status").textContent = String(error.message); }
}

document.addEventListener("keydown", (event) => {
  if (event.target === $("note")) {
    if (event.key === "Escape") $("note").blur();
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === "u") { back_(); return; }
  if (current === null) return;
  const pick = current.options !== null;
  const letter = pick ? current.options.findIndex((option) => option.label.toLowerCase() === event.key) : -1;
  if (event.key === "s") send("skip");
  else if (pick && letter !== -1) send(letter);
  else if (pick && event.key === "=") send("same");
  else if (pick) return;
  else if (current.scale === null && event.key === "y") send("yes");
  else if (current.scale === null && event.key === "n") send("no");
  else if (current.scale !== null && /^[0-9]$/.test(event.key)) {
    const score = Number(event.key);
    if (score >= current.scale.min && score <= current.scale.max) send(score);
  } else return;
  event.preventDefault();
});

$("close").addEventListener("click", async () => {
  try { await call("POST", "/api/close", {}); } catch {}
  $("done").replaceChildren(Object.assign(document.createElement("p"), { textContent: "Review closed. You can close this tab." }));
});

call("GET", "/api/next").then(show, (error) => { $("status").textContent = String(error.message); });
</script>
</body>
</html>
`;
}
