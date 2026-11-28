# Design

This file describes what MoLabel stores, how a run works, how code checks grade it, and how a report decides each claim, with the measured coverage of its interval.

## The store

Everything MoLabel knows is an append-only log of records in `.molabel/store.db`, plus one file per stored content under `.molabel/objects/`. Nothing is updated or deleted.

- **Every record has a key**, which is a hash of the fields that name it. Writing a record whose key is already stored does nothing.
- **Records are written in groups.** A group is one transaction, so after a crash either all of a group is stored or none of it.
- **Content files come first.** Every output in a group must name content that comes with the group or is already stored, by its SHA-256 hash. That is checked before anything is written, so a refused group leaves nothing behind. A content file is then written and flushed before the group that names it is stored. A reader does not return an output whose content file is missing.
- **One process writes at a time.** A group takes SQLite's write lock before it writes anything. A second writer waits up to 5 seconds for it, then fails with "database is locked".
- **This is tested against a killed process, not a power cut.**

Planning a run is then a calculation: the keys the config asks for, minus the keys already stored. Resume, caching and regrading all follow from that.

## Records

Each record carries a version number, `v`. A later version may add a field, and it must ship a test that old records still load.

| Record        | What it is                                     | Fields that make its key                                                   |
| ------------- | ---------------------------------------------- | -------------------------------------------------------------------------- |
| `case`        | One input to the system under test             | `id`, `family`, `group`, `heldOut`, `input`, `key`                         |
| `variant`     | One version of the system under test           | `settings`, `tree`                                                         |
| `output`      | Something the system produced                  | `content`, `parent`, `locator`                                             |
| `trial`       | One variant working one case once              | `variant`, `case`, `n`, `attempt`, `evaluation`                            |
| `check`       | One question asked of an output                | `name`, `by`, `answer`, `ask`, `scale`                                     |
| `grader`      | Whoever answers a check                        | `by`, `identity`                                                           |
| `verdict`     | One grader's answer to one check               | `check`, `outputs`, `context`, `grader`                                    |
| `measurement` | A named number for one trial                   | `trial`, `name`, and `stage` when it has one                               |
| `claim`       | A sentence naming one measure and two variants | `text`, `measure`, `left`, `right`, `improveBy`, `regressBy`, `claimsFile` |
| `plan`        | What a run set out to do                       | `evaluation`, `variants`, `slots`                                          |
| `run`         | One `run --go` that started                    | `plan`, `evaluation`, `claimsFile`                                         |
| `decision`    | A finished plan's evidence on one comparison   | `plan`, `check`, `left`, `right`                                           |

The exact shapes are in `src/records.ts`. The points below are the ones that are easy to miss.

- **A case** has a `family` and a `group`. Related cases share a family and are averaged together. Families that are not independent of each other share a group. It has a `heldOut` flag, and an optional `key`, which is the expected answer. The key is stored apart from the input and is never given to the run command. Editing any of these makes a new case record under the same `id`, and a trial points at one version.
- **An output** with a `parent` and a `locator` is a part of another output, such as one step of a long answer.
- **A trial** has a status of `complete`, `partial` or `failed`, a list of named stages, and `evaluation`, the hash of the settings that both variants in a comparison must share. The same variant, case and number under other evaluation settings is a different trial. A retry of a failed trial has the next `attempt` number, and the failed attempt stays stored.
- **A verdict** covers one or more outputs, in the order they were shown. Its value is `yes`, `no`, `unknown` with a reason, a score, or a pick. Its key leaves the value out, so one grader gives one answer per check, outputs and context.
- **A grader's identity** is everything that could change its answers. For a code check it is the check's stage and test, its timeout, and `CODE_CHECKS_VERSION`, the version of how molabel compares text, reads JSON and the key, and reads a command's answer. For a model judge it will be the route, the model, the prompt and the batch size.
- **A claim** records `claimsFile`, the hash of the claims it came from. Claims live in `molabel.toml`, so the hash is of the claims as read, not of the file's text: a comment or the order of the tables does not change it.
- **A run record** is stored each time `run --go` starts, before any trial. It names the plan, the trial evaluation hash and the claims hash. The earliest run record under an evaluation hash fixes the claims that results under it are read against. It was added after the first version of the store. Records written before it still load, and a test checks that.
- **A plan** holds the evaluation settings, the variants and every expected comparison slot: family, case, trial number, stage and check. A slot names its case by the case record's key, not its id. With no checks, each slot has `check: null`, one per stage, exactly as before checks existed, so a plan saved then keeps its key. With checks, there is one slot per check, on that check's stage, carrying the check's key. A stage no check looks at has no slot. The plan was added after the first version of the store. Records written before it still load, and its kind keeps `v` at 1 because no earlier shape changed.
- **A decision** is one look: the evidence a finished plan gave one comparison, which is a check and an ordered pair of variants. It holds no claim's outcome, so two claims on the same comparison with different `improve_by` or `regress_by` read one look, and each decides from it with its own settings, whatever order the claims come in. Its `evidence` holds the expected and paired slot counts; the group sizes (groups, families, and the sum of squared group sizes, from which the effective number of groups follows exactly); whether every verdict is unknown; and three estimates with their 95% intervals, with unknowns as 0.5, counted against "better" and counted against "worse". An interval is null with fewer than two groups, or when it is unbounded, which only happens below 5 effective groups. The key leaves the evidence out, because a finished plan's trials and verdicts can no longer change. It was added after the first version of the store, in the same unmerged change as its current shape. Records written before it still load, and a test checks that.
- **The evaluation settings** are what two variants in a comparison must share: the run command as written, the stages, the keys of every case in the config (held-out ones included) and the keys of the checks. The plan stores them in full so a later refusal can name what differs. `TrialRecord.evaluation` is the hash of the run command and the stages only, the two that change how a trial runs, together with `RUNNER_PROTOCOL`, a version of how molabel calls the command. Bumping it makes every stored trial stop counting. So adding a case runs that case alone, editing a case reruns that case, and adding or rewording a check reruns nothing.

## Running

`molabel run` reads `molabel.toml` from the project folder and prints the plan. `molabel run --go` saves the plan and runs what is left. Running the same command again resumes.

- **The config** names `run`, the command for one case as an argument list; `cases`, a JSON Lines file; `stages`, the outputs a trial writes; and one `[variants.<name>]` table per variant, holding the settings it changes. Optional: `trials` (repeats per case, default 1), `timeout` in seconds (default 300), `concurrency` (default 4) and `held_out`, a list of case ids. The file is read by a small reader for the part of TOML these need, and anything else is refused with its line.
- **A case** is one line of the cases file: `id` and `input`, and optionally `key`, `family` (default the id), `group` (default the family) and `heldOut`. A family in two groups is refused.
- **The plan** is a pure function of the config and the stored trials. It is the same whatever is stored, so a resume finds it already saved and leaves it unchanged. Held-out cases are in it only with `--held-out`, which makes a different plan under the same evaluation settings, so the trials of the other cases are reused.
- **A trial** runs the command without a shell, with its input closed, in a fresh empty folder outside the project that holds only `input`, the case input, and `output`. `{project}` in the command is replaced by the project folder. The command gets `MOLABEL_INPUT`, `MOLABEL_OUTPUT`, `MOLABEL_SETTINGS` (the variant's settings as JSON), `MOLABEL_CASE` and `MOLABEL_TRIAL`, and any `MOLABEL_` variable molabel itself inherited is removed. The key is in none of these.
- **Outputs** are files in `output`, one per declared stage, named after it. A trial is `complete` when it exits 0 with every stage, `partial` when it exits 0 with some missing, and `failed` when it crashes, times out, cannot start, or writes a file that is not a declared stage. A failed trial stores its reason and no outputs.
- **Retries.** A slot with a complete or partial attempt is done. A slot whose latest attempt failed is run again with the next `attempt` number, up to 3 attempts in all. Each failed attempt stays stored. Partial trials are not retried: the command ran to the end and chose what to write.
- **One writer.** The commands only write files. This process reads them and commits each trial as one group as soon as it ends, before starting the next command in its place. With `concurrency = 1` a trial therefore starts only after the one before it is stored.
- **One run at a time.** `run --go` takes a lock on the project's store before it reads the stored trials and holds it until the last trial is committed, so two runs never plan and run the same trial. A second `run --go` exits at once with code 75 and names the process that holds the lock. The lock is an exclusive SQLite lock on `.molabel/run.lock`, which the operating system drops when its holder ends, so a killed molabel never leaves a stale lock. `.molabel/run.pid` names the holder. `run` without `--go` only reads and takes no lock.
- **Ending a command.** A timeout ends the command and every process it started, including ones whose parent has already exited. On POSIX the command runs in its own process group and the group is killed. On Windows, which has no process groups, the processes it started are found by parent process id, keeping only those created after the command started, and ended; this takes about half a second. A process that leaves the group by itself, with `setsid` for example, is not found. After the kill molabel waits at most 2 seconds more for the command's stderr to close.
- **Stopping molabel.** Ctrl+C ends every running command the same way, stores none of their trials, and exits with code 130. A second Ctrl+C exits at once. A hard kill of molabel ends nothing by itself: on POSIX its commands keep running until they end; on Windows Node ends the commands molabel started, but not processes they started detached. Their trial folders stay in the system's temporary folder. None of their trials were stored, so the next run does them again.

## Grading

`molabel grade` fills in what is missing: the verdicts the config's checks ask for, minus the verdicts stored. It runs no trial and takes the same run lock as `run --go`.

- **A check** is a `[checks.<name>]` table with a `stage` and a `type`: `contains`, `equals`, `json` or `command`. `key = true` compares with the case's key; otherwise `contains` and `equals` take a fixed `value`. `equals` ignores whitespace at either end. `json` passes when the output is JSON, has every field in `fields` if any are listed, and, with `key = true`, equals the key read as JSON, whatever the order of its fields. The key is read first, so a case whose key is missing or not JSON is unknown whatever the output holds, and an output that is not JSON under a sound key is "no".
- **A command check** runs like the run command, through the same code: no shell, input closed, `{project}` replaced, inherited `MOLABEL_` variables removed, a `timeout` (default 30 s), and the whole process tree ended at the timeout. It starts in an empty folder holding `output`, the stage's content, named by `MOLABEL_OUTPUT_FILE`. With `key = true` the folder also holds `key`, named by `MOLABEL_KEY_FILE`. The command answers by writing `yes` or `no` to the file `MOLABEL_ANSWER_FILE` names, whitespace at either end ignored, and exiting 0. A file, not stdout, so the command can print what it likes and a crash halfway through a line cannot read as an answer.
- **"Unknown" is never "no".** A check that cannot run gives unknown with a reason: the trial did not write the stage, the case has no key, the key is not JSON, or the command exited with any code but 0, was killed, timed out, could not start, or exited 0 without writing `yes` or `no`. Node and Python both exit 1 on an uncaught error, which is why no exit code means "no": a crash is unknown. `CODE_CHECKS_VERSION` 2 made this change, so verdicts stored under the exit-code reading of version 1 no longer count.
- **Which trials are graded.** For each variant, case and repeat in the config, the latest attempt that is complete or partial under the current evaluation hash. There is at most one, since such an attempt is never retried. Held-out cases are graded when they have trials.
- **A verdict's key** is the check, the stage's output, the key's hash as context when the check reads the key, and the grader. A code check's answer depends on nothing else, so trials with the same output and key share one verdict. A trial that did not write the stage gets its own verdict, with the trial's key as context. Adding a check grades only that check. Rewording a check, or changing its timeout, makes a new check and a new grader, so only that check is graded again. A timed-out check stays "unknown" until its settings change. A check command's identity is its argument list, not the files it runs, so editing a check script does not regrade; rename the check or change its command to regrade, until PR5 hashes the project's files.
- **Grading is a command of its own**, not part of `run --go`. A changed check is answered by `grade` alone, which visibly runs no trial. `run --go` keeps one job, running trials. And the judges PR7 adds cost money and hit usage limits, so they are better as a step a person starts.

## Plans and runs

A plan is a pure function of the config and the stored trials. Adding a check gives a new plan, with a new key and slots that carry the check, under the same trial evaluation hash, so every stored trial counts toward it and nothing reruns. The plan saved by an earlier run stays stored as it was. `run --go` saves the plan the config gives each time it starts, even with nothing to run, so after adding a check `run --go` saves the new plan and runs 0 trials. `report` always reads the plan the current config gives, and says when no run has saved it. Its decisions use that plan's slots as the run stored them; see "The decision".

## Measurements

A measurement is a named number for one trial.

- **From the project.** `measurements = "<stage>"` names a declared stage in which the run command writes a JSON object of numbers, such as `{"cost_usd": 0.04}`. `grade` reads it and stores one record per name, with the stage it came from, so naming the stage later needs no rerun. The stage is part of the record's identity, so switching `measurements` to another stage that reports the same name stores that stage's number beside the first, and the report shows only numbers from the stage named now. A stage that is not such an object is listed and stores nothing for that trial. Project measurements stored before the stage was recorded have none; the report leaves them out, and the next `grade` reads the stage again.
- **From molabel.** Each trial's wall-clock time, from starting its command to its end, is stored as `molabel.wall_s` with the trial and no stage. Names starting with `molabel.` are molabel's own.

## Report

`molabel report` prints a decision for each claim, then, for each check and variant, the pass rate (yes over yes and no), the share of verdicts that are unknown, the rate if every unknown were a no and if every unknown were a yes, and how many expected slots have a verdict. It prints each measurement's mean per variant over the trials in the report. `--json` carries the same numbers. Held-out cases are left out unless `--held-out` is given.

When the claims differ from those in force when the first run under the current evaluation hash started, the report's first line says so and gives both hashes. A later run does not move that starting point.

A report only reads, takes no lock and creates no store, with one exception: the first report to reach a finished plan's look at a comparison stores it as a `decision` record, so later reports can count it. It takes the run lock, stores its new looks (a look another report stored first is skipped by its key), and makes the report again under the lock, so the final-result counts it prints are the ones stored. A report that finds its looks stored already only reads. If another molabel holds the lock, the report prints each decision, says on each claim that the final result is not recorded yet, and says that the counts shown are of recorded final results only. The next report records it.

`report` exits with code 3 when any claim's final result is "worse" and not weak. Interim, weak and "cannot tell" results exit 0. The other codes are 1 when `run --go` stored failed trials, 64 for a usage error, 75 when the project is locked, 78 for a config error and 130 after Ctrl+C.

## The decision

This is the rule, in the order it is applied. `src/stats.ts` holds it as pure functions, with no input, output or random numbers. `src/report.ts` reads the store and hands it the paired slots.

**Which plan.** A decision uses the plan the config gives now, as a run saved it: its slots are read from the stored plan record. The plan's key covers its slots, so a stored plan with that key has exactly those slots, and a config edited since the run gives a new plan with no stored record. The claim then says "no decision: no run has saved this plan", and `molabel run --go` saves it. A report never falls back to an older saved plan, because that plan's slots belong to another config.

**Comparable runs.** The decision is refused when the two variants' paired trials ran under different trial evaluation hashes, or one variant's under more than one. The message names the difference, the run command, the stages or the runner protocol, read from the saved plans' evaluation settings. A variant declares its settings, so these are what it must not change. Today the report pairs only trials run under the plan's own evaluation hash, so through the command line the refusal cannot happen. It guards the pairing for PR5, where variants run from other checkouts.

**What is estimated.** A claim names one check. Each slot of the saved plan with that check has a value on each variant: yes is 1, no is 0, unknown is 0.5. A check on parts will give its slot the average over the slot's parts, so parts are never paired one by one. A family's value is an average taken in steps: checks within a stage, stages within a trial of a case, cases within a trial, and trials within the family. Its difference is its left value minus its right value. The estimate is the mean of the family differences.

**Pairing.** A slot enters when it has a verdict on both variants, so both sides are averaged over the same slots. A family with no slot that entered drops out. The missing share is the claim's expected slots that did not enter, divided by all its expected slots.

**The interval.** Let G be the number of groups, N the number of families, and for each group n its families and S the sum of their differences. Then

- estimate = (sum of S) / N
- variance = G / (G - 1) x (sum over groups of (S - estimate x n)^2) / N^2
- effective groups = N^2 / (sum of n^2), which is G when the groups are the same size and falls when one dominates
- interval = estimate -/+ t(0.975, effective groups - 1) x sqrt(variance)

The degrees of freedom are fractional in general. Up to 10,000 degrees of freedom, `studentTQuantile` inverts Student's t distribution, written through the regularized incomplete beta function, by bisection. It matches published values to 1e-12 at 0.5, 1, 1.5, 2, 2.5, 3, 4, 4.8, 5, 7, 10, 30, 100 and 10,000 degrees of freedom. Above 10,000 bisection loses digits, because the incomplete beta function cancels when df / (df + t^2) is that close to 1: at 1e8 it gave 1.959963962 where the true value is 1.959964008. There the t point comes from Hill's expansion in powers of 1 / df around the normal point, to four terms, with the normal point from Wichura's AS 241. It matches values computed at 40 digits to 1e-14 at 10,001, 1e6 and 1e8 degrees of freedom, for p of 0.975 and 0.999.

The sums in the estimate, the group sums and the sum of squares use compensated summation, so each is within about one rounding of the exact sum however many terms it has. A plain running sum of 18 family differences of -0.1 gave an upper bound of -0.10000000000000002, which is below minus 0.1. The interval assumes the groups are independent. With fewer than two groups there is no interval.

**Settings.** A claim has `improve_by` and `regress_by`, shares from 0 to 1, both 0 by default. "Better" means the lower bound is above `improve_by` by more than 1e-9. "Worse" means the upper bound is below minus `regress_by` by more than 1e-9. Anything else is "cannot tell", so a bound exactly at a threshold, or within rounding of it, cannot tell. The tolerance is sized from the numbers: every value is a share from -1 to 1, and with compensated sums a computed bound is within a few dozen roundings of 2^-53 of the exact one, below 1e-14, since t is at most 2.78 once there are 5 effective groups. Over 3,000 seeded layouts whose exact interval sits on a threshold, the largest error measured was 3.3e-16. 1e-9 is 10^5 times the bound, and it is one verdict in a billion slots, so it loses no real effect. Two identical variants give an interval of exactly 0 to 0, which is never below minus `regress_by`, so they are never "worse", whatever `improve_by` is.

**The rules, first that applies wins.**

1. **Interim.** The plan has trials left to run or retry, or a finished trial with a slot not graded. The report shows the estimate and interval so far, and never says better or worse. A trial that used all its attempts counts as finished, and its slots are missing.
2. **Incomplete.** More than 10% of the claim's expected slots are missing: "cannot tell: incomplete". Exactly 10% is allowed.
3. **Too few cases.** Fewer than 5 effective groups: "cannot tell: too few cases".
4. **Too many unknown verdicts.** Every verdict on both sides is unknown, or the result is "better" or "worse" and no longer holds when recomputed with every unknown counted against it. Against "better", an unknown is a no on the left and a yes on the right. Against "worse", it is a yes on the left and a no on the right.
5. **Better, worse or cannot tell**, from the interval and the settings.
6. **Weak.** From 5 up to and including 8 effective groups, a result of step 5 is marked "weak". The results of steps 1 to 4 carry no mark. `report` does not exit 3 on a weak "worse", and `gate` in PR8 will treat weak as "cannot tell".

The group-size rules and the missing share compare whole numbers, such as N^2 against 5 x (sum of n^2), so a boundary such as exactly 5 effective groups or exactly 10% missing is never moved by rounding.

**Looks.** A finished plan gives one look per comparison, however many claims read it, and adding cases or checks makes a new plan. A claim on a finished plan decides from its look's stored evidence once there is one, so later reports decide exactly as the first did. Each claim shows how many final results its comparison has: the stored `decision` records with the same check and the same left and right variants, across all plans. A look counts whatever its claims say, "cannot tell" included, and a look not stored yet is not counted. The 95% level holds for one planned look only. Version 1 shows the count and does not correct for it.

### Coverage

`src/coverage.test.ts` simulates runs with no real difference and counts how often the interval contains zero. Each row is 1,500 seeded runs. Equal groups hold 3 families each. A smooth difference is a normal group effect plus a normal family draw. A near-binary difference is the difference of two passes at the same chance, drawn from 0.6 to 0.98 per group, so it is -1, 0 or 1. In the unequal layouts every family in a group shares one difference, the hardest case for the interval. The test fails below 91%, a floor that catches a broken implementation and is not proof of 95% on real projects. Measured on 28 November 2026:

| Groups                                 | Smooth | Near-binary |
| -------------------------------------- | ------ | ----------- |
| 8 equal                                | 95.0%  | 93.2%       |
| 15 equal                               | 94.1%  | 95.4%       |
| 40 equal                               | 95.5%  | 93.1%       |
| 4,2,2,1,1,1,1,1, shared within a group | 92.9%  | 98.3%       |
| 8,1,1,1,1,1,1,1, shared within a group | 96.5%  | 99.6%       |

The shared near-binary rows are high because many runs draw 0 in every group, which gives a zero-width interval at 0. With sizes 20,1,1,1,1,1,1,1 there are 27^2 / 407 = 1.8 effective groups, and all 1,500 runs give "too few cases", as the test checks.

## What the runner does not do

- **It does not sandbox the run command.** Molabel never hands the key to the command, but the command is the project's own code and runs with the user's file access, so it could read the cases file or the store. Not naming the cases file to the command does not hide it, because the command can read `molabel.toml` and find it. If that matters, run the system under test somewhere that cannot read the project folder, such as a container or another machine.
- **It does not notice edits to the project's code.** Until PR5 adds a hash of the project's files to a variant, editing the project's code does not make stored trials stale. After such an edit, results from before and after it can mix.
- **It does not retry exhausted trials when the timeout is raised.** The timeout is not part of a trial's evaluation hash, so raising it does not retry trials that already used all their attempts.

## Speed

Keys are hashes, so inserts land all over the index. Writing 100,000 verdicts in groups of 1,000 took a median of 1,497 ms on the development machine. The same rows written with bare `node:sqlite` took 1,077 ms. `npm run perf:store` repeats the measurement.

With a no-op run command, molabel adds 7.0 ms per trial on the development machine, the median of 10 runs of 50 trials at concurrency 1 (37.5 ms per trial in all, 30.5 ms of it starting the command). About 1.4 ms is making and removing the trial folder, 2.0 ms is the commit with its flushed content file, and the rest is startup and storing the cases, spread over the trials. `npm run perf:run` repeats the measurement.

`molabel report` over 10,000 verdicts (1,000 cases, 2 variants, 5 checks) took a median of 159 ms of 10 runs on the development machine, where `molabel --version` took 49 ms. Measured in one process, building the report takes about 84 ms, of which 27 ms is reading and parsing the 10,000 verdict rows and 7 ms the 2,000 trials. Loading the modules takes 14 ms and the config 11 ms. `npm run perf:report` repeats the measurement. The probe is new in PR3, and later PRs are held to it.

From PR4 the probe's store also holds the saved plan, a run record and one claim, so each timed report decides that claim over 1,000 paired slots, after a first report has stored its look. It took a median of 175 ms of 10 runs, with `molabel --version` at 51 ms. The same store without the claim took 160 ms, so deciding one claim adds about 15 ms. PR3's figure of 159 ms is the reference, and 175 ms is 1.10 times it.

- **On Windows it cannot guarantee that every descendant process is ended.** Windows has no process groups, so molabel finds the tree by parent process id with a PowerShell helper, which has 5 seconds to finish. If the helper is missing, fails or runs out of time, molabel ends the command itself and stops waiting 7 seconds after the cut, and descendants may be left running. A process whose parent chain was broken before the helper looked is not found.

### A look belongs to one grader

A decision record's key holds the plan, the check, the grader and the two variants. A changed grader, such as a new version of the check code, answers every slot again. Its look is then a new record, decided from the new verdicts, and the look stored under the old grader is not read.
