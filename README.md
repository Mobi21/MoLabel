# MoLabel

<!-- DRAFT: wording needs Mobi's approval before it is treated as final. -->

MoLabel tells you whether a change to your agent system made it better, and how sure that answer is.

This repository was restarted from zero on 28 November 2026. It can run a project's cases, grade the stored outputs with code checks, print each variant's pass rate, and say for each claim whether one variant is better, worse, or whether it cannot tell yet. `molabel compare main` runs the same cases on your working tree and on another git ref and tells you whether your change made things better. `molabel doctor` finds the models you can use on this machine. The build plan is in [docs/PLAN.md](docs/PLAN.md), and what is stored and how a run works is in [docs/DESIGN.md](docs/DESIGN.md).

## Run

In a project folder with a `molabel.toml`:

```
molabel run              print the plan: what is stored and what is left to run
molabel run --go         run what is left; the same command resumes after a stop
molabel run --held-out   include held-out cases
molabel run --json       the same facts as JSON
molabel grade            answer the checks the stored trials are missing; runs no trial
molabel report           each claim's decision, then pass rates and measurement means
molabel report --held-out  include held-out cases
molabel compare main     run the cases on the working tree and on main, grade both, decide each check
molabel clean            remove the git worktrees compare keeps
molabel status           what blocks a final decision, and the command to run next for each
molabel status --json    the same as a list an agent can follow
molabel gate             exit 3 when a claim's final result is worse; for CI
molabel gate --strict    also exit 6 when the evaluation did not complete
molabel export           every stored record as JSON Lines (--out <file> to write a file)
molabel export --markdown  the report as Markdown for a pull request
molabel calibrate        check each AI judge on known-answer items before its verdicts count
molabel doctor           find the model routes on this machine and test each one
molabel doctor --fresh   test them again instead of showing the cached result
```

## Did my change help?

In a git repository, `molabel compare <ref>` needs no variants in `molabel.toml`, only `run`, `cases`, `stages` and at least one check. It runs the working tree where it is and the ref in a git worktree it keeps outside your repository, in your user cache folder (`%LOCALAPPDATA%\molabel\worktrees` on Windows, `~/Library/Caches/molabel/worktrees` on macOS, `$XDG_CACHE_HOME` or `~/.cache` then `molabel/worktrees` on Linux, or the folder `MOLABEL_WORKTREES` names), runs only the trials not stored yet, grades both sides, and prints for each check whether the working tree is better than the ref, worse, or cannot tell. It exits with code 3 when the working tree is worse. Run it again and nothing reruns; edit a file and only the working tree's trials run. `--variant <name>` runs both sides with that variant's settings.

Both sides use your working tree's cases, checks, run command and stages, so they are always comparable. If the ref's `molabel.toml` would have run it differently, `compare` says so.

A fresh worktree has no installed dependencies. Tell MoLabel how to get them:

```toml
link = ["node_modules"]   # linked from your checkout while the lockfiles match
setup = ["npm", "ci"]     # run in the worktree otherwise; on Windows ["cmd", "/c", "npm", "ci"]
inputs = [".env"]         # ignored files that should still count as part of your code
```

On Windows a link is a directory junction. Removing it never deletes what it points to. Paths in `link` and `inputs` must stay inside the project, and may not be or lie in `.git` or `.molabel`. If the worktree already has something at a `link` path that MoLabel did not link, it is left alone and `setup` runs instead.

MoLabel only touches worktrees it made. It records them in `.molabel/worktrees.json` and checks each one before it checks out, links, installs or deletes anything there. `molabel clean` removes those worktrees and names any other folder it finds instead of deleting it.

Repositories with initialized submodules are not supported yet: MoLabel cannot see edits inside a submodule, so `compare` refuses, and `run` says that edits do not make stored trials stale.

MoLabel identifies your code by its git tree: tracked files as edited, untracked files that are not ignored, and anything listed in `inputs`. So in a git repository an edit to your files also makes `molabel run` stop reusing old trials, and if your files change while trials run, those trials are thrown out and run again. A file changed and changed back during a run is not noticed. Stores from before this version rerun their trials once in a git repository.

A check is a table in `molabel.toml`:

```toml
[checks.correct]
stage = "answer"
type = "equals"   # or "contains", "json", "command"
key = true        # compare with the case's key, or give a fixed value = "..."
```

A check that cannot run, because its command crashed or timed out or the stage is missing, gives "unknown", never "no". The report shows the pass rate with unknowns left out, and the rate if every unknown were a fail and if every unknown were a pass. A `command` check answers by writing `yes` or `no` to the file named by `MOLABEL_ANSWER_FILE` and exiting 0. Any other ending is "unknown": a nonzero exit, a crash, a timeout, or no answer written. So a check script that throws is never read as "no". Editing a check command's script does not regrade, because MoLabel sees only the command line; rename the check to regrade it.

Claims go in `[claims.<name>]` tables with `text`, `measure` (a check name), `left` and `right` (variant names), and optionally `improve_by` and `regress_by`. If you edit them after a run has started, the report says so in its first line.

For each claim the report says one of these, with left minus right in points of pass rate and a 95% interval:

- **better**: the whole interval is above `improve_by` (default 0).
- **worse**: the whole interval is below minus `regress_by` (default 0). `molabel report` then exits with code 3.
- **cannot tell**, with the reason beside it: the interval spans both, more than 10% of the planned results are missing ("incomplete"), there are fewer than 5 effective groups of cases ("too few cases"), or the answer depends on the verdicts that are unknown ("too many unknown verdicts").
- **interim**: trials or grading are not finished, so it does not say better or worse yet.

A result from 5 to 8 effective groups is marked "weak" and does not set exit code 3. The 95% level holds for one planned look only, so each claim shows how many final results its comparison has had. Cases that are related should share a `family`, and families that are not independent should share a `group`: the interval treats groups as independent. The exact rule and its measured coverage are in [docs/DESIGN.md](docs/DESIGN.md#the-decision).

The run command can report numbers, such as cost, in a stage named by `measurements = "<stage>"`, as a JSON object. The report shows the numbers from the stage named now. MoLabel also records each trial's time as `molabel.wall_s`.

`fixtures/toy-agent` is a small example project.

What the runner does not do:

- It does not sandbox the run command. MoLabel never hands the key to the command, but the command is your project's own code and runs with your file access, so it could read the cases file or the store. Not naming the cases file to the command does not hide it, because the command can read `molabel.toml` and find it. If that matters, run the system under test somewhere that cannot read the project folder, such as a container or another machine.
- Outside a git repository it cannot tell when your files change, so results from before and after an edit can mix. `molabel run` says so.
- Raising the timeout does not retry trials that already used all their attempts.

## What do I run next?

`molabel status` lists what stands between your project and a final decision, in order, each with the exact command that fixes it: check a route with `molabel doctor`, check a judge with `molabel calibrate`, run trials with `molabel run --go`, grade with `molabel grade`. Some fixes are edits to `molabel.toml`, and it says so. When nothing blocks, it prints each claim's final result. It only reads, asks no model, and exits 5 while something blocks. Run what it says until it says nothing blocks; an agent can do the same with `status --json`, whose shape is in [docs/DESIGN.md](docs/DESIGN.md#status-gate-and-export).

In CI, `molabel gate` fails with exit code 3 when a claim's final result is worse. Weak, unfinished and "cannot tell" results pass, and it prints each one with its reason. `molabel gate --strict` also fails, with code 6, when the evaluation did not complete for a claim: trials or grading unfinished, too many results missing, or a judge not checked.

## AI judges

A check can be answered by a model instead of code:

```toml
[checks.helpful]
by = "judge"
stage = "answer"
route = "judge"                 # a [routes.<name>] table
question = "Does the answer solve the user's problem?"
key = true                      # also show the judge the case's key
batch = 1                       # checks per call; part of the judge
known = "known.jsonl"           # known-answer items for the judge check
```

A judge's verdicts count only after it passes the judge check. `molabel calibrate` asks it about the items in `known`, one JSON object per line: `{"output": "...", "answer": "yes"}`, with `"key"` if the check shows the key. Anyone, or a model, can write them. By default a judge passes with at least 5 items of each answer and 90% of each answered right (`known_min`, `known_pass`), so a judge that always says yes fails. Until a judge passes, `grade` does not ask it and its claims say "cannot tell: the judge is not checked". The report says how each judge was checked.

The output is shown to the judge as data between marked lines, with instructions to ignore anything it asks. A judge that cannot answer gives "unknown", never "no". A changed question, model, route or batch size is a new judge: it needs its own check, and it grades the stored outputs again without rerunning anything. `grade` prints the tokens and cost of its judge calls. If a route hits a usage limit, grading stops, keeps what it graded, exits with code 4, and the same command carries on later.

`people = "none"` turns off every human step. No check can be answered by a person yet, so nothing waits for input.

## Which models can I use?

`molabel doctor` looks for the model access already on your machine: the OpenCode, Claude and Codex CLIs you are logged in to, Ollama on its usual port, and any route your `molabel.toml` names. It asks each one a one-line question with a 20 second limit and prints a row per route: ready, not installed, not logged in, or error, with the version, the login, the usage limit where the route reports one, how long the question took, and which route it suggests as a judge and which as a fallback. A second `doctor` shows the saved result and when it was checked; `--fresh` checks again. `--json` prints the same facts. Each fresh check costs one small question per ready route.

MoLabel starts your own installed CLI and never reads its login files. It never prints a key. Name routes in `molabel.toml`; judges will use them in a later version:

```toml
[routes.judge]
type = "opencode-cli"            # or "claude-cli", "codex-cli", "openai-http", "fake"
model = "opencode-go/deepseek-v4.1-flash"

[routes.local]
type = "openai-http"             # any OpenAI-compatible endpoint, such as Ollama
url = "http://localhost:11434/v1"
model = "qwen3:8b"
key_env = "MY_KEY"               # the environment variable holding the key, never the key

[routes.scripted]
type = "fake"                    # replays replies.json, to test with no model and no cost
script = "replies.json"
```

A fake script is `{"replies": [...]}`. Each reply has an optional `when`, text the prompt must contain, and one of `text`, `malformed`, `error`, `limit` or `"hang": true`. A route also takes `timeout` in seconds, and a CLI route takes `command` to start a program other than the one on PATH.

The earlier labeling workbench is kept under the tag `legacy-2026-11`.

## Develop

Needs Node 24 or later.

```
npm ci
npm run typecheck
npm run lint
npm test
npm run build
node dist/bin.js --version
npm run check:kill
npm run check:resume
npm run check:report
npm run check:decision
npm run check:compare
npm run check:doctor
npm run check:judge
npm run check:status
npm run perf:report
npm run perf:worktree
npm run perf:doctor
npm run perf:grade
npm run perf:status
```
