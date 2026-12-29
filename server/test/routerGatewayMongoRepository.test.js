import assert from "node:assert/strict";
import { test } from "node:test";
import { createMongoRouterGatewayRuntimeRepository } from "../routerGatewayRuntime.js";

test("gateway job claims request the updated document and preserve claim ordering", async () => {
  let capturedOptions;
  const repository = createMongoRouterGatewayRuntimeRepository({
    jobModel: {
      findOneAndUpdate(_filter, _update, options) {
        capturedOptions = options;
        return { lean: async () => null };
      },
    },
  });

  const jobs = await repository.claimJobs("edge-gateway-1", new Date());

  assert.deepEqual(jobs, []);
  assert.deepEqual(capturedOptions, {
    sort: { createdAt: 1 },
    returnDocument: "after",
  });
});

test("gateway status upsert requests the updated document and preserves validation defaults", async () => {
  let capturedOptions;
  const savedStatus = { gatewayId: "edge-gateway-1", status: "online" };
  const repository = createMongoRouterGatewayRuntimeRepository({
    agentStatusModel: {
      findOne() {
        return { lean: async () => null };
      },
      findOneAndUpdate(_filter, _update, options) {
        capturedOptions = options;
        return {
          select() {
            return { lean: async () => savedStatus };
          },
        };
      },
    },
  });

  const status = await repository.recordAgentStatus({
    gatewayId: "edge-gateway-1",
    interfaceName: "wg0",
    gatewayPublicKey: Buffer.alloc(32, 9).toString("base64"),
    lastSeenAt: new Date("2026-12-16T11:00:00.000Z"),
    peerCount: 0,
  });

  assert.equal(status, savedStatus);
  assert.deepEqual(capturedOptions, {
    upsert: true,
    returnDocument: "after",
    runValidators: true,
    setDefaultsOnInsert: true,
  });
});
