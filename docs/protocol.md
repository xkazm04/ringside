# Ringside protocol v1

The contract between a game and the Ringside bridge. Types live in `src/protocol/types.ts`; JSON Schemas in `src/protocol/schemas/`. A game that can send and receive these messages over a local WebSocket can use Ringside.

## Transport

- WebSocket on `ws://127.0.0.1:<RINGSIDE_PORT>` (default **7461**). Ringside binds loopback only.
- The first frame from the game must be `hello`. If `RINGSIDE_TOKEN` is set, `hello.token` must equal it (`error{code:"bad_token"}` then close).
- An upgrade request carrying an `Origin` header is refused (HTTP 403): browsers always send one, game clients do not, so a web page cannot drive the bridge.
- Text frames, one JSON envelope each. stdout belongs to the CLI; Ringside logs go to stderr.

## Envelope

```json
{"v":1,"type":"<message type>","id":"<uuid>","sent_at":"<ISO-8601 UTC>","body":{}}
```

Absent values: optional keys are **omitted**, never `null`. Arrays may be empty.

## Game → bridge

| type | body |
|---|---|
| `hello` | `game_id`, `token?`, `protocol: 1`, `verbs: [{verb, args: {<name>: "int"\|"string"}}]`, `limits: {<key>: int}`, `now_game?` |
| `character_sheet` | `id`, `name`, `voice`, `language` ("en"), `persona`, `wants`, `lies_about?`, `facts: [{text, source}]`, `memory: [{at, note}]`, `promises: [{at, by: "player"\|"character", text}]` |
| `world_event` | `id`, `kind`, `involved: [character_id]`, `summary` (phone-safe), `oblique?`, `rating: 0..3`, `urgency: 1..5`, `expires_at?` |
| `intent_result` | `intent_id`, `accepted`, `reason`, `new_facts: [{text, source}]` |
| `query_result` | `query_id`, `answer` |
| `ack` | `ids: [envelope id]` |

## Bridge → game

| type | body |
|---|---|
| `welcome` | `protocol: 1`, `pending` (outbox envelopes about to be resent) |
| `intent` | `intent_id`, `call_id`, `character_id`, `verb`, `args`, `excerpt`, `precheck: "pass"\|"fail"` |
| `call_summary` | `call_id`, `character_id`, `direction: "inbound"\|"outbound"`, `outcome: "completed"\|"missed"\|"hung_up"`, `summary`, `memory_notes: [string]`, `promises: [{by, text}]`, `intent_ids: [string]` |
| `query` | `query_id`, `call_id`, `character_id`, `question` |
| `error` | `code: "bad_token"\|"bad_protocol"\|"bad_message"\|"not_hello"`, `message` |

## Rules

- **Closed verbs.** The game declares its verbs in `hello`. Ringside never emits an `intent` whose verb or argument names/types are not declared. Speech that fits no verb changes nothing.
- **The game decides.** An `intent` is a request. While the game is closed the bridge pre-checks it against `hello.limits`: for every int argument `<arg>` of verb `<verb>`, the limit key `max_<verb>_<arg>` (if present) must be ≥ the value, else `precheck: "fail"`. A missing limit is a pass. The character commits only conditionally on a pass and declines on a fail; the binding answer is the game's `intent_result`, and its `new_facts` reach the character on the next call.
- **Delivery.** `intent` and `call_summary` stay in the bridge outbox until the game sends `ack` with their envelope ids. On every `hello` the bridge sends `welcome` and then resends the whole outbox in order. The game dedupes by envelope id.
- **Snapshot.** The bridge keeps the latest `hello`, every `character_sheet` (replaced by id) and the gated `world_event`s per `game_id`, and keeps using them while the game is closed. A `character_sheet` replaces the previous one whole. The bridge also keeps its own record of each character's call notes, promises and intent results and shows them on the next call, so a game MAY echo memory back in `character_sheet` but does not have to; a note, fact or promise present in both is shown once. This is not a wire change.
- **Lookups.** Mid-call the bridge may send `query`; if the game is offline or silent for 1.5 s the bridge answers from the snapshot instead.

## Content gate

Before any event is stored, planned or shown to a model: `rating ≤ max_rating` (default 1) passes; `rating ≤ oblique_rating` (default 2) is reduced (`summary` replaced by `oblique`, or "that business we talked about"); anything higher is dropped.
