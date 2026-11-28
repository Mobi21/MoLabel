# MoLabel

<!-- DRAFT: wording needs Mobi's approval before it is treated as final. -->

MoLabel tells you whether a change to your agent system made it better, and how sure that answer is.

This repository was restarted from zero on 28 November 2026. It can run a project's cases and store the results, and it cannot yet grade or compare them. The build plan is in [docs/PLAN.md](docs/PLAN.md), and what is stored and how a run works is in [docs/DESIGN.md](docs/DESIGN.md).

## Run

In a project folder with a `molabel.toml`:

```
molabel run              print the plan: what is stored and what is left to run
molabel run --go         run what is left; the same command resumes after a stop
molabel run --held-out   include held-out cases
molabel run --json       the same facts as JSON
```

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
```
