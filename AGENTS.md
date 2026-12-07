# AGENTS.md - Ringside

Ringside gives game characters a phone line. It knows nothing about any one game: everything game-specific arrives over `docs/protocol.md`.

## Commands
- `npm run typecheck` — `tsc --noEmit`
- `npm test` — `node --test` over `test/**/*.test.ts` and `examples/**/*.test.ts`
- `npm run check` — both; must be green before every commit.

## Law
- Node 24 runs the `.ts` files directly (type stripping). Therefore: relative imports end in `.ts`; `import type` for types; NO enums, namespaces, or constructor parameter properties (`erasableSyntaxOnly`).
- `src/protocol/types.ts` is the wire contract. Changing a wire identifier means changing `docs/protocol.md` and the schemas in the same commit.
- Optional wire keys are omitted, never `null`.
- Time comes from a `Clock` (`src/clock.ts`), never `new Date()` inside logic, so tests run on `FakeClock`.
- stdout is the CLI's; logs go to stderr.
- No real phone, SMS or model call in tests: use the fake adapters, `MemoryStore`, and a scripted performer. Tests never need `ANTHROPIC_API_KEY`. A test that spawns the CLI sets `cwd` to a temp dir: the CLI loads `.env` from its working directory, and the repo's real key must never reach a test.
- Stage per path; never `git add -A`.
