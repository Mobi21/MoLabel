# MoLabel restart: build plan (version 3)

Written 28 November 2026. Status: waiting for Mobi's go. This file is the plan only. No code has been written.

Version 3 went through four rounds of independent review. The first two returned "not ready". The third and fourth returned "ready with changes", and those changes are applied. The edits made after round 4 have not been reviewed. The section "Review history" at the end says what each round found and what changed.

## What changes

MoLabel restarts as a small command-line tool that answers one question for an agent project: did this change make the system better, and how sure are we? Version 1 of the tool is twelve PRs. The first usable point is PR5, where `molabel compare main` works with code checks on any repo.

Background: `MOLABEL-RESTART-AUDIT.md`, `MOLABEL-MAPPING.md`, `MOLABEL-TOOL-RESEARCH.md`, `MOLABEL-VISION.md`.

## Works with no human review

A person is optional everywhere.

- A check involves a person only when the config says `by = "person"`. With no such check, `status` never waits for a person and `gate` never blocks on one.
- PR0 to PR9 need no person at all. PR10 and PR11 add the human page as an extra.
- The judge check in PR7 runs on known-answer items. Those can be written by a model and confirmed by a second judge.
- One setting, `people = "none"`, turns off every human step for a run. Checks marked for a person are skipped and listed as skipped.
- The report always says how each judge was checked: against human labels, against planted items only, or not at all.

## Testing cheaply

Three tiers. Every PR's required checks use the first two.

1. **Fake route, no cost.** A route named `fake` reads its replies from a script file. It is a real route, selectable in any config, so the whole command line runs against it: errors, the judge check, resume and regrade. All unit tests and CI use it.
2. **Cheap live route.** Live checks that need a real model use the OpenCode CLI on Mobi's OpenCode Go subscription. The default is `opencode-go/deepseek-v4.1-flash`, set by `MOLABEL_LIVE_ROUTE`. `npm run test:live` runs them. They are skipped with a clear message when the route is not logged in.
3. **Named routes.** Codex and Claude are exercised only by the PR6 and PR7 boxes that use those routes, with one small call each.

Measured on 28 November 2026 with a one-line judge question:

| Route | Time | Input tokens | Reported cost |
|---|---|---|---|
| `opencode-go/deepseek-v4.1-flash` | 1.7 s | 11,585 | 0 |
| `opencode-go/glm-5.3-flash` | 2.4 s | 13,006 | 0 |
| `opencode-go/qwen3.8-flash` | 2.4 s | 6 | 0 |
| `opencode/deepseek-v4.1-flash-free` | 1.3 s | 11,583 | 0 |
| `claude -p`, Haiku 5.5 | 4 s | not read | $0.0072 |
| `codex exec` | 7 s | 27,078 | not reported |

`opencode run` hangs when its input pipe is left open. Three calls each waited 120 s. With the input closed they answered in about a second. Every route closes the input of the CLI it starts.

## Settled by a run on this machine

| Question | Result | Decision |
|---|---|---|
| Does "wanted keys minus stored keys" give resume and regrade? | Killed at 37 of 100 trials. The same command ran the other 63. A third run did 0. A judge prompt edit regraded 100 and reran 0 | Content-keyed append-only store |
| Is built-in SQLite usable? | Node 24.22.1 loads `node:sqlite` with no experimental warning. 100,000 inserts took 82 ms | Use it. No native dependency |
| Does a hard kill corrupt the store? | A writer committing batches of 500 rows was force-killed three times. Each time the row count was a whole multiple of 500 and the integrity check passed | One transaction per record group |
| Is a git worktree cheap? | Add 322 ms, remove 126 ms on conversation-analysis | Use worktrees for refs other than the working tree |
| Do subscription CLIs work as judges with no API key? | Codex, Claude and OpenCode all returned a JSON verdict | Ship all three |
| Node or Python? | Startup 48 ms and 58 ms | TypeScript on Node 24. Speed does not decide it |
| Build on promptfoo? | 34.4 MB, 74 direct dependencies, 37 s first run, and it counted a judge that could not run as a failed test | Own runner |
| Does the interval contain the truth as often as it claims? | In a simulation with no real difference, the lab's bootstrap interval contained zero 84% to 94% of the time. A cluster-robust t interval contained it 93% to 95% | Decide with the t interval. It also needs no random numbers |
| What happens when one group dominates? | Eight groups of sizes 20,1,1,1,1,1,1,1, with every family in a group sharing one difference: the interval contained zero 40% of the time. With degrees of freedom from the effective number of groups it was 92% to 96% across nine size patterns | Use the effective number of groups for the degrees of freedom and for the small-sample rules |
| Do directory junctions work for linking dependencies on Windows? | A junction to a `node_modules` folder was read through, then removed without touching the target | Use junctions on Windows |
| Is the npm name free? | `npm view molabel` returns 404 | The name is available today |
| Can Worldbuilder be the first user? | `worldbuilder-engine` holds 30 docs and no code | No. A fixture project comes first, then conversation-analysis |

## Calls only Mobi can make

1. **Where the restart lives.** Default: the same repo. Tag the old code, then PR0 removes the old tree in a normal commit. Nothing is force-pushed. PRs #35 and #36 are closed unmerged. The alternative is a new repo.
2. **The earlier plan is dropped.** P9, P10 and the cleanup issues were for the old code.
3. **Name.** The plan says MoLabel throughout.
4. **Review stops.** Seven PRs change what a person sees. Default: each waits for Mobi before merge. The alternative is to merge and collect Mobi's notes afterwards, which lets the build run unattended.

## PRs in landing order

| PR | Change | Waits for | Mobi sees it before merge |
|---|---|---|---|
| PR0 | Restart skeleton and CI on Linux and Windows | call 1 | no |
| PR1 | Record shapes and the store | PR0 | no |
| PR2 | Config, plan, runner, `run`, the fixture project | PR1 | the `run` output |
| PR3 | Code checks, measurements, claims, a plain report | PR2 | no |
| PR4 | The decision: interval and rule | PR3 | the decision report |
| PR5 | Git variants, `compare <ref>` | PR4 | no |
| PR6 | Routes and `doctor` | PR1 | the `doctor` table |
| PR7 | Judges, the judge check, regrading, limits | PR4 and PR6 | no |
| PR8 | `gate`, `status`, exports | PR7 | `status` output |
| PR9 | Agent skill and `init` | PR8 | the skill |
| PR10 | Human review page: pass or fail, and scale | PR8 | the page |
| PR11 | Pick from several, judge against human, gold file | PR10 | the pick view |

```
PR0 -> PR1 -> PR2 -> PR3 -> PR4 -> PR5
        |                    |
        +-> PR6 -------------+-> PR7 -> PR8 -> PR9
                                         |
                                         +---> PR10 -> PR11
```

PR6 touches only `src/routes/`, `src/doctor.ts` and one command entry in `src/cli.ts`, so it can be built while PR2 to PR5 land. Everything a no-human setup needs is done at PR9. The human pages come last, and each adds its own state to `status`.

**Rules for every PR**

- Done means its unit, live and perf boxes are all checked.
- The required live box is deterministic. It uses the fixture project, and from PR6 on the fake route. PR2 to PR5 call no model. A box marked "cheap live" uses the OpenCode route and is evidence, not a gate, because a real model can vary.
- Perf: each box names one probe. It is run on this machine as the median of 10 runs, on trunk first and then on the PR. A box fails when the PR is more than 3 times slower than trunk on the same probe. A probe that is new in a PR records the first number, and later PRs are held to it.
- Record shapes carry a version number. A later PR may add a field if it ships a test that old records still load.
- "Judge check" always means the known-answer test in PR7. "`gate`" always means the command in PR8.

---

## PR0: restart skeleton

- [ ] Depends on: call 1.
- [ ] Files: tag `legacy-2026-11` on old `main`. Remove the old tree. Add `package.json`, the npm lockfile, `tsconfig.json`, `src/cli.ts`, `.github/workflows/ci.yml`, `docs/PLAN.md`, `docs/DESIGN.md`, `README.md` marked DRAFT.
- [ ] Change: an empty tool that builds. CI runs typecheck, lint and tests on `ubuntu-latest` and `windows-latest`.
- [ ] Unit: the CLI parses `--version`.
- [ ] Live: on a clean clone, `npm ci`, `npm run build` and `node dist/bin.js --version` each exit 0, and the installed `molabel --version` prints the package version, run one at a time so the check works in any shell. CI is green on both systems.
- [ ] Perf probe: startup of `molabel --version`. New in this PR. Reference: `node -e 0` took 48 ms.

## PR1: record shapes and the store

- [ ] Depends on: PR0.
- [ ] Files: `src/records.ts`, `src/store.ts`, `docs/DESIGN.md`, tests.
- [ ] Change: the record shapes, including the six changes from the mapping:
  - a **verdict** holds the check, the outputs it covers as an ordered list, the context shown to the grader, the grader, and a value that can be "unknown" with a reason;
  - an **output** can point to a parent output and a locator, which makes it a part;
  - a **measurement** is a named number for one trial;
  - a **trial** has a status of complete, partial or failed, a list of stages, and the hash of the evaluation settings it ran under;
  - a **case** has a family, a group, a held-out flag, and an optional key stored apart from its input;
  - a **claim** has its measure, its two variants, its threshold, and the hash of the claims file it came from.
- [ ] Change: an append-only store in `.molabel/` with one SQLite file and one file per output. An output file is written and synced before the row that names it. Each record group is one transaction.
- [ ] Unit: fixed hash values for a sample of each record. A second write of the same key changes nothing. A reader never returns a row whose output file is missing.
- [ ] Live: a writer committing groups of 500 records is force-killed three times on Windows, each time after at least one group has committed. After each kill the record count is a multiple of 500, the integrity check passes, and every row's output file exists.
- [ ] Perf probe: 100,000 verdict writes. New in this PR. Reference: raw `node:sqlite` took 82 ms.

## PR2: config, plan, runner, `run`

- [ ] Depends on: PR1.
- [ ] Files: `src/config.ts`, `src/plan.ts`, `src/runner.ts`, `src/cli.ts`, `fixtures/toy-agent/`.
- [ ] Change: read `molabel.toml` (`run`, `cases`, named variants, held-out cases). The plan is a pure function of config and store, and is saved with a hash when a run starts. `run` prints the plan, `--go` executes it with a timeout and a concurrency limit, and the same command resumes. A crashed trial is recorded with its reason. A run command may write several outputs, each with a stage name. Stages are declared in the config, and an undeclared stage is an error.
- [ ] Change: the runner passes the case input to the project's command and never the key. Held-out cases run only with `--held-out`.
- [ ] Change: the saved plan lists every expected comparison slot: family, case, trial, stage and check. It is written once and is not changed by a resume. Each family belongs to exactly one group, and the config is refused otherwise.
- [ ] Change: the evaluation settings are everything two variants must share: the cases, the stages, the checks, the graders and the run command. Their hash is stored on every trial. A variant states what it changes, either a git ref or named settings.
- [ ] Change: the fixture is a script with a setting that makes it worse on a known share of cases, with planted keys, 12 groups and unequal group sizes.
- [ ] Unit: plan output for a given config and store. Config errors name the line. The key file is absent from the folder and the environment the run command sees.
- [ ] Live: fixture with 50 cases and 2 variants. The fixture signals after its 37th trial is stored and the process is killed then. The same command runs 63. A third run reports 0 to do. The store holds 100 distinct trial keys and the expected slots are unchanged.
- [ ] Perf probe: tool time per trial with a no-op run command. New in this PR.

## PR3: code checks, measurements, claims, a plain report

- [ ] Depends on: PR2.
- [ ] Files: `src/grade.ts` (code checks only), `src/report.ts`, `src/cli.ts`.
- [ ] Change: code checks (contains, equals, JSON shape, or a project command that may read the key) and measurements from a project command.
- [ ] Change: claims in the config. The claims file's hash is recorded when a run starts. A report made under a different claims file says so in its first line.
- [ ] Change: `report` prints, per variant and measure, the pass rate, the share of unknown verdicts, and the rate if every unknown were a fail and if every unknown were a pass. No interval and no decision yet.
- [ ] Unit: each code check type. The three rates on a fixed set of verdicts.
- [ ] Live: on the fixture, `report` shows a lower pass rate for the worse variant, and `--json` carries the same numbers.
- [ ] Perf probe: `report` over 10,000 verdicts. New in this PR.

## PR4: the decision

- [ ] Depends on: PR3.
- [ ] Files: `src/stats.ts`, `src/report.ts`, `docs/DESIGN.md`, `fixtures/stats/`.
- [ ] Change: the rule, written in `docs/DESIGN.md` exactly as below.
  - **What is estimated.** A family's value is the average of its verdicts, taken in steps: checks within a stage, stages within a trial of a case, cases within a trial, trials within the family. Yes is 1, no is 0, unknown is 0.5. The estimate is the mean over families of the left value minus the right value.
  - **Pairing.** The expected slots come from the plan saved in PR2. A slot enters when it has a verdict on both variants, so both sides are averaged over the same evidence. A check on parts gives its slot the average over that slot's parts, so parts are never paired one by one. The missing share is the expected slots that did not enter, divided by all expected slots.
  - **Comparable runs.** A decision is refused when the two variants ran under different evaluation settings, or when they differ in more than what they declare. The message names the difference.
  - **Interval.** Let each family have a difference, each group hold some families, G be the number of groups, N the number of families, n the families in a group and S the sum of their differences. The estimate is the sum of S over N. The variance is G / (G - 1) times the sum over groups of (S - estimate x n) squared, divided by N squared. The effective number of groups is N squared divided by the sum of n squared. It equals G when groups are the same size and falls when one group dominates. The interval is the estimate plus or minus the 97.5% point of the t distribution with effective groups minus 1 degrees of freedom, times the square root of the variance. It assumes groups are independent. It uses no random numbers.
  - **Decision.** A claim has two settings, both 0 by default: how much better counts as an improvement, and how much worse counts as a regression. "Better" means the lower bound is above the first. "Worse" means the upper bound is below minus the second. Anything else is "cannot tell". Two identical variants are never "worse", whatever the improvement setting.
  - **Small samples.** Fewer than 5 effective groups gives "cannot tell: too few cases". From 5 up to 8 effective groups the result is printed and marked "weak", and `gate` treats it as "cannot tell".
  - **Missing results.** When more than 10% of planned pairs are missing, the result is "cannot tell: incomplete".
  - **Unknown verdicts.** The decision is recomputed with every unknown counted against that decision: against the left variant for "better", and for it for "worse". If the decision no longer holds, the result is "cannot tell: too many unknown verdicts".
  - **Looks.** A report on a plan that has not finished is marked "interim" and never says better or worse. A finished plan gives one final result. Adding cases makes a new plan. The report shows how many final results exist for that claim and pair of variants, and says the 95% level holds for one planned look only. Version 1 does not correct for more.
  - **Order of the rules.** The first that applies wins: interim, incomplete, too few cases, too many unknown verdicts, then better, worse or cannot tell, with the weak mark added last. When every verdict is unknown the result is "too many unknown verdicts".
- [ ] Unit: the interval against hand-computed values for equal groups, unequal groups, one family per group, and a missing slot. The t point for whole and fractional degrees of freedom against published tables.
- [ ] Unit: two identical variants with a positive improvement setting give "cannot tell". Two runs under different evaluation settings are refused.
- [ ] Unit: a seeded simulation with no real difference, committed as a test. Over 1,500 simulated runs at 8, 15 and 40 equal groups, on smooth and on near-binary differences, the interval contains zero at least 91% of the time. The same holds for unequal groups where every family in a group shares one difference: sizes 4,2,2,1,1,1,1,1 and 8,1,1,1,1,1,1,1. For sizes 20,1,1,1,1,1,1,1 the result must be "too few cases". The 91% is a floor that catches a broken implementation. It is not proof of 95% on real projects. The measured rates are written into `docs/DESIGN.md`.
- [ ] Live: on the fixture, the worse variant against the good one reports "worse" and exits with the regression code. A variant against itself reports "cannot tell". Four groups report "too few cases". Six groups report a "weak" result. A run stopped halfway reports "interim". A run with 15% of slots missing reports "incomplete".
- [ ] Perf probe: `report` over 10,000 verdicts, from PR3.
- [ ] Mobi sees the decision report before merge.

## PR5: git variants and `compare`

- [ ] Depends on: PR4.
- [ ] Files: `src/variants.ts`, `src/runner.ts`, `src/cli.ts`.
- [ ] Change: `molabel compare <ref>`. The working tree runs in place. The other ref runs in a worktree kept outside the repository, in the per-user cache folder, and reused. Molabel records the worktrees it made in `.molabel/worktrees.json` and touches no other.
- [ ] Change: a variant's identity is its settings plus a tree hash. For the working tree the hash covers tracked files as edited and untracked files that are not ignored. Ignored files are left out unless the config lists them under `inputs`. The `.molabel/` folder is never part of the hash.
- [ ] Change: the working tree is hashed before and after its trials. If the two hashes differ, those trials are discarded and the command says the tree changed during the run. A file changed and then restored mid-run is not caught, and the docs say so.
- [ ] Change: dependencies in a worktree. The config may give a `setup` command, run once per worktree and again when the lockfile changes. It may list folders under `link`, which are linked from the main checkout when the two lockfiles are identical. On Windows the link is a directory junction. If linking fails, `setup` runs. A run that fails in a worktree with neither set says so.
- [ ] Unit: identity is stable for the same tree. It changes on an edit to a tracked file, a new untracked file, and a change to a listed input. It does not change when an unlisted ignored file changes. A link is removed without touching its target.
- [ ] Live: in a copy of the fixture repo that needs one installed package, commit a change that makes the toy agent worse. `molabel compare HEAD~1` reports "worse". Run it again and 0 trials run. Edit a file without committing and only the working tree's trials run. Edit a file while trials are running and they are discarded. Run again and none of the discarded trials is reused.
- [ ] Perf probe: worktree add and remove on conversation-analysis. New in this PR. Reference: 322 ms and 126 ms.

## PR6: routes and `doctor`

- [ ] Depends on: PR1.
- [ ] Files: `src/routes/` (`types.ts`, `fake.ts`, `opencode-cli.ts`, `claude-cli.ts`, `codex-cli.ts`, `openai-http.ts`), `src/doctor.ts`, `src/cli.ts`.
- [ ] Change: one interface with three calls: detect, ask, and read limits where the CLI exposes them. Every CLI is started with its input closed and a timeout. `openai-http` covers Ollama and any compatible endpoint.
- [ ] Change: `doctor` finds routes, sends each one small test call with a 20 s timeout, caches the result with its time, and suggests a judge and a fallback. The tool never reads a login file.
- [ ] Unit: each route against recorded CLI output, including a logged-out reply, a usage-limit reply and a hang. The fake route replays a script.
- [ ] Live: with PATH holding only a stub CLI, `doctor` reports that route ready and the others not installed, and the suggested judge follows.
- [ ] Cheap live: on this machine, `doctor` shows opencode, codex and claude ready and each test call returns.
- [ ] Perf probe: `doctor` from cache. New in this PR.
- [ ] Mobi sees the `doctor` table before merge.

## PR7: judges

- [ ] Depends on: PR4 and PR6.
- [ ] Files: `src/grade.ts`, `src/calibrate.ts`, `src/limits.ts`, `src/cli.ts`.
- [ ] Change: judged checks through any route. Replies are validated against a schema with one retry. A judge that cannot answer gives "unknown". Checks can target parts, listed by a project command.
- [ ] Change: batch size is a setting and part of the judge's identity. Size 1 is the default. A judge checked at one batch size is not checked at another.
- [ ] Change: the judge check. A judge must pass `molabel calibrate` on known-answer items before its verdicts count toward a claim. A changed prompt, model or batch size is a new judge. The report says how each judge was checked.
- [ ] Change: a changed judge regrades stored outputs. Usage is recorded per call. A usage limit pauses the run and prints when to resume.
- [ ] Unit, on the fake route: batching, retry, unknown, a refused unchecked judge, regrade after a prompt edit, pause and resume at a scripted limit.
- [ ] Live, on the fake route: after the judge passes its check, the whole flow from `run` to a final decision completes with `people = "none"` and no prompt for input. With every judge call scripted to fail, every verdict is "unknown", the report says "too many unknown verdicts", and no case is marked failed.
- [ ] Cheap live: on 40 fixture items with planted keys, the OpenCode judge is run at batch size 1 and at batch size 10. The report shows the share of verdicts that differ and the input tokens per check at each size. Reference: 11,585 tokens for one check.
- [ ] Perf probe: `grade` over 1,000 checks on the fake route. New in this PR.

## PR8: gate, status, exports

- [ ] Depends on: PR7.
- [ ] Files: `src/status.ts`, `src/export.ts`, `src/cli.ts`.
- [ ] Change: `gate` exits non-zero on a final "worse". Weak, interim and "cannot tell" results do not fail it, and it prints them. `status` lists what blocks a decision and the exact next commands, for the states that exist at this PR. Exports to JSONL and Markdown.
- [ ] Unit: `status` for each blocked state. Every record in the store appears once in the JSONL export.
- [ ] Live: on the fixture, following only the commands `status` prints, starting from an empty store, reaches a final decision with no other input.
- [ ] Perf probe: `status` on a store of 10,000 verdicts. New in this PR.
- [ ] Mobi sees the `status` output before merge.

## PR9: agent skill and `init`

- [ ] Depends on: PR8.
- [ ] Files: `skill/SKILL.md`, `src/init.ts`, `src/cli.ts`.
- [ ] Change: `molabel init` writes a starter `molabel.toml` from what it can detect: the package manager, a test or eval script, and a cases folder. It asks nothing and marks every guess with a comment. The skill teaches an agent to finish the config and run the loop.
- [ ] Unit: `init` on three sample repo layouts writes the expected file.
- [ ] Live: a script runs `init` on a fresh copy of the fixture repo with its config deleted, fills the marked guesses from a fixed answer file, then follows `status` to a final decision.
- [ ] Cheap live: an agent on a cheap OpenCode model, given only the skill and the same fresh copy, reaches a final decision. Skipped with a message when no agent can be started.
- [ ] Perf probe: `init` on conversation-analysis. New in this PR.
- [ ] Mobi sees the skill before merge.

## PR10: human review page

- [ ] Depends on: PR8.
- [ ] Files: `src/review/server.ts`, `src/review/page.html`, `src/status.ts`, `src/cli.ts`.
- [ ] Change: `molabel review` serves one local page. A blind queue with two answer types: pass or fail with a note, and a scale. One key per verdict. `status` gains the state "items need a person", shown only when a check is marked for a person.
- [ ] Change: security. The server binds to 127.0.0.1 on a random port. A random token is printed in the URL fragment, sent as a header on every request, and never placed in a query string, a log line or a frame address. Host and Origin are checked. Responses carry a content security policy with no remote sources. All output text is escaped. A project's item view runs in a sandboxed frame with scripts allowed and same-origin access denied.
- [ ] Change: blindness. No variant name, variant id or route name is sent to the page. The config may list words to mask in shown text. The docs state that content can still give a variant away.
- [ ] Unit: a request with a wrong token, a foreign Host or a foreign Origin is refused. An output containing a script tag is shown as text. The payload for a queue item holds no variant identifier. The token does not appear in server logs.
- [ ] Live, in a real browser: label 10 fixture items by keyboard, and all 10 verdicts are in the store with a person as grader. An item view whose script tries to read the parent page and to post a verdict fails at both. With `people = "none"`, `status` lists no human step.
- [ ] Perf probe: time to show the next item. New in this PR.
- [ ] Mobi sees the page before merge.

## PR11: pick from several, judge against human, gold file

- [ ] Depends on: PR10.
- [ ] Files: `src/review/page.html`, `src/review/server.ts`, `src/gold.ts`, `src/stats.ts`.
- [ ] Change: a pick check shows two or more outputs in a shuffled order and records the order shown. The report gives the pick rate per position.
- [ ] Change: judge against human on the same checks, as agreement with a 95% Wilson interval. Settled human verdicts are saved as a gold file in git.
- [ ] Unit: the shuffle is recorded and replayable. The Wilson interval matches published values. A gold file round-trips.
- [ ] Live: on the fixture, 10 blind picks between the good and the worse variant are stored with their shown order, and the report names the preferred variant.
- [ ] Perf probe: time to show the next item, from PR10.
- [ ] Mobi sees the pick view before merge.

---

## After version 1

Each waits for a project that needs it.

- **conversation-analysis adopts it.** This needs its own go, because that lab's design is locked with Mobi. It also needs the lab's bootstrap interval as a second method, so MoLabel can reproduce the lab's report. Fixtures for it can be made without editing the lab: a test run recorded all 16,000 resample picks from `lab/measure.py`.
- **An estimate of how many more cases would settle a claim.**
- **Two reviewers with a tiebreak, and reviewer agreement.**
- **Hill-climbing commands.** A best-so-far variant, the attempt log, guard claims, and a confirming rerun. Built when Worldbuilder has code.
- **More exports.** CSV, a single HTML report, `bundle` and `import`.
- **More routes.** A direct Anthropic route and a generic route for agents that speak the Agent Client Protocol.
- **A public test.** One skill from `anthropics/skills`, on and off.
- **Kora and aboh-business-os adoption.**

## How it gets built

- PR0 and PR1 are built in the coordinating thread. From PR2, one implementer per PR at medium effort.
- One review per PR on `codex/gpt-6.2-astra`, scoped to that PR's diff. Mobi chose this model on 28 November 2026.
- The coordinator makes small review fixes and checks every live and perf box.
- Remaining usage is checked and reported before each PR starts.
- A PR merges only when CI is green on both systems and the review has passed, by squash or merge commit.

## What could stop the build

| Blocker | Stops | What to do |
|---|---|---|
| Mobi's four calls are open | PR0 | Answer them once |
| Tagging old `main` and closing #35 and #36 are new repo actions | PR0 | Covered by call 1 |
| Seven PRs wait for Mobi to look | PR2, 4, 6, 8, 9, 10, 11 | Call 4 can turn these into notes after merge |
| No reviewer from another model family is available, or a usage limit is hit | Any PR's merge | The build pauses and reports. Codex, Gemini and OpenCode are all usable today |
| The OpenCode Go login lapses | Cheap live boxes | They skip with a message. Required boxes run on the fake route |
| The page's look and the report's wording need a person's eye | PR4, PR10, PR11 | These are three of the seven review stops |
| The coverage test in PR4 fails its 91% bar | PR4 | Stop and report. Do not lower the bar without Mobi |
| Windows behaves differently from Linux for links, kills or long paths | PR1, PR5 | CI runs on Windows from PR0 |
| PR10's browser check needs a real browser | PR10 | The coordinator runs it with the preview tools |
| Publishing to npm needs Mobi's account | A public release | Not needed to build or to use from a checkout |

## What stays unproven

- **The interval's coverage beyond one simulation.** I tested two shapes of data. PR4 commits the test, and real projects may differ.
- **Repeated looks.** Version 1 shows them and does not correct for them.
- **Usage-limit readings.** I have not checked how each CLI exposes its remaining limit. PR6 may show limits as unknown.
- **Batching.** Whether batched verdicts match single ones is measured in PR7.
- **Vendor terms for subscription use.** Not read.
- **Whether three projects' needs generalize.** Version 1 is tested on a fixture only.

## Review history

The reviewer for rounds 1 to 3 was `codex/gpt-6.1-terra` at medium effort. Round 4 was `codex/gpt-6.2-astra` at medium effort, which Mobi chose for reviews.

- **Round 1, on version 1: not ready, nine findings.** All were accepted. They led to the full record shapes in PR1, the working-tree and dependency rules, batch size as part of a judge's identity, the fake and OpenCode routes, the review page controls, deterministic required boxes, and smaller PRs.
- **Round 4, on version 3 with round 3's changes: ready with changes, four required.** All four were accepted and applied:
  1. One dominant group broke the interval. The reviewer measured 40% where 95% is claimed, and a rerun here gave the same. PR4 now uses the effective number of groups.
  2. The pairing denominator could drift. PR2 now saves the expected slots once, stages are declared, and parts roll up into their slot.
  3. An identical variant could be called "worse" under a positive improvement setting. Improvement and regression now have separate settings.
  4. The refusal to compare unlike runs had been lost. PR2 stores the evaluation settings hash and PR4 refuses a mismatch.
  Its smaller notes for PR0, PR1, PR2, PR5 and PR7 are applied too. No reviewer has checked these edits.
- **Round 3, on version 3: ready with changes.** One change was required before building: PR4 had to define matched slots and the variance formula. That is now in PR4, together with the order of the rules. Its smaller notes for PR5, PR6 and PR7 are also applied.
- **Round 2, on version 2: not ready, seven findings.** The main one was that the decision rule could overstate certainty. A simulation confirmed it and changed the method:

| Groups | Lab's bootstrap interval contains the truth | Cluster-robust t interval contains the truth |
|---|---|---|
| 5 | 84% | 93% |
| 8 | 88% | 93% |
| 10 | 88% | 93% |
| 15 | 91% | 94% |
| 20 | 91% | 93% |
| 40 | 94% | 95% |

  Both are meant to contain it 95% of the time. The figures are from 1,500 simulated runs per row on smooth differences. Near-binary differences gave 86% to 94% and 93% to 95%.

  What changed in version 3:
  - The decision now uses the cluster-robust t interval. It needs no random numbers, so the porting problem is gone.
  - The bootstrap and the fixture work moved to the conversation-analysis adoption step.
  - The extra-cases estimate was removed.
  - Decisions were split from grading, as PR3 and PR4.
  - The working tree is hashed before and after a run.
  - Windows links are directory junctions, which a test confirmed work here.
  - `status` and `gate` moved ahead of the human pages.
  - Record shapes may gain fields with a migration test.
  - Perf probes are compared like for like.

A side finding for conversation-analysis: on small samples, its lab's 95% intervals are narrower than they should be. Nothing in that repo was changed.
