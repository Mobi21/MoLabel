# Recorded CLI output

Each `.out` file is what a CLI printed on stdout, used by the route tests.

Recorded on 28 November 2026 on Windows with opencode v2.3.2, Claude Code 2.1.330 and codex-cli 0.171.0, prompt on stdin:

- `*-ok.out`: a normal reply to "Reply with the single word: ready".
- `*-logged-out.out`: the same call with the CLI pointed at an empty home folder (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or the `XDG_*` folders for opencode). opencode then says only "Model unavailable", the same as for an unknown model, so its login comes from `opencode auth list` instead.
- `opencode-auth-list.out`: `opencode auth list --format json`, kept to names and kinds of connection.
- `claude-auth-in.out`, `claude-auth-out.out`: `claude auth status`. The logged-in one has made-up account fields.

Constructed, not recorded, because no usage limit could be reached on purpose: `*-limit.out`. Each copies the shape of that CLI's recorded failure and puts a limit message in it.
