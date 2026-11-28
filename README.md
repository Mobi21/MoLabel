# MoLabel

<!-- DRAFT: wording needs Mobi's approval before it is treated as final. -->

MoLabel tells you whether a change to your agent system made it better, and how sure that answer is.

This repository was restarted from zero on 28 November 2026. It can run a project's cases, grade the stored outputs with code checks, print each variant's pass rate, and say for each claim whether one variant is better, worse, or whether it cannot tell yet. The build plan is in [docs/PLAN.md](docs/PLAN.md), and what is stored and how a run works is in [docs/DESIGN.md](docs/DESIGN.md).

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
```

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
- Until a later version adds a hash of your project's files to each variant, editing your project's code does not make stored trials stale. After such an edit, results from before and after it can mix.
- Raising the timeout does not retry trials that already used all their attempts.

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
npm run perf:report
```
