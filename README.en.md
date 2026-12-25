# Dragon Rider

[中文](README.md) · [Fork notice](NOTICE-FORK.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

<p align="center">
  <img src="assets/dragon-rider-intro.jpg" alt="Dragon Rider illustration" width="420" />
</p>

Dragon Rider routes native Antigravity Swarm members and supports separately authorized handoffs between Gemini and the official Codex CLI. It stands by whenever TianGong is enabled or its status is unclear.

## Install and check the source

Use Node.js 22.13 or newer. Download `dragon-rider-v0.6.0.zip` from [the published release](https://github.com/erii0811/TianGong/releases/tag/v0.6.0). Wait until the host is idle. Extract the archive and run `./scripts/install.ps1 -SkipBuild` in PowerShell or `SKIP_BUILD=1 bash scripts/install.sh` in Bash from the extracted plugin directory. The default location is `~/.gemini/config/plugins/dragon-rider/`. Upgrading from v0.4.0, v0.4.1, or v0.5.0 preserves settings and the static prompt prefix; from v0.5.0 onward, future releases can be checked and applied in-plugin or via `node dist/catdragon-cli.mjs update check|install`. Upgrades from older versions may remove the stock static rule while preserving customized rules.

Restart Antigravity and run `node dist/catdragon-cli.mjs mode --json` from the plugin directory to check activation. Use `/swarm` for native members. Dragon Rider requires an explicit model by default and lets you enable role-based autofill in the panel. See the [acceptance report](docs/native-swarm-acceptance.md) for the routing defaults and test coverage.

## First task

1. For external execution, install Git and the official Codex CLI. Sign in locally. Run Doctor in the Dragon Rider panel to check the environment and login status. Review what code and context the model will receive. From the plugin root, grant trust for the exact project with `node dist/catdragon-cli.mjs trust --workspace "<repo>" --json`. Append `--revoke` to withdraw trust.
2. Choose a mode. Project policy may tighten your choice. Review every verification command because it can run in your source checkout.

| Mode | Where edits happen | When to use it |
| --- | --- | --- |
| `in-place` (default) | Directly in the source checkout | You accept immediate edits |
| `worktree` | Detached Git checkout at HEAD, then explicit `apply --verify` | Inputs are committed and the write scope is clean |
| `patch-only` | Read-only execution produces a patch for an explicit application | You want to inspect a patch first |

A worktree shares Git metadata. Uncommitted files and local dependencies stay behind. In a practice repository with `src/demo.js`, try this request.

> /ride-dragon Use worktree mode. Add a one-line comment to the exported function in src/demo.js only. Verify with node --check src/demo.js. Show me the contract and context before dispatch, then the complete diff and verification result before applying changes. Wait for my approval at each step. Leave changes uncommitted.

3. Check `status` and `audit` for the current run, round and candidate digest. Follow the [review protocol](skills/ride-dragon/SKILL.md). For a worktree, pass the bound verdict to `apply --verify`, verify in the source checkout and only then `approve`. Optional blueprint integration requires an approved `catdragon` slice and a reservation from its root session. Independent acceptance follows handoff.
4. On a conflict, stop and preserve human edits. Check HEAD, index, writeback journal and backups. A failed verification stays `APPLIED`. Fix the environment and retry the same verdict to verify again. Use a whole-run `rollback` before reworking code. If the target changed again, request human reconciliation. Retry `audit --cleanup` only after checking outstanding edits.

## Diagnostics and switching back

The Dragon Rider panel shows recent runs. Export redacted diagnostics for status, mode, pending cleanup and error categories. Inspect the export before sharing it privately. Keep raw transcripts and patches local.

To return to an earlier build or upstream, stop dispatching, resolve pending runs, worktrees and blueprint reservations, preserve evidence and disable the module. Exit the host and restore the matching backup. Older versions may treat unknown modes as in-place. For upstream sync, merge a reviewed upstream tag on a separate branch, preserve fork identity and run the [integration checklist](docs/upstream-map.md).

## Source and credits

Copyright (C) 2026 jlxzl. Based on `jlxzl/TianGong` v1.0.1 (`05cba78`). Modified by the maintainers of `erii08110821/TianGong-cat-ride-dragon` on 2026-12-17 and 2026-12-18. The repository and combined plugin use [GPL-3.0-only](LICENSE). The standalone core retains its [MIT license](packages/cat-ride-dragon/LICENSE). Match the release tag to its source archive. See [Windows compatibility notes](docs/codex-cli-compat.md) for historical observations.
