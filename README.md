# Ringside

Ringside gives game characters a phone line. A game tells the Ringside bridge who its characters are and what is happening (protocol v1, [`docs/protocol.md`](docs/protocol.md)); the player then calls a character, or a character calls the player, and anything agreed on the call goes back to the game as a request the game decides on.

v1 is a text call in the terminal. The phone and SMS are fakes that print to stderr; the character is played by Claude.

## Quickstart

Node 24 or newer (it runs the `.ts` sources directly; there is no build step).

```sh
npm ci

# terminal 1: the bridge on 127.0.0.1:7461, plus the director that plans outbound calls
npm run serve

# terminal 2: a stand-in game (see "Running the mock city" below)
node examples/mock-city/city.ts --every 20

# terminal 3: call a character once the city has connected
# (the model key: ANTHROPIC_API_KEY in the environment or in a git-ignored .env in this directory)
node src/cli/main.ts call harbour_master
```

On the call, type a line and press Enter; the character answers as it streams. `/hangup` ends the call (outcome `completed`); Ctrl-D or Ctrl-C ends it as `hung_up`. Either way the call's summary goes to the game.

What happens on a call:

- The character only changes the game through the `request_intent` tool, which offers exactly the verbs the game declared in `hello`. An invalid verb or argument is refused and nothing is sent. A valid one is pre-checked against `hello.limits` (`precheck: pass|fail`) and queued in the outbox; the character commits only conditionally on a pass ("If the money's there, Friday.") and declines on a fail. The game's `intent_result` is the binding answer, and its facts reach the character on the next call.
- A `lookup` tool asks the live game (1.5 s), else answers from the stored snapshot. The character fills the pause with a short line of its own.
- On hang-up Ringside writes the call's summary, memory notes and promises, and queues `call_summary` with the ids of every intent made on the call.
- An outbound ring left unanswered for `RINGSIDE_RING_SECONDS` (default 60) while `serve` runs counts as missed, exactly as if you had run `ringside miss`: the plan is missed, the player gets at most one SMS, outbound goes quiet until you call in, and the game hears `call_summary{outcome:"missed"}`. `ringside answer` on such a plan fails ("missed, not ringing").
- While `serve` runs, `call`, `answer` and `miss` talk to it over a local control socket: a `lookup` really asks the live game, and the call's requests and summary reach a connected game at once (the bridge is then the only writer of the snapshot and outbox). With no `serve` running they write straight into the store's outbox, and the bridge resends the outbox when the game next says `hello`, so a call made while the game is closed reaches it at its next launch. Anything the bridge did not confirm is written to the outbox when the call ends; nothing a call produced is lost.

### Commands

| Command | What it does |
|---|---|
| `ringside serve [--port N]` | Bridge + director tick every `RINGSIDE_DIRECTOR_MINUTES`; a call it places prints `RING <plan_id> <character> - answer with: ringside answer <plan_id>` on stdout. |
| `ringside call <character_id> [--game ID]` | Inbound text call. `--game` is needed only when two stored games have that character. Calling in also lifts the silence after a missed call. |
| `ringside answer <plan_id>` | Pick up a ringing outbound call; the character speaks first, with the director's goal. |
| `ringside miss <plan_id>` | Let it ring out: one SMS after a miss (then none until you call in), and the game hears `call_summary{outcome:"missed"}`. |
| `ringside director --once [--game ID] [--place]` | Print the plans the director would make now, one JSON line each, without storing them. `--place` stores and places them under the outbound rules (handy instead of waiting for the tick). |
| `ringside status` | Read-only report: is serve running (and each game connected), each stored game's characters (the ids `call` needs), outbox size, ringing plans with their `answer`/`miss` commands, blocked plans still retried, and the phone settings. |
| `ringside phone verify <number>` / `phone confirm <code>` | Verify an E.164 number; the code is "texted" by the fake SMS and printed. Outbound calls go only to a verified number. |
| `ringside phone hours <HH:MM> <HH:MM> [tz]` | Hours a character may call (IANA tz; default window 10:00-21:00 Europe/Prague). |
| `ringside phone stop` / `phone start` | Stop all outbound calls, or allow them again. |

`ringside` is `node src/cli/main.ts` (also the package's `bin`). There is one player, `default`. Outbound calls also respect a limit of 2 a day.

### Environment

| Variable | Default | Used by |
|---|---|---|
| `RINGSIDE_HOME` | `./.ringside-data` | every command: snapshots, outbox, ledger, plans, transcripts (JSON files) |
| `RINGSIDE_PORT` | `7461` | `serve` (`--port` wins) |
| `RINGSIDE_TOKEN` | unset | `serve`: when set, a game's `hello.token` must match |
| `RINGSIDE_DIRECTOR_MINUTES` | `30` | `serve`: minutes between director ticks |
| `RINGSIDE_RING_SECONDS` | `60` | `serve`: a ring left unanswered this long counts as missed |
| `RINGSIDE_MODEL` | `claude-haiku-5-5` | `call`, `answer` |
| `ANTHROPIC_API_KEY` | none | `call`, `answer`; without it they print one line and exit 2 |

`serve` also writes `$RINGSIDE_HOME/bridge.json` (`pid`, `port`, and a random control token) and removes it on exit. The token is a local secret: it lets a process on this machine that can read `RINGSIDE_HOME` use the bridge's `/control` socket. A browser cannot reach `/control`: the bridge refuses any upgrade that carries an `Origin`, and a browser cannot set an `Authorization` header on a WebSocket. A stale `bridge.json` (process gone, connection refused) is treated as "serve is not running".

The CLI also reads a `.env` in its working directory (git-ignored); a variable already set in the environment wins. Each model turn streams at effort `low` with a 1024-token cap (thinking counts toward it): a phone turn should start speaking within about a second. Measured on `claude-haiku-5-5`: about 0.6 s to the first word on a plain turn, and the after-call summary in about 3 s.

### What is fake in v1

- **Phone.** Nothing dials. A placed call is a `RING` line; you pick up with `ringside answer` in the terminal. Real calls (and voice) come with a phone adapter later.
- **SMS.** Nothing is sent. Verification codes and the after-miss text are printed to stderr.
- **Voice and AI disclosure.** Calls are text. Before real voice calls ship, every call must open with an AI disclosure; in v1 the character only answers honestly when sincerely asked.

### Safety notes

- The bridge binds `127.0.0.1` only; nothing off the machine can reach it.
- A WebSocket upgrade that carries an `Origin` header is refused (HTTP 403): browsers always send one and game clients do not, so a web page cannot drive the bridge.
- Set `RINGSIDE_TOKEN` to make the bridge refuse a `hello` without the matching token. The token is never written to disk.
- Events pass a content gate before they are stored or shown to the model: rating 0-1 passes, 2 is reduced to its oblique wording, 3 is dropped. Characters allude, never describe.
- Call transcripts are kept under `RINGSIDE_HOME/transcripts/`.

## Running the mock city

`examples/mock-city/` is a stand-in game (a harbour master and a florist in a small port town) that speaks protocol v1, so the bridge can be tried without a real game.

```sh
# terminal 1: a bridge on 127.0.0.1:7461 storing its snapshot under $RINGSIDE_HOME (default ./.ringside-data)
npm run serve

# terminal 2: the city connects, sends hello and both character sheets, then one scripted world_event every 20 s
node examples/mock-city/city.ts --every 20
```

Options: `--port` (or `RINGSIDE_PORT`, default 7461) and `--token` (or `RINGSIDE_TOKEN`; the bridge then refuses a hello without it). The city reconnects every 2 s when the bridge goes away, as the same city: its cash, shipment day and character memory carry over, and it applies a resent envelope only once. Its scripted events cycle through ratings 0 to 3, so the content gate passes, reduces and drops them in turn. The city declares the verbs `delay_delivery{days:int}`, `pay{amount:int}`, `warn{who:string}` and `refuse{}`, decides each intent against its own state (a `pay` above its cash is rejected), answers with `intent_result`, acks, and answers `query` from its state.

To get a call from the city: `ringside phone verify +420600000001`, `ringside phone confirm <code>`, then `ringside director --once --place` (or wait for the tick) and `ringside answer <plan_id>`.

`node --test examples/mock-city/city.test.ts` runs the same loop end to end on a free port.

## Development

`npm run check` (typecheck + tests) must be green before every commit. Tests use fakes only: no network, model, phone or `ANTHROPIC_API_KEY`. See [`AGENTS.md`](AGENTS.md).
