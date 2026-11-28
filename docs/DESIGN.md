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

The exact shapes are in `src/records.ts`. The points below are the ones that are easy to miss.

- **A case** has a `family` and a `group`. Related cases share a family and are averaged together. Families that are not independent of each other share a group. It has a `heldOut` flag, and an optional `key`, which is the expected answer. The key is stored apart from the input and is never given to the run command. Editing any of these makes a new case record under the same `id`, and a trial points at one version.
- **An output** with a `parent` and a `locator` is a part of another output, such as one step of a long answer.
- **A trial** has a status of `complete`, `partial` or `failed`, a list of named stages, and `evaluation`, the hash of the settings that both variants in a comparison must share. The same variant, case and number under other evaluation settings is a different trial. A retry of a failed trial has the next `attempt` number, and the failed attempt stays stored.
- **A verdict** covers one or more outputs, in the order they were shown. Its value is `yes`, `no`, `unknown` with a reason, a score, or a pick. Its key leaves the value out, so one grader gives one answer per check, outputs and context.
- **A grader's identity** is everything that could change its answers. For a model judge that is the route, the model, the prompt and the batch size.
- **A claim** records `claimsFile`, the hash of the claims file it came from, which is fixed before a run starts.

## Speed

Keys are hashes, so inserts land all over the index. Writing 100,000 verdicts in groups of 1,000 took a median of 1,497 ms on the development machine. The same rows written with bare `node:sqlite` took 1,077 ms. `npm run perf:store` repeats the measurement.
