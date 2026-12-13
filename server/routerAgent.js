import "dotenv/config";
import { createMikroTikService } from "./mikrotikService.js";
import { createOnsiteRouterAgent } from "./remoteRouter.js";

const agent = createOnsiteRouterAgent({
  backendUrl: process.env.ROUTER_CONNECTOR_BACKEND_URL,
  siteId: process.env.ROUTER_CONNECTOR_SITE_ID,
  sharedSecret: process.env.ROUTER_CONNECTOR_SHARED_SECRET,
  mikroTikService: createMikroTikService({
    host: process.env.MIKROTIK_HOST,
    port: process.env.MIKROTIK_PORT ?? "8443",
    username: process.env.MIKROTIK_USERNAME,
    password: process.env.MIKROTIK_PASSWORD,
    useTls: process.env.MIKROTIK_USE_TLS !== "false",
    caFile: process.env.MIKROTIK_CA_FILE,
    wanInterface: process.env.MIKROTIK_WAN_INTERFACE ?? "lte1",
    lanInterface: process.env.MIKROTIK_LAN_INTERFACE ?? "bridgeLocal",
    hotspotServer: process.env.MIKROTIK_HOTSPOT_SERVER ?? "hotspot1",
  }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => agent.stop());
}

agent.run().catch((error) => {
  console.error("Router connector stopped unexpectedly.", {
    error: error instanceof Error ? error.message : "unknown",
  });
  process.exitCode = 1;
});
