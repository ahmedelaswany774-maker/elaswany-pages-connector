import { buildApp, serviceFromEnv } from "./app.js";
import { configFromEnv } from "./config.js";

const { config, host, port, fbApiVersion } = configFromEnv();
const { app } = buildApp(config, serviceFromEnv(process.env, fbApiVersion));
await app.listen({ host, port });
console.log(`elaswany-pages connector: ${config.baseUrl}/mcp (client_id=${config.clients[0]?.clientId})`);
