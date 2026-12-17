# claude-session-summary

A Claude Code mod: a pane beside the chat that summarises the session and fact-checks its status claims. What it does and why: `README.md`.

## Layout

- `hooks/register.tsx`: hooks, scheduling, model and `gh` calls, the pane.
- `hooks/lib.ts`: pure helpers (prompts, redaction, parsing); `hooks/summary.test.ts` tests both.
- `types/index.d.ts`: the stored state's shape. A breaking change bumps the atom's `shape` in `register.tsx`.
- `.claude-plugin/`: plugin and marketplace manifests. `.github/scripts/publish.mjs` (tested by `test/publish.test.mjs`) cuts releases from the Publish workflow.

## Verify

Run before every commit (`git config core.hooksPath .githooks` makes the pre-commit hook run them):

```sh
claude plugin test .
claude plugin validate .claude-plugin/plugin.json
claude plugin validate .claude-plugin/marketplace.json
npm test
```

## Rules

- The mod stays read-only: no file writes, no GitHub writes; outside calls are model calls and `gh pr view` only.
- Every text sent to or returned from a model goes through `redact`.
- Every guard or fix gets a test that fails without it; tests advance the mock clock, never sleep.
- PR titles follow Conventional Commits (checked by `pr-lint.yml`).
- Commits and PR titles use Conventional Commits, e.g. `feat: show claim count in Open`, `fix: drop stale check results`, `docs: explain cost`, `chore: bump action pins`.
- Work on a branch and open a PR to `main`; never push directly to `main` (a ruleset enforces it).
