// Runs a bare BridgeServer over a FileStore for the mock city (until the ringside CLI lands) and logs what
// arrives to stderr. Env: RINGSIDE_PORT (7461), RINGSIDE_TOKEN, RINGSIDE_HOME (<cwd>/.ringside-data).
import { BridgeServer, DEFAULT_PORT } from "../../src/bridge/server.ts";
import { FileStore } from "../../src/store/file_store.ts";

const store = new FileStore();
const token = process.env.RINGSIDE_TOKEN;
const bridge = new BridgeServer({
  store,
  port: Number(process.env.RINGSIDE_PORT ?? DEFAULT_PORT),
  ...(token !== undefined && token !== "" ? { token } : {}),
});
bridge.onEvent((e, gameId) => process.stderr.write(`[bridge] ${gameId} event ${e.id} (rating ${e.rating}): ${e.summary}\n`));
const { port } = await bridge.start();
process.stderr.write(`[bridge] listening on ws://127.0.0.1:${port}, data in ${store.root}\n`);
process.on("SIGINT", () => void bridge.stop().then(() => process.exit(0)));
