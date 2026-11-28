# Design

This file describes what MoLabel stores. PR4 adds the decision rule and the measured coverage of its interval.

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
| `measurement` | A named number for one trial                   | `trial`, `name`                                                            |
| `claim`       | A sentence naming one measure and two variants | `text`, `measure`, `left`, `right`, `improveBy`, `regressBy`, `claimsFile` |
| `plan`        | What a run set out to do                       | `evaluation`, `variants`, `slots`                                          |

The exact shapes are in `src/records.ts`. The points below are the ones that are easy to miss.

- **A case** has a `family` and a `group`. Related cases share a family and are averaged together. Families that are not independent of each other share a group. It has a `heldOut` flag, and an optional `key`, which is the expected answer. The key is stored apart from the input and is never given to the run command. Editing any of these makes a new case record under the same `id`, and a trial points at one version.
- **An output** with a `parent` and a `locator` is a part of another output, such as one step of a long answer.
- **A trial** has a status of `complete`, `partial` or `failed`, a list of named stages, and `evaluation`, the hash of the settings that both variants in a comparison must share. The same variant, case and number under other evaluation settings is a different trial. A retry of a failed trial has the next `attempt` number, and the failed attempt stays stored.
- **A verdict** covers one or more outputs, in the order they were shown. Its value is `yes`, `no`, `unknown` with a reason, a score, or a pick. Its key leaves the value out, so one grader gives one answer per check, outputs and context.
- **A grader's identity** is everything that could change its answers. For a model judge that is the route, the model, the prompt and the batch size.
- **A claim** records `claimsFile`, the hash of the claims file it came from, which is fixed before a run starts.
- **A plan** holds the evaluation settings, the variants and every expected comparison slot: family, case, trial number, stage and check. A slot names its case by the case record's key, not its id. `check` is null until checks exist, so adding checks makes new slots and leaves a plan saved earlier as it was. The plan was added after the first version of the store. Records written before it still load, and its kind keeps `v` at 1 because no earlier shape changed.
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

## What the runner does not do

- **It does not sandbox the run command.** Molabel never hands the key to the command, but the command is the project's own code and runs with the user's file access, so it could read the cases file or the store. Not naming the cases file to the command does not hide it, because the command can read `molabel.toml` and find it. If that matters, run the system under test somewhere that cannot read the project folder, such as a container or another machine.
- **It does not notice edits to the project's code.** Until PR5 adds a hash of the project's files to a variant, editing the project's code does not make stored trials stale. After such an edit, results from before and after it can mix.
- **It does not retry exhausted trials when the timeout is raised.** The timeout is not part of a trial's evaluation hash, so raising it does not retry trials that already used all their attempts.

## Speed

Keys are hashes, so inserts land all over the index. Writing 100,000 verdicts in groups of 1,000 took a median of 1,497 ms on the development machine. The same rows written with bare `node:sqlite` took 1,077 ms. `npm run perf:store` repeats the measurement.

With a no-op run command, molabel adds 7.0 ms per trial on the development machine, the median of 10 runs of 50 trials at concurrency 1 (37.5 ms per trial in all, 30.5 ms of it starting the command). About 1.4 ms is making and removing the trial folder, 2.0 ms is the commit with its flushed content file, and the rest is startup and storing the cases, spread over the trials. `npm run perf:run` repeats the measurement.

- **On Windows it cannot guarantee that every descendant process is ended.** Windows has no process groups, so molabel finds the tree by parent process id with a PowerShell helper, which has 5 seconds to finish. If the helper is missing, fails or runs out of time, molabel ends the command itself and stops waiting 7 seconds after the cut, and descendants may be left running. A process whose parent chain was broken before the helper looked is not found.
