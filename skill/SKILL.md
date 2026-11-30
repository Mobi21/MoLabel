---
name: molabel
description: Use MoLabel to find out whether a change to an agent project made it better. Use it when asked whether a change to a prompt, an agent, a model or its settings helped or hurt, when asked to set up evals for an agent project, or when a change should be gated on quality in CI.
---

# MoLabel

MoLabel runs a project's cases on two or more variants, grades the outputs with code checks or AI judges, and decides each claim: better, worse, or cannot tell. It needs no person unless a check is marked for one. It tells you what to do next; follow it.

## 1. Set up

If the project has no `molabel.toml`, run `molabel init`. It writes a starter `molabel.toml`, and a `cases.jsonl` with two examples when it finds no cases file. It never overwrites a file.

Then finish the config by reading the project:

- Lines marked `# FILL IN:` hold a placeholder. Replace each value, and the placeholder key itself where it says so (a variant's `setting = ...` becomes the real setting, such as `model = "small"`).
- Lines marked `# GUESS:` are init's guesses. Check each one against the project.
- `run` must start the system on one case, with no shell. It gets `MOLABEL_INPUT` (a file holding the input) and `MOLABEL_OUTPUT` (a folder), and must write one file per stage there, named after the stage. `MOLABEL_SETTINGS` holds the variant's settings as JSON. If the project's entry point does not work this way, write a small wrapper script and point `run` at it.
- Cases are JSON Lines: `id`, `input`, and `key` for the right answer. Write real cases from the project's own examples or tests. Give related cases the same `family`, and families that are not independent the same `group`. Use at least 5 groups, or every claim will say "too few cases". When cases differ in which stages they have, give a case `stages`, the declared stages it has, and have `run` write only the stages `MOLABEL_STAGES` lists. When a case has several requests and one question applies to each, make each request a stage and give the check `stage = "*"` (or a list of stages): it then has one slot per stage the case has, and a claim averages a case's stages first. When an answer is graded against many expected points, put them in the case's `parts`, one list per kind, and give the check `parts = "<list>"`: a check command then reads `MOLABEL_PARTS_FILE` and answers every part of one output at once, as a JSON object from part id to answer.
- Keep one claim per question you were asked. `left` is the variant you expect to be better.

## 2. Loop on status

Run `molabel status --json` and read `blockers`. If `final` is true, stop and go to step 4. Otherwise run the first blocker's `next` command exactly as given (it is an argument list), then run `molabel status --json` again. Repeat.

If the same blocker comes back right after you ran its command, stop and read its `message`: something outside MoLabel needs fixing, such as a run command that fails. `molabel run` and `molabel report` show more detail.

## 3. Blockers that need an edit

When `next` is null, the fix is an edit, not a command:

- `no-config`: run `molabel init`.
- `config-error`: the message names the line in `molabel.toml`. Fix that line. A placeholder from init shows up here until you replace it.
- `no-checks`: add a `[checks.<name>]` table with `stage`, `type` (`equals`, `contains`, `json` or `command`) and `key = true` or a `value`. A `command` check writes `yes`, `no`, a score from 0 to 1 (such as the share of expected points an answer covers), or `na` when the check does not apply to that output, to the file `MOLABEL_ANSWER_FILE` names. Use `na` only for outputs the check is not about, never to drop outputs that fail.
- `no-claims`: add a `[claims.<name>]` table with `text`, `measure` (a check name), `left` and `right` (variant names).
- `judge-no-known`: the judged check needs `known = "file.jsonl"`: items of `{"output": "...", "answer": "yes"}` or `"no"`, at least 5 of each answer by default, written to match what the check asks. Make them honest, including hard items.
- When a judge must read the source an answer was written from, give each case `context` (a file, or a file per stage) and the judged check `context = true`; when a "yes" must be backed by the answer's own words, add `quote = true`. A check with `context = true` needs `"context"` or `"context_file"` on each known-answer item; a check with only `quote = true` needs neither. A context file's text is sent to the judge's route, so never name a file that holds secrets.
- To see how often two judges agree, add a second judged check with the same stage, parts, key, context and quote settings, and set `agrees_with = "<second>"` and `sample = 0.2` on the first. Each second judge belongs to one primary check. A secondary usage limit leaves the primary result available. Read its reason in `status` or `report`. Run grade again to finish its sample.
- `judge-failed`: the judge did not get enough known-answer items right. Change its route, model or question in `molabel.toml`. Do not edit the items to make it pass.

`needs-person` gives `molabel review` as its command, but that command is for a person, not for you. Stop the loop, tell the person how many slots need their answer, and ask them to run `molabel review` and answer in the page it opens. Never answer for them, and never post to the review page yourself. To go on without a person, they can set `people = "none"`, which skips person checks.

`route-not-ready` gives `molabel doctor --fresh` as its command. If it stays not ready, the CLI behind the route is missing or logged out, and the person must fix that. Say so.

## 4. Read the result

`molabel report` prints each claim's result. Each claim is one of:

- **better**: the left variant is better, and the whole 95% interval is above `improve_by`.
- **worse**: the left variant is worse, and the whole interval is below minus `regress_by`.
- **cannot tell**: no answer, for the reason given. "the interval includes no difference" means the data does not show a difference either way. "incomplete" means more than 10% of the results are missing. "too few cases" means fewer than 5 effective groups. "too many unknown verdicts" means the answer depends on checks that could not be made. "the judge is not checked" means the judge has not passed `molabel calibrate`. "the check does not apply to any of its slots" means that in every slot the check command answered `na` for at least one of the two variants, so nothing was left to compare.
- **weak**: a better or worse with only 5 to 8 effective groups. Report it as weak.
- **interim**: trials or grading are not finished. It is not an answer.

A claim on a pick check reads the same way: people picked its left variant's output over its right one more often (better), less often (worse), or the data cannot tell.

The report also counts final results for the same comparison. Each one after the first is another look, and MoLabel does not correct for repeated looks. If the count is above 1, say so beside the result.

Report what the tool says, in its words. Never report "better" or "worse" when it says cannot tell, weak or interim: say "cannot tell" and give the reason, and say what would settle it, such as more cases.

## 5. Did my change help?

In a git repository, `molabel compare main` (or any ref) runs the cases on the working tree and on that ref, grades both, and says for each check whether the working tree is better, worse or cannot tell. It needs `run`, `cases`, `stages` and a check, and no variants.

In CI, `molabel gate` fails when a claim's final result is worse. `molabel gate --strict` also fails when the evaluation did not complete.

When another harness already graded the cases, write its verdicts as JSON Lines rows of `source`, `case`, `variant`, `repeat`, `stage`, `check`, `part` (for a check on parts), `value` (`yes`, `no`, `unknown`, `na` or 0 to 1) and an optional `reason`, and run `molabel import <file>`. A bad row refuses the whole file with its line; fix the row, never the config, to make it pass.

## Rules

- Never edit or delete `.molabel/`. It is the store, and it is append-only.
- Never pass `--unseal`, and never move cases between splits to change a result. Work on `practice`; a person decides when a sealed split is opened, and every opening is recorded.
- Never lower `improve_by` or `regress_by`, change a claim, drop cases, or swap `left` and `right` to get a different answer.
- Never weaken a known-answer file, or remove items a judge gets wrong, to make a judge pass.
- Never pass a key to the run command, and never put an API key in `molabel.toml`; routes name an environment variable with `key_env`.
- Say plainly when the answer is "cannot tell".

## Exit codes

| Code | Meaning                                                                                   |
| ---- | ----------------------------------------------------------------------------------------- |
| 0    | done                                                                                      |
| 1    | some trials failed, were discarded, or a judge failed its check; the same command retries |
| 3    | a claim's final result is worse (`report`, `gate`, `compare`)                             |
| 4    | a judge hit a usage limit; the same command resumes later                                 |
| 5    | `status`: something blocks a final decision                                               |
| 6    | `gate --strict`: a claim's evaluation did not complete                                    |
| 64   | wrong arguments, or `init` found a config already                                         |
| 75   | another molabel is running in this project                                                |
| 78   | `molabel.toml` has an error                                                               |
| 130  | stopped by Ctrl+C; the same command resumes                                               |

## Commands

- `molabel init`, `molabel status --json`, `molabel report`
- `molabel doctor`, `molabel calibrate`, `molabel run --go`, `molabel grade`
- `molabel compare <ref>`, `molabel gate`, `molabel export`
- `molabel import <file>`
- `run`, `grade`, `report`, `gate`, `status`, `review`, `gold`, `calibrate`, `import`, `export` and `compare` accept `--split <name>`. The default is `practice`.
