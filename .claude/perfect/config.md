---
product: "Ringside"
stack: "Node 24 TypeScript (type-stripped .ts run directly, no build), ws WebSocket bridge, Anthropic SDK performer, JSON-file store"
vault: ["C:/Users/kazda/Documents/Obsidian/ringside"]   # per-project vault, like the user's other repos
vault_subdir: Perfect
base_branch: main
wave_size: 3
lot_caps: {}
pool_target: 6
round_shape: round             # small single-owner repo: propose, gate, build in the same session
cooldown_rounds: 2
commit_format: "<Area>: <what changed, in plain words>"   # matches the repo's history ("CLI: ...", "Prompt: ...")
context_map: ""                # none: provisional map from src/ directories (see Context sources)
active_runs_ledger: ""
locale_count: 1
---

## Gates
- always: `npm run check` (typecheck + every test, ~3 s)
- builder: `npm run check` green; plus the targeted `node --test <file>` runs for the files touched
- visual: none (CLI + socket product; no render surface)

## Class B
- `README.md` (command/env tables, "What happens on a call"): anchored inserts only
- `docs/protocol.md`: anchored inserts only; a WIRE change is Director-approved (see Repo law)

## Class C
- the git index, `.claude/perfect/config.md`
- `src/protocol/types.ts` + `src/protocol/schemas/*` (the wire contract): a builder changing a wire identifier must return DECISION NEEDED

## Repo law
Authority: `AGENTS.md`. Digest for every brief:
- Node 24 runs `.ts` directly: relative imports end in `.ts`; `import type` for types; NO enums, namespaces, constructor parameter properties.
- `src/protocol/types.ts` is the wire contract; a wire identifier change updates `docs/protocol.md` and the schemas in the same commit.
- Optional wire keys are omitted, never `null`.
- Time comes from a `Clock` (`src/clock.ts`), never `new Date()` inside logic; tests use `FakeClock`.
- stdout belongs to the CLI; logs go to stderr.
- Tests: no real phone, SMS or model call; use fakes, `MemoryStore`, scripted performer; never need `ANTHROPIC_API_KEY`. A test spawning the CLI sets `cwd` to a temp dir (the CLI loads `.env` from cwd).
- Stage per path; never `git add -A`.
- Tool results and anything the model sees are worded inside the fiction: never name the game, tools, verbs or prechecks to the player.
- Out of scope: real phone/SMS/voice adapters, `.env*`.

## Context sources
No context map; the provisional map is one context per `src/` area (+ the mock city example). No Personas ledger (`.personas/` absent): coverage outbox skipped.

## User taste
Default: outcome-value over cosmetic churn; engine depth over chrome.

## Skill improvement log
- 2026-12-08 (init + wave 1): at ~3k LOC the Director reading the source beat briefing scouts; every premise held at review. A hot-file sub-edit handed to the Director at quiescence (lot B -> server.ts #onIntentResult) worked, but the builder's "tests to update" list named 1 file where 4 files / 5 tests broke: ask builders to grep for readers of any field they move, not guess.
- A builder put a raw NUL byte in a source string (dedupe separator); git then treated prompt.ts as binary and skipped eol=lf normalisation (CRLF committed). Builder gates never catch this: candidate check = fail when `git diff --numstat` reports `-` for a .ts/.md file.
- Shell file writes (node fs / sed on Windows Git Bash) silently no-op'd or stripped CR on some files mid-wave; the Edit tool was the reliable path. Unexplained; watch for it.
- Live smoke (serve + mock city + one real Haiku call, temp RINGSIDE_HOME, port 7499) cost cents and verified the wave's headline in one run; keep it as the integration "visual" gate for any wave touching the call/bridge path.
- 2026-12-08 (s2): session 1's NUL "fix" committed a literal `0000` (sed ate `\u`) and its commit message claimed an escape; only a Phase-0 re-read caught it. A Director fix made by shell rewrite needs a grep of the exact new text before commit.
- When writing a write set, grep that every symbol a direction must call is exported; an unexported helper outside the set (isRetryable) cost one DECISION NEEDED round-trip.
- Builder death by account/API error left complete, gate-green work uncommitted; salvage-review-commit took ~3 min vs a full re-dispatch. Live smoke with RINGSIDE_RING_SECONDS=5 + an invalid key covers ring/expiry/fatal paths with zero model spend.
