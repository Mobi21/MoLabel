# MoLabel

MoLabel tells you whether a change to your agent system made it better, and how sure that answer is.

It runs your project's cases on two or more variants, grades each output with code checks or AI judges, and decides each claim you make about them: better, worse, or cannot tell, with the reason. `molabel compare main` does the same for your working tree against a git ref. No step needs a person, though a check can be marked for one. What is stored and how each step works is in [docs/DESIGN.md](docs/DESIGN.md). An agent can follow [skill/SKILL.md](skill/SKILL.md) to use it.

## Install

MoLabel needs Node 24 or later. It is not on npm; each release attaches a built package to its GitHub release:

```
npm install --global https://github.com/Mobi21/MoLabel/releases/download/v0.2.0/molabel-0.2.0.tgz
molabel --version
```

To work on MoLabel itself, install from a checkout with `npm ci`, `npm run build`, then `npm install --global .`. A release package is made with `npm pack`, which builds first.

The agent skill ships with the package as `skill/SKILL.md`, under `molabel/` in the folder `npm root --global` prints. Give an agent that file to have it set up and run MoLabel in a project.

## Quickstart

In your project's folder:

```
molabel init
```

`init` writes a starter `molabel.toml` from what it finds, and a `cases.jsonl` with two examples if it finds no cases file. It asks nothing and never overwrites a file. Open `molabel.toml`: replace each value on a line marked `FILL IN`, check each line marked `GUESS`, and put your real cases in the cases file. The comments say what each setting does.

Then run:

```
molabel status
```

It lists what stands between you and a final decision, each with the command to run next. Run that command, then `molabel status` again, until it says nothing blocks. Usually that is `molabel run --go`, which runs every case on every variant, then `molabel grade`, which checks the outputs. Then:

```
molabel report
```

prints each claim's result. To see it work first, run `molabel run --go`, `molabel grade` and `molabel report` in `fixtures/toy-agent`, a small example project.

## Commands

```
molabel init               write a starter molabel.toml (and cases.jsonl if none); never overwrites
molabel init --json        the same facts as JSON
molabel status             what blocks a final decision, and the command to run next for each
molabel status --json      the same as a list an agent can follow
molabel run                print the plan: what is stored and what is left to run
molabel run --go           run what is left; the same command resumes after a stop
molabel run --split <name>  work on that split's cases; every command below that grades or reads takes --split
molabel run --json         the same facts as JSON
molabel grade              answer the checks the stored trials are missing; runs no trial
molabel grade --json       the same facts as JSON
molabel import <file>      store verdicts graded elsewhere, from JSON Lines rows; --json for JSON
molabel report             each claim's decision, then pass rates and measurement means
molabel report --unseal    with --split, open a sealed split; each opening is recorded
molabel report --json      the same facts as JSON
molabel compare main       run the cases on the working tree and on a git ref, grade both, decide each primary check
molabel compare main --variant <name>  both sides with that variant's settings; also --split, --json
molabel clean              remove the git worktrees compare keeps
molabel gate               exit 3 when a claim's final result is worse; for CI
molabel gate --strict      also exit 6 when the evaluation did not complete; --json for JSON
molabel export             the selected split's history as JSON Lines; --out <file> writes a file
molabel export --markdown  the report as Markdown for a pull request
molabel review             serve the local page where a person answers the person checks
molabel review --open      also open it in the browser; --reviewer <name>, --seed <n>, --limit <n>
molabel gold               write each person check's settled answers to gold/<check>.jsonl
molabel gold --check <name>  one check only; --out <file> writes it elsewhere
molabel calibrate          check each AI judge on known-answer items before its verdicts count
molabel calibrate --json   the same facts as JSON
molabel doctor             find the model routes on this machine and test each one
molabel doctor --fresh     test them again instead of showing the cached result; --json for JSON
molabel --version          the version
molabel --help             this list
```

## Exit codes

| Code | Meaning                                                                                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | done; for `status`, nothing blocks                                                                                                                                       |
| 1    | some trials failed or were discarded, a worktree could not be set up, a judge failed its check, or `doctor` found no ready route; running the same command again retries |
| 3    | a claim's final result is worse, not weak (`report`, `gate`, `compare`)                                                                                                  |
| 4    | a judge's route hit a usage limit; what was graded is kept and the same command resumes                                                                                  |
| 5    | `status`: something blocks a final decision                                                                                                                              |
| 6    | `gate --strict`: a claim's evaluation did not complete                                                                                                                   |
| 64   | wrong arguments, a git error, or `init` found a file it would overwrite                                                                                                  |
| 75   | another `molabel run --go` or `grade` holds this project                                                                                                                 |
| 78   | `molabel.toml` has an error; the message names the line                                                                                                                  |
| 130  | stopped by Ctrl+C; the same command resumes                                                                                                                              |

## Cases and the run command

A case is one line of the cases file, as JSON: `id` and `input`, and optionally `key` (the right answer, which the run command never sees), `family` (related cases share one) and `group` (families that are not independent share one). `split` names the split the case is in, `practice` when it names none; see "Practice, test and sealed splits". `stages`, a list of declared stage names in declared order, says which stages this case has, for projects whose cases differ, such as one request or several: the run command writes only those, and a check on a stage the case does not have gives "does not apply" with no command run and no judge or person asked, so the claim leaves that case out. A case without `stages` has every stage. An unknown name, an empty list, a repeat or the wrong order is an error naming the line. Editing a case's `stages` makes it a new case, so its trials run again; listing every stage is also a different case from leaving `stages` out. A judge whose check applies to no case is never asked and needs no `molabel calibrate`.

A check's `stage` may also be `"*"`, every declared stage, or a list of declared stages in declared order. Such a check has one slot for each of its stages that a case has, each graded as a check on that stage alone would be, with parts, scores and `na` as usual. A claim on it averages a case's stages, then the case's repeats and cases as always, so with one stage per request of a conversation, lines average into requests and requests into the case. A person check reads one stage.

`run` is the command that runs your system on one case, as a list, started without a shell. Each trial runs it in a fresh empty folder, with `{project}` in the command replaced by your project's folder. It gets `MOLABEL_INPUT`, a file holding the case's input; `MOLABEL_OUTPUT`, a folder to write one file per stage into, named after the stage; `MOLABEL_SETTINGS`, the variant's settings as JSON; `MOLABEL_CASE` and `MOLABEL_TRIAL`; and `MOLABEL_STAGES`, the stages this case has as a JSON list. A trial that exits 0 with every stage its case has is complete; writing a stage the case does not have fails it. One that crashes or times out is failed and is retried up to 3 attempts in all. Other settings: `trials` (repeats per case, default 1), `timeout` in seconds (default 300), `concurrency` (default 4).

Each `[variants.<name>]` table holds the settings that variant changes, which reach the run command as `MOLABEL_SETTINGS`. `run`, `grade` and `report` need at least one variant, and a claim compares two.

## Did my change help?

In a git repository, `molabel compare <ref>` needs no variants in `molabel.toml`, only `run`, `cases`, `stages` and at least one check. It runs the working tree where it is and the ref in a git worktree it keeps outside your repository, in your user cache folder (`%LOCALAPPDATA%\molabel\worktrees` on Windows, `~/Library/Caches/molabel/worktrees` on macOS, `$XDG_CACHE_HOME` or `~/.cache` then `molabel/worktrees` on Linux, or the folder `MOLABEL_WORKTREES` names), runs only the trials not stored yet, grades both sides, and prints for each primary check whether the working tree is better than the ref, worse, or cannot tell. It exits with code 3 when the working tree is worse. Run it again and nothing reruns; edit a file and only the working tree's trials run. `--variant <name>` runs both sides with that variant's settings.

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

MoLabel identifies your code by its git tree: tracked files as edited, untracked files that are not ignored, and anything listed in `inputs`, leaving out `molabel.toml` and the cases file, whose effect on a trial MoLabel already records. If your run command reads either file, list it in `inputs`. Editing a check, a claim, a part or a route reruns nothing; editing a case's input, key or stages runs that case again. So in a git repository an edit to your files also makes `molabel run` stop reusing old trials, and if your files change while trials run, those trials are thrown out and run again. A file changed and changed back during a run is not noticed.

A case may also carry `parts`, named lists of the things to grade one at a time, such as the expected points of an answer: `"parts": {"points": [{"id": "p1", "text": "names the deadline"}, ...]}`. Parts are for grading only: the run command never sees them, and editing one reruns no trial and regrades only that part.

A check is a table in `molabel.toml`:

```toml
[checks.correct]
stage = "answer"
type = "equals"   # or "contains", "json", "command"
key = true        # compare with the case's key, or give a fixed value = "..."
```

A check that cannot run, because its command crashed or timed out or the stage is missing, gives "unknown", never "no". The report shows the pass rate with unknowns left out, and the rate if every unknown were a fail and if every unknown were a pass. A `command` check answers by writing to the file named by `MOLABEL_ANSWER_FILE` and exiting 0. It writes `yes` or `no`; or a number from 0 to 1, a score that counts as that share of a pass, such as `0.75` for three of four expected points; or `na` when the check does not apply to this output. Any other ending is "unknown": a nonzero exit, a crash, a timeout, no answer written, or an answer that is none of these, such as a number above 1. So a check script that throws is never read as "no". Editing a check command's script does not regrade, because MoLabel sees only the command line; rename the check to regrade it.

A `command` or judged check with `parts = "points"` gives one verdict per part. A command runs once per output: it gets the parts in the file `MOLABEL_PARTS_FILE` names, as a JSON list, and writes to `MOLABEL_ANSWER_FILE` a JSON object from part id to answer, `{"p1": "yes", "p2": 0.5}`; an id it leaves out is unknown, and a crash makes every part unknown. A judge sees each part in its own block beside the output. A claim on such a check pairs the parts of each slot by id across the two variants, leaves out a part that does not apply on either side, and takes the mean; the report counts parts under the check and says how many parts each claim compared. A case with no parts in the list does not apply.

A slot whose check answered `na` on either variant is left out of that claim's comparison: it is neither missing nor unknown, so it counts toward neither the 10% rule nor the unknown rule. The report says per check how many slots were left out, and its pass rates leave them out. If the check applies to no slot at all, the claim is "cannot tell" and says so.

Claims go in `[claims.<name>]` tables with `text`, `measure` (a check name), `left` and `right` (variant names), and optionally `improve_by` and `regress_by`. If you edit them after a run has started, the report says so in its first line.

For each claim the report says one of these, with left minus right in points of pass rate and a 95% interval:

- **better**: the whole interval is above `improve_by` (default 0).
- **worse**: the whole interval is below minus `regress_by` (default 0). `molabel report` then exits with code 3.
- **cannot tell**, with the reason beside it: the interval spans both ("the interval includes no difference"), more than 10% of the planned results are missing ("incomplete"), there are fewer than 5 effective groups of cases ("too few cases"), the answer depends on the verdicts that are unknown ("too many unknown verdicts"), the check's judge has not passed its check ("the judge is not checked"), or the check does not apply to any slot ("the check does not apply to any of its slots").
- **interim**: trials or grading are not finished, so it does not say better or worse yet.

A result from 5 to 8 effective groups is marked "weak" and does not set exit code 3. The 95% level holds for one planned look only, so each claim shows how many final results its comparison has had. Cases that are related should share a `family`, and families that are not independent should share a `group`: the interval treats groups as independent. The exact rule and its measured coverage are in [docs/DESIGN.md](docs/DESIGN.md#the-decision).

The run command can report numbers, such as cost, in a stage named by `measurements = "<stage>"`, as a JSON object. The report shows the numbers from the stage named now. MoLabel also records each trial's time as `molabel.wall_s`.

What the runner does not do:

- It does not sandbox the run command. MoLabel never hands the key to the command, but the command is your project's own code and runs with your file access, so it could read the cases file or the store. Not naming the cases file to the command does not hide it, because the command can read `molabel.toml` and find it. If that matters, run the system under test somewhere that cannot read the project folder, such as a container or another machine.
- Outside a git repository it cannot tell when your files change, so results from before and after an edit can mix. `molabel run` says so.
- Raising the timeout does not retry trials that already used all their attempts.

## What do I run next?

`molabel status` lists what stands between your project and a final decision, in order, each with the exact command that fixes it: check a route with `molabel doctor`, check a judge with `molabel calibrate`, run trials with `molabel run --go`, grade with `molabel grade`. Some fixes are edits to `molabel.toml`, and it says so. When nothing blocks, it prints each claim's final result. It only reads, asks no model, and exits 5 while something blocks. Run what it says until it says nothing blocks; an agent can do the same with `status --json`, whose shape is in [docs/DESIGN.md](docs/DESIGN.md#status-gate-and-export).

In CI, `molabel gate` fails with exit code 3 when a claim's final result is worse. Weak, unfinished and "cannot tell" results pass, and it prints each one with its reason. `molabel gate --strict` also fails, with code 6, when the evaluation did not complete for a claim: no saved plan, trials or grading unfinished, too many results missing, a judge not checked, or a weak "worse". A final "cannot tell" for any other reason passes it. `gate` stores nothing, while `report` stores the first final result it reaches, so a gate in CI never counts as a look. `gate --strict` judges claims, so when every claim's check applies to no case it passes even if trials failed, and `molabel status` still reports those failed trials.

## Practice, test and sealed splits

Keep the cases you tune on apart from the ones you check with. A case may name a `split`; one that names none is in `practice`. Declare every other split and its access in `molabel.toml`:

```toml
[splits]
test = "open"
final = "sealed"
```

Every command that runs, grades or reads results works on one split, `practice` unless `--split <name>` names another: `run`, `grade`, `report`, `status`, `gate`, `export`, `review`, `gold`, `calibrate`, `import` and `compare`. A plan, its claims and their looks belong to one split, so a report on practice never mixes in test cases, and the final results counted for a comparison are those of its split. A saved plan lists only its split's case keys. Trials share the same comparison settings when the runner protocol, command and stages match.

A sealed split is kept for a final check. A command opens it only with `--split <name> --unseal`; without `--unseal` it is refused, and `--unseal` on an open split is refused too. Trials run while a named split is open remain usable if it is sealed. Status and report show how many trials ran and how many were imported while it was open. Each opening records a unique id, the command and the time. Both `status` and `report` say "sealed split final was opened 3 times". `status` never gives a command that opens a sealed split: deciding to open it is a person's call.

`import` places a row only in the split it names: a row whose case is in another split is refused with its line and the `--split` that would take it. `export` writes only the named split's cases, trials, outputs and verdicts, and the plans and looks of that split. Removing a case from the config preserves its export history. Assigning the case to another split excludes its history from its former split's export.

Keys may live in their own file, `keys = "keys.jsonl"` at the top of `molabel.toml`, one `{"id": "...", "key": "..."}` per line; a case may not have a key in both. The run command gets one case's input through `MOLABEL_INPUT` and nothing else of the cases or keys files: no key, part, context or other case reaches its arguments, environment or working folder. It is still not sandboxed: it runs as you and can read any file you can, the cases and keys files included.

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

**Source material and quotes.** A case may name `context`: a file, relative to the cases file, holding the material its answers were written from, or an object from a stage to such a file when each stage was written from different material, such as a conversation as it stood at each request. A judged check with `context = true` shows the judge that file's text for the stage in its own marked block, for every part when the check is on parts. The run command never sees it, and editing it reruns no trial: only the verdicts of that case, for checks with context, are asked again. A file that cannot be read, or a stage the case names no file for, makes those verdicts "unknown" with the reason, and needs no judge check. A context file may be anywhere, outside the project or behind a link: wherever it is, its text is sent to the judge's route, so never name a file that holds secrets. Context files and known-answer files only grade, so in a git repository editing one reruns no trial unless `inputs` lists it.

A judged check with `quote = true` asks the judge to back each "yes" with a short passage copied from the output. MoLabel looks for it in the output after making curly quotes straight, dashes hyphens and every run of whitespace one space. The whole quote must be found, however long. A "yes" whose quote is missing or not found is asked once more, alone with the other such items of its batch, and that is the only extra call: if it still has none, or the reply cannot be read, it is "unknown". If a usage limit stops the second call, the batch's other answers are kept and only those items wait for the next `grade`. With `quote` off, a quote the judge volunteers is ignored. A "no" needs no quote. The quote is kept in the verdict's note.

Turning `context` or `quote` on makes a new judge, which must pass `molabel calibrate` again. Its known-answer items must then ask what grading asks: with `context = true` each item gives its material as `"context"` text or `"context_file"`, a path from the items file's folder, and without it no item may; with `quote = true` a "yes" counts as right only with a quote found in the item's output.

`people = "none"` turns off every human step: checks marked for a person are skipped, and nothing waits for input.

## Human review

A check can be answered by a person:

```toml
[checks.reads-well]
by = "person"
stage = "answer"
question = "Would you send this reply to a customer?"
answer = "pass_fail"            # or "scale" with min and max from 0 to 9, or "pick"
```

`molabel review` serves a page on this machine only and prints its address; open it in a browser (`--open` does that for you). It shows one output at a time, blind, in a shuffled order that mixes the variants. Keys: `y` pass, `n` fail, or a digit on a scale; `s` if you cannot say; `u` to go back one and change it; and a note field. It shows how many are left, and stops when you close it, after `--limit <n>` answers, or on Ctrl+C. `--reviewer <name>` names you (default: `MOLABEL_REVIEWER`, then your user name), and `--seed <n>` fixes the order. `molabel status` asks for `molabel review` while a person check has unanswered items.

A person's answers count as they are, with no judge check. A score on a scale counts as (score - min) / (max - min), from 0 to 1, and the report says so. A changed answer is stored as a new revision, and the latest is the one read. Identical outputs from two variants are shown once, and the answer counts for both.

A person can also compare variants directly. With `answer = "pick"` (and `variants = [...]`, all of them by default), the page shows a slot's outputs side by side, labelled A, B and on in a shuffled order, and the person picks the better one with `a`, `b`, ...; `=` says they are the same. The order shown is stored with each pick. A slot where the variants wrote the same output counts as the same with no person asked. A claim on a pick check counts each slot +1 when its left variant was picked, -1 when its right was, and 0 for the same, and is decided by the same rule as any other claim. The report also shows how often each position was picked, so a habit of picking A shows.

A judged check can name the person check it should agree with, `agrees_with = "<check>"`, and the report then says how often the judge matches the person on the same outputs, with a 95% Wilson interval, and each kind of disagreement.

It can name a second judged check instead, to see how often two judges agree. The second judge must answer the same items: the same stage or stages, parts, key, context and quote settings, or the config is refused at the line. `sample = 0.2` on the first judge asks the second about a fifth of the items; an item is in the sample by a hash of its identity, so a rerun or an added case never changes which items were sampled. Each second judge belongs to one primary check. Primary grading and calibration run first. A secondary usage limit is reported separately. `status` and `report` keep its reason visible for the affected sample until grading resumes and those items are answered. Imported trials need only the primary verdicts. The second judge must pass `molabel calibrate` like any judge before it is asked. Its verdicts never count toward a claim, it has no rows of its own, and a claim cannot measure it: the report gives only the agreement on the sampled items both judges answered yes or no, with a 95% Wilson interval, each kind of disagreement, and how many were left out as unknown, not applying or not answered yet. It gates nothing: `status` lists its calibration and its unfinished grading as notes, never as blockers.

`molabel gold` writes each person check's settled answers (the latest answer to each item, leaving out "cannot say") to `gold/<check>.jsonl` for practice or `gold/split-<name>/<check>.jsonl` for another split, one line per item, in the same bytes every time. A named split travels with each gold row, including when you use `--out`. Calibration rejects rows tagged for another split. Commit it. A pass or fail gold file works as a judge's `known` file, to test a judge on people's answers.

The page never receives a variant's name or id, a route, a trial number or a file path. List words to hide in `mask = ["word", ...]` at the top of `molabel.toml`. An output's content can still give its variant away: MoLabel only makes sure it does not say.

## Results graded elsewhere

When another harness already ran and graded your cases, `molabel import <file>` stores its verdicts, so MoLabel decides your claims from them. The file is JSON Lines, one verdict per line:

```
{"source": "lab-run-7", "case": "c01", "variant": "agent", "repeat": 1, "stage": "answer", "check": "covers", "part": "p3", "value": "yes", "reason": "line 4 says it"}
```

- `source` names where the verdicts were graded. `case`, `variant`, `stage` and `check` must be names `molabel.toml` and the cases file already have, and `repeat` is the trial number, from 1 to `trials`.
- `part` is the part id, for a check on parts and only then.
- `value` is `yes`, `no`, `unknown`, `na` or a number from 0 to 1. `reason` is optional: an unknown verdict's reason, or a note.
- A row naming anything the config lacks, or a value it cannot read, refuses the whole file with its line number, and nothing is stored.
- Each repeat of a case on a variant that a file names must have every verdict the config's checks ask of it, since nothing else grades an imported trial. A check on a stage the case does not have asks for no row. A row of a check on several stages names one of its stages, and a case needs rows only on the stages it has. A person check that applies to a repeat refuses its import, since a person would have nothing to look at, unless `people = "none"`.

Importing a file twice stores nothing the second time. A row that disagrees with what an earlier import stored is refused with its line, never overwritten.

A repeat of a case on a variant is filled by `run --go` or by an import, never both, and by one source: an import refuses a repeat MoLabel already ran, and `run --go` counts an imported repeat as done and never runs it again. So you can import one variant's results and run another. MoLabel stores no output for an imported trial, `grade` never grades one, a judge needs no calibration for verdicts it did not give, and `report` and `status` say how many trials were imported and from where. In a git repository an imported trial belongs to the tree it was imported on, like a trial MoLabel ran: after an edit, import the file again.

## Which models can I use?

`molabel doctor` looks for the model access already on your machine: the OpenCode, Claude and Codex CLIs you are logged in to, Ollama on its usual port, and any route your `molabel.toml` names. It asks each one a one-line question with a 20 second limit and prints a row per route: ready, not installed, not logged in, or error, with the version, the login, the usage limit where the route reports one, how long the question took, and which route it suggests as a judge and which as a fallback. A second `doctor` shows the saved result and when it was checked; `--fresh` checks again. `--json` prints the same facts. Each fresh check costs one small question per ready route.

MoLabel starts your own installed CLI and never reads its login files. It never prints a key. Name routes in `molabel.toml`, and point a judged check at one with `route`:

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

## Develop

Needs Node 24 or later.

```
npm ci
npm run typecheck
npm run lint
npm test
npm run build
node dist/bin.js --version
npm run check:bin       # after npm install --global .
npm run check:kill
npm run check:resume
npm run check:report
npm run check:decision
npm run check:compare
npm run check:doctor
npm run check:judge
npm run check:status
npm run check:init
npm run check:review
npm run check:pick
npm run check:score
npm run check:stages
npm run check:parts
npm run check:import
npm run check:import-large
npm run check:splits
npm run perf:store
npm run perf:run
npm run perf:report      # -- 2400 for 24,000 verdicts
npm run perf:worktree
npm run perf:doctor
npm run perf:grade
npm run perf:status
npm run perf:init
npm run perf:review
npm run perf:pick
npm run perf:parts     # 1,000 cases x 24 parts on 2 variants
```

`npm run live:judge` asks the OpenCode judge about 40 planted items at batch sizes 1 and 10. It calls a real model and costs subscription usage, so it is not part of CI.
