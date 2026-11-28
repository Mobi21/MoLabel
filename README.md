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
