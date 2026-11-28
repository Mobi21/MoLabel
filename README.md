# MoLabel

<!-- DRAFT: wording needs Mobi's approval before it is treated as final. -->

MoLabel tells you whether a change to your agent system made it better, and how sure that answer is.

This repository was restarted from zero on 28 November 2026. Nothing is usable yet. The build plan is in [docs/PLAN.md](docs/PLAN.md) and the record shapes will be in [docs/DESIGN.md](docs/DESIGN.md).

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
```
