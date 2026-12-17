# claude-session-summary

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-support-yellow)](https://buymeacoffee.com/jussi)

A Claude Code mod: a **Session summary** pane beside the chat (black background) that summarises the whole session: Recently (by topic), Open, Retro, Glossary.

## When it runs

- Activity on the main thread starts a 10 s timer and each new activity restarts it: a turn ending, one of the model's tool calls finishing, or a prompt typed while a turn runs. The summary runs after 10 s of quiet, or 60 s after the first unsummarised activity if it keeps coming, so a long turn updates the pane about once a minute from the transcript as it stands. No activity, no run. Subagents' tool calls and other plugins' calls do not count. One run at a time; activity during a run gets one more run after it.
- First run (fresh install, new session, reload after a shape change): the whole session (`$.session.messages()`, its newest 4096 entries, any compaction summary included) in chunks of about 12k tokens, oldest first, each folded into the summary so far. At most 8 chunks: over that it covers the first and the newest 7 and says how many it skipped.
- Later runs fold the last 6 user prompts into the running summary. Older work gets shorter but is not dropped.
- The summary is kept in the session's plugin state, so `/reload-plugins` and turns keep it.

## Fact check

The summary picks out its status claims. Once the session has been idle 30 s (new activity cancels the wait; the next summary starts it again), each claim is checked in the background, the first one alone (it writes the transcript to the prompt cache), the rest in parallel. Each check re-queries live sources: `gh pr view` for PR numbers (when `gh` is installed and signed in), and the transcript's tool results otherwise. The checks are not shown in the pane: a correction replaces the claim's words in Recently and Open, marked "(corrected)". A newer summary or `/summary-check` makes a running check stale: its results are dropped.

## Retro

Up to 3 proposals for capturing friction from the session (a correction, a failed command and its workaround, a repeated step), written by the same summary call: what, the evidence, where it belongs (an exact file, memory or settings) and a one-line draft. Each is a row to click, or to press Enter on: **[apply]** hands the proposal to the session as a prompt, which the session applies under its own permissions: user-level files and memory in place, repo files as a PR. The mod itself writes no file. The prompt is sent as this plugin's message, not as your own words, and says the draft is model-written, so the session reads the target before changing it. If the session refuses the prompt, the text goes into the prompt box instead for you to send. An applied row shows **[sent]**, stays sent across updates and reloads, and is not proposed again.

## Pane

The section headings are buttons: a click, or Enter on the focused one (ctrl+x tab or a click focuses the pane), opens or closes the section. Recently starts open; Open, Retro and Glossary start closed and show a count, such as "Open (3)". What you open or close stays that way across updates and reloads.

## Commands and config

- `/session-summary`: open the pane and summarise now, skipping the timer. Under `claude -p` it waits and prints the summary with its checks.
- `/summary-check`: check the current summary's claims again.
- `session-summary.model` (default `haiku`): the model for the summary and check calls.
- `session-summary.enabled` (default on): off makes no model or `gh` calls at all; the pane keeps the last summary.

Set it in `/config`, or in `~/.claude/settings.json`: `"pluginConfigs": { "session-summary": { "options": { "enabled": false } } }`.

## Cost

Each run makes one summary call (about 1-13k tokens in, 1k out) and one small check call per claim (up to 10), all at low effort, with the transcript read from the prompt cache after the first check. At most one run per 10 s of quiet, or one per minute while busy. The first run on a long session makes up to 8 summary calls. `/usage` shows what mods' model calls cost.

## Safety

The model calls have no tools. The mod reads GitHub only through `gh pr view`; it never writes. Everything sent to or returned from a model is redacted: the values of the files in `~/.session-summary-secrets/` (one secret per file or per line), common token formats (GitHub, Slack, Anthropic, AWS, JWT, PEM keys, Bearer, URL credentials), `secret/token/password=value` pairs and long random-looking strings. SHA-256 hashes, commit SHAs and UUIDs stay.

## Install and check

```sh
git clone https://github.com/jussirantala/claude-session-summary
claude plugin marketplace add ./claude-session-summary
claude plugin install session-summary@claude-session-summary
claude plugin validate ./claude-session-summary
claude plugin test ./claude-session-summary
```

Requires Node.js 20.19 or newer (for the tests) and a Claude Code version with plugin support (`claude plugin`).

## Uninstall

```sh
claude plugin uninstall session-summary@claude-session-summary
claude plugin marketplace remove claude-session-summary
```

## Contributing

Issues and PRs are welcome. Open PRs against `main` with a [Conventional Commits](https://www.conventionalcommits.org/) title (`feat:`, `fix:`, `docs:`, `chore:`); `main` only takes changes through PRs. Run the checks in [AGENTS.md](AGENTS.md) first, or enable the pre-commit hook with `git config core.hooksPath .githooks`.

## Support

If this is useful to you, you can support it through the Sponsor button on GitHub or [Buy Me a Coffee](https://buymeacoffee.com/jussi).
