## Running the mock city

`examples/mock-city/` is a stand-in game (a harbour master and a florist in a small port town) that speaks protocol v1, so the bridge can be tried without a real game.

```sh
# terminal 1: a bridge on 127.0.0.1:7461 storing its snapshot under $RINGSIDE_HOME (default ./.ringside-data)
node examples/mock-city/bridge.ts

# terminal 2: the city connects, sends hello and both character sheets, then one scripted world_event every 20 s
node examples/mock-city/city.ts --every 20
```

Options: `--port` (or `RINGSIDE_PORT`, default 7461) and `--token` (or `RINGSIDE_TOKEN`; the bridge then refuses a hello without it). The city reconnects every 2 s when the bridge goes away. Its scripted events cycle through ratings 0 to 3, so the content gate passes, reduces and drops them in turn. The city declares the verbs `delay_delivery{days:int}`, `pay{amount:int}`, `warn{who:string}` and `refuse{}`, decides each intent against its own state (a `pay` above its cash is rejected), answers with `intent_result`, acks, and answers `query` from its state.

`node --test examples/mock-city/city.test.ts` runs the same loop end to end on a free port.
