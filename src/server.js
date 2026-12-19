import { createApp } from "./app.js";
import { readConfig } from "./config.js";
import { createWorldClient } from "./gateway.js";
import { createStore } from "./store.js";

const config = readConfig(process.env);
const store = createStore(config.stateDir);
const world = createWorldClient();
const server = createApp({ store, world, version: config.version });

function shutdown() {
  server.close(() => {
    store.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(config.port, "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : config.port;
  console.log(`Larkspur Pantry Box Desk v${config.version} listening on http://127.0.0.1:${port}`);
});
