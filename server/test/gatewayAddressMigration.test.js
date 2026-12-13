import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connectMigrationDatabase,
  executeMigration,
  migrateGatewayAddressReservations,
  parseMigrationOptions,
} from "../migrateGatewayAddressReservations.js";
import { resolveMigrationTestTarget } from "../test-support/gatewayMigrationTestTarget.js";

const addressIndexName = "tunnelAddress_1";

function registration({
  id,
  tunnelAddress,
  active,
  status,
  provisioningStatus,
  tunnelAddressReserved,
}) {
  const record = {
    _id: id,
    routerId: `router-${id}`,
    routerIdentity: `identity-${id}`,
    tunnelAddress,
    active,
    status,
    ...(tunnelAddressReserved === undefined ? {} : { tunnelAddressReserved }),
  };
  if (provisioningStatus !== undefined) record.provisioningStatus = provisioningStatus;
  return record;
}

function createCollection({
  records = [],
  indexes = [],
  failCreateIndex = false,
  failDropIndex = false,
  missingCollection = false,
} = {}) {
  const state = {
    records: structuredClone(records),
    indexes: structuredClone(indexes),
    mutations: [],
    failCreateIndex,
    failDropIndex,
  };
  const collection = {
    find(filter, options) {
      assert.deepEqual(filter, {});
      assert.deepEqual(options.projection, {
        tunnelAddress: 1,
        tunnelAddressReserved: 1,
        active: 1,
        provisioningStatus: 1,
        status: 1,
      });
      const rows = state.records.map((record) => structuredClone(record));
      return {
        async *[Symbol.asyncIterator]() {
          for (const row of rows) yield row;
        },
      };
    },
    async indexes() {
      if (missingCollection) {
        throw Object.assign(new Error("Collection does not exist."), {
          code: 26,
          codeName: "NamespaceNotFound",
        });
      }
      return structuredClone(state.indexes);
    },
    async updateMany(filter, pipeline) {
      assert.deepEqual(filter, {});
      assert.equal(pipeline[0].$set.tunnelAddressReserved.$cond.length, 3);
      assert.deepEqual(
        pipeline[0].$set.tunnelAddressReserved.$cond[0].$and[1].$eq,
        ["$provisioningStatus", "revoked"],
      );
      assert.deepEqual(
        pipeline[0].$set.tunnelAddressReserved.$cond[0].$and[2].$eq,
        ["$status", "revoked"],
      );
      state.mutations.push("updateMany");
      let modifiedCount = 0;
      for (const record of state.records) {
        const reserved = !(
          record.active === false &&
          record.provisioningStatus === "revoked" &&
          record.status === "revoked"
        );
        if (record.tunnelAddressReserved !== reserved) modifiedCount += 1;
        record.tunnelAddressReserved = reserved;
      }
      return { modifiedCount };
    },
    async dropIndex(name) {
      state.mutations.push(`dropIndex:${name}`);
      if (state.failDropIndex) {
        state.failDropIndex = false;
        throw new Error("Injected dropIndex interruption.");
      }
      const indexPosition = state.indexes.findIndex((index) => index.name === name);
      if (indexPosition === -1) throw new Error("Index not found.");
      state.indexes.splice(indexPosition, 1);
    },
    async createIndex(keys, options) {
      state.mutations.push(`createIndex:${options.name}`);
      if (state.failCreateIndex) {
        state.failCreateIndex = false;
        throw new Error("Injected createIndex interruption.");
      }
      const duplicateAddresses = new Set();
      for (const record of state.records) {
        if (record.tunnelAddressReserved !== true) continue;
        if (duplicateAddresses.has(record.tunnelAddress)) {
          throw new Error("Duplicate reserved address.");
        }
        duplicateAddresses.add(record.tunnelAddress);
      }
      state.indexes.push({ name: options.name, key: keys, ...options });
    },
  };
  return { collection, state };
}

function legacyAddressIndex() {
  return { name: addressIndexName, key: { tunnelAddress: 1 }, unique: true };
}

function desiredAddressIndex() {
  return {
    name: addressIndexName,
    key: { tunnelAddress: 1 },
    unique: true,
    partialFilterExpression: { tunnelAddressReserved: true },
  };
}

const statusRecords = [
  registration({
    id: "active",
    tunnelAddress: "10.88.0.2",
    active: true,
    status: "connected",
    provisioningStatus: "provisioned",
  }),
  registration({
    id: "pending",
    tunnelAddress: "10.88.0.3",
    active: true,
    status: "pending",
    provisioningStatus: "queued",
  }),
  registration({
    id: "revoked",
    tunnelAddress: "10.88.0.4",
    active: false,
    status: "revoked",
    provisioningStatus: "revoked",
  }),
  registration({
    id: "failed-revocation",
    tunnelAddress: "10.88.0.5",
    active: false,
    status: "offline",
    provisioningStatus: "revocation_failed",
  }),
  registration({
    id: "conflicting-failed-revocation",
    tunnelAddress: "10.88.0.6",
    active: false,
    status: "revoked",
    provisioningStatus: "revocation_failed",
  }),
  registration({
    id: "legacy-revoked",
    tunnelAddress: "10.88.0.7",
    active: false,
    status: "revoked",
  }),
  registration({
    id: "confirmed-revocation-missing-generic-status",
    tunnelAddress: "10.88.0.8",
    active: false,
    provisioningStatus: "revoked",
  }),
];

test("Atlas migration test target requires explicit host and database flags", () => {
  const uri = "mongodb+srv://fake-user:fake-password@cluster0.example.mongodb.net/xlink_migration_test_ci";
  assert.throws(
    () => resolveMigrationTestTarget({
      MONGODB_MIGRATION_TEST_URI: uri,
      XLINK_MIGRATION_TEST_ATLAS_HOST: "cluster0.example.mongodb.net",
      XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_ci",
    }, "xlink_migration_test_local"),
    /Local migration tests accept only a single-host mongodb:\/\/ loopback host/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      XLINK_MIGRATION_TEST_ATLAS: "true",
      MONGODB_MIGRATION_TEST_URI: uri,
      XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_ci",
    }, "xlink_migration_test_local"),
    /requires XLINK_MIGRATION_TEST_ATLAS_HOST/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      XLINK_MIGRATION_TEST_ATLAS: "true",
      MONGODB_MIGRATION_TEST_URI: uri,
      XLINK_MIGRATION_TEST_ATLAS_HOST: "cluster0.example.mongodb.net",
    }, "xlink_migration_test_local"),
    /requires XLINK_MIGRATION_TEST_ATLAS_DATABASE/,
  );
});

test("Atlas migration test target rejects hostname mismatch", () => {
  assert.throws(
    () => resolveMigrationTestTarget({
      XLINK_MIGRATION_TEST_ATLAS: "true",
      XLINK_MIGRATION_TEST_ATLAS_HOST: "cluster1.example.mongodb.net",
      XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_ci",
      MONGODB_MIGRATION_TEST_URI:
        "mongodb+srv://fake-user:fake-password@cluster0.example.mongodb.net/xlink_migration_test_ci",
    }, "xlink_migration_test_local"),
    /hostname does not match/,
  );
});

test("Atlas migration test target rejects production-like database names and prefixes", () => {
  const env = {
    XLINK_MIGRATION_TEST_ATLAS: "true",
    XLINK_MIGRATION_TEST_ATLAS_HOST: "cluster0.example.mongodb.net",
  };
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_production",
      MONGODB_MIGRATION_TEST_URI:
        "mongodb+srv://fake-user:fake-password@cluster0.example.mongodb.net/xlink_migration_test_production",
    }, "xlink_migration_test_local"),
    /Production-like database names/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_prod1",
      MONGODB_MIGRATION_TEST_URI:
        "mongodb+srv://fake-user:fake-password@cluster0.example.mongodb.net/xlink_migration_test_prod1",
    }, "xlink_migration_test_local"),
    /Production-like database names/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_production",
      MONGODB_MIGRATION_TEST_URI:
        "mongodb+srv://fake-user:fake-password@cluster0.example.mongodb.net/xlink_production",
    }, "xlink_migration_test_local"),
    /Production-like database names|must start with/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_test_ci",
      MONGODB_MIGRATION_TEST_URI:
        "mongodb+srv://fake-user:fake-password@cluster0.example.mongodb.net/xlink_test_ci",
    }, "xlink_migration_test_local"),
    /must start with xlink_migration_test_/,
  );
});

test("Atlas migration test target matches explicit target without exposing credentials", () => {
  const env = {
    XLINK_MIGRATION_TEST_ATLAS: "true",
    XLINK_MIGRATION_TEST_ATLAS_HOST: "cluster0.example.mongodb.net",
    XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_ci",
    MONGODB_MIGRATION_TEST_URI:
      "mongodb+srv://fake-user:fake-password@cluster0.example.mongodb.net/xlink_migration_test_ci?retryWrites=true",
  };
  const target = resolveMigrationTestTarget(env, "xlink_migration_test_local");
  assert.equal(target.atlasMode, true);
  assert.equal(target.hostname, "cluster0.example.mongodb.net");
  assert.equal(target.databaseName, "xlink_migration_test_ci");
  assert.equal(target.uri.includes("fake-password"), true);
  assert.equal(JSON.stringify({
    hostname: target.hostname,
    databaseName: target.databaseName,
    mode: "atlas",
  }).includes("fake-password"), false);
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_other",
    }, "xlink_migration_test_local"),
    /database does not match/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      MONGODB_MIGRATION_TEST_URI:
        "mongodb+srv://fake-user:fake-password@cluster0.example.mongodb.net/xlink_migration_test_ci?tls=false",
    }, "xlink_migration_test_local"),
    /TLS cannot be disabled/,
  );
});

test("standard Atlas seed-list URI accepts only the exact approved shard host set", () => {
  const shardHosts = [
    "shard-a.example.mongodb.net",
    "shard-b.example.mongodb.net",
    "shard-c.example.mongodb.net",
  ];
  const env = {
    XLINK_MIGRATION_TEST_ATLAS: "true",
    XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_atlas",
    XLINK_MIGRATION_TEST_ATLAS_HOSTS: shardHosts.join(","),
    MONGODB_MIGRATION_TEST_URI:
      `mongodb://fake-user:fake-password@${shardHosts.map((host) => `${host}:27017`).join(",")}/xlink_migration_test_atlas?tls=true&replicaSet=atlas-test&authSource=admin`,
  };
  const target = resolveMigrationTestTarget(env, "xlink_migration_test_local");
  assert.equal(target.atlasMode, true);
  assert.equal(target.databaseName, "xlink_migration_test_atlas");
  assert.deepEqual(target.hostnames, shardHosts);
  assert.equal(target.hostname, undefined);
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      XLINK_MIGRATION_TEST_ATLAS_HOSTS: "",
    }, "xlink_migration_test_local"),
    /requires XLINK_MIGRATION_TEST_ATLAS_HOSTS/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      XLINK_MIGRATION_TEST_ATLAS_HOSTS: [
        "shard-a.example.mongodb.net",
        "shard-b.example.mongodb.net",
        "other.example.mongodb.net",
      ].join(","),
    }, "xlink_migration_test_local"),
    /hosts do not exactly match/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      MONGODB_MIGRATION_TEST_URI: env.MONGODB_MIGRATION_TEST_URI.replace(
        "xlink_migration_test_atlas",
        "xlink_migration_test_other",
      ),
    }, "xlink_migration_test_local"),
    /database does not match/,
  );
});

test("standard Atlas URI rejects missing TLS and TLS-validation bypasses", () => {
  const hosts = "shard-a.example.mongodb.net,shard-b.example.mongodb.net";
  const baseEnv = {
    XLINK_MIGRATION_TEST_ATLAS: "true",
    XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_atlas",
    XLINK_MIGRATION_TEST_ATLAS_HOSTS: hosts,
  };
  const uriBase =
    "mongodb://fake-user:fake-password@shard-a.example.mongodb.net,shard-b.example.mongodb.net/xlink_migration_test_atlas";
  assert.throws(
    () => resolveMigrationTestTarget({
      ...baseEnv,
      MONGODB_MIGRATION_TEST_URI: `${uriBase}?replicaSet=atlas-test&authSource=admin`,
    }, "xlink_migration_test_local"),
    /must explicitly enable TLS/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...baseEnv,
      MONGODB_MIGRATION_TEST_URI: `${uriBase}?tls=true`,
    }, "xlink_migration_test_local"),
    /must explicitly authenticate against authSource=admin/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...baseEnv,
      MONGODB_MIGRATION_TEST_URI: `${uriBase}?tls=true&authSource=ADMIN`,
    }, "xlink_migration_test_local"),
    /must explicitly authenticate against authSource=admin/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...baseEnv,
      MONGODB_MIGRATION_TEST_URI:
        "mongodb://shard-a.example.mongodb.net,shard-b.example.mongodb.net/xlink_migration_test_atlas?tls=true&authSource=admin",
    }, "xlink_migration_test_local"),
    /must include database-user credentials/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...baseEnv,
      MONGODB_MIGRATION_TEST_URI: `${uriBase}?TLS=false`,
    }, "xlink_migration_test_local"),
    /TLS cannot be disabled/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...baseEnv,
      MONGODB_MIGRATION_TEST_URI:
        `${uriBase}?tls=true&tlsAllowInvalidCertificates=true&authSource=admin`,
    }, "xlink_migration_test_local"),
    /cannot disable TLS certificate validation/,
  );
});

test("standard Atlas URI rejects invalid hosts, ports, and production databases", () => {
  const env = {
    XLINK_MIGRATION_TEST_ATLAS: "true",
    XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_atlas",
    XLINK_MIGRATION_TEST_ATLAS_HOSTS:
      "shard-a.example.mongodb.net,shard-b.example.mongodb.net",
  };
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      XLINK_MIGRATION_TEST_ATLAS_HOSTS:
        "shard-a.example.mongodb.net,not-an-atlas-host.example.org",
      MONGODB_MIGRATION_TEST_URI:
        "mongodb://fake-user:fake-password@shard-a.example.mongodb.net,not-an-atlas-host.example.org/xlink_migration_test_atlas?tls=true&authSource=admin",
    }, "xlink_migration_test_local"),
    /Approved Atlas shard hostnames are invalid/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      MONGODB_MIGRATION_TEST_URI:
        "mongodb://fake-user:fake-password@shard-a.example.mongodb.net:27018,shard-b.example.mongodb.net/xlink_migration_test_atlas?tls=true&authSource=admin",
    }, "xlink_migration_test_local"),
    /unapproved Atlas host or port/,
  );
  assert.throws(
    () => resolveMigrationTestTarget({
      ...env,
      XLINK_MIGRATION_TEST_ATLAS_DATABASE: "xlink_migration_test_production",
      MONGODB_MIGRATION_TEST_URI:
        "mongodb://fake-user:fake-password@shard-a.example.mongodb.net,shard-b.example.mongodb.net/xlink_migration_test_production?tls=true",
    }, "xlink_migration_test_local"),
    /Production-like database names/,
  );
});

test("local migration test target remains loopback-only and uses a generated prefixed database", () => {
  const target = resolveMigrationTestTarget({
    MONGODB_MIGRATION_TEST_URI: "mongodb://fake-user:fake-password@127.0.0.1:27017/ignored",
    MONGODB_URI: "mongodb://production.example/xlink",
  }, "xlink_migration_test_generated");
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.databaseName, "xlink_migration_test_generated");
  assert.match(new URL(target.uri).pathname, /^\/xlink_migration_test_/);
  const uriWithoutDatabase = resolveMigrationTestTarget({
    MONGODB_MIGRATION_TEST_URI: "mongodb://127.0.0.1:27017?authSource=admin",
  }, "xlink_migration_test_without_path");
  assert.match(new URL(uriWithoutDatabase.uri).pathname, /^\/xlink_migration_test_/);
  assert.match(uriWithoutDatabase.uri, /\?authSource=admin$/);
  assert.throws(
    () => resolveMigrationTestTarget({
      MONGODB_URI: "mongodb://127.0.0.1/xlink",
    }, "xlink_migration_test_generated"),
    /MONGODB_MIGRATION_TEST_URI is required/,
  );
});

test("dry-run classifies active, pending, revoked, and failed-revocation records without mutations", async () => {
  const { collection, state } = createCollection({
    records: statusRecords,
    indexes: [legacyAddressIndex()],
  });

  const result = await migrateGatewayAddressReservations(collection, { dryRun: true });

  assert.equal(result.dryRun, true);
  assert.equal(result.applied, false);
  assert.equal(result.documentCount, 7);
  assert.equal(result.reservationsToSet, 7);
  assert.equal(result.reservedRegistrations, 6);
  assert.equal(result.releasedRegistrations, 1);
  assert.equal(result.legacyIndexToDrop, addressIndexName);
  assert.equal(result.createDesiredIndex, true);
  assert.deepEqual(state.mutations, []);
  assert.deepEqual(state.records, statusRecords);
  assert.deepEqual(state.indexes, [legacyAddressIndex()]);
});

test("revocation conflicts and missing status fields fail closed", async () => {
  const { collection, state } = createCollection({
    records: statusRecords,
    indexes: [legacyAddressIndex()],
  });

  await migrateGatewayAddressReservations(collection);

  assert.equal(state.records.find((record) => record._id === "conflicting-failed-revocation").tunnelAddressReserved, true);
  assert.equal(state.records.find((record) => record._id === "legacy-revoked").tunnelAddressReserved, true);
  assert.equal(state.records.find((record) => record._id === "confirmed-revocation-missing-generic-status").tunnelAddressReserved, true);
});

test("migration preserves registrations and active assignments while changing only reservation metadata", async () => {
  const unrelatedIndex = { name: "routerId_1", key: { routerId: 1 } };
  const addressLookupIndex = { name: "tunnelAddress_lookup", key: { tunnelAddress: 1 } };
  const { collection, state } = createCollection({
    records: statusRecords,
    indexes: [legacyAddressIndex(), unrelatedIndex, addressLookupIndex],
  });
  const before = structuredClone(state.records);

  const result = await migrateGatewayAddressReservations(collection);

  assert.equal(result.applied, true);
  assert.equal(result.modifiedCount, 7);
  assert.equal(state.records.length, before.length);
  for (let index = 0; index < before.length; index += 1) {
    const { tunnelAddressReserved: _oldReserved, ...beforeWithoutReservation } = before[index];
    const { tunnelAddressReserved: _newReserved, ...afterWithoutReservation } = state.records[index];
    assert.deepEqual(afterWithoutReservation, beforeWithoutReservation);
  }
  assert.equal(state.records[0].tunnelAddress, "10.88.0.2");
  assert.equal(state.records[0].tunnelAddressReserved, true);
  assert.equal(state.records[1].tunnelAddressReserved, true);
  assert.equal(state.records[2].tunnelAddressReserved, false);
  assert.equal(state.records[3].tunnelAddressReserved, true);
  assert.deepEqual(state.indexes, [unrelatedIndex, addressLookupIndex, desiredAddressIndex()]);
});

test("duplicate planned reserved addresses abort before any database mutation", async () => {
  const { collection, state } = createCollection({
    records: [
      ...statusRecords.slice(0, 1),
      registration({
        id: "duplicate-active",
        tunnelAddress: "10.88.0.2",
        active: true,
        status: "offline",
        provisioningStatus: "provisioned",
      }),
    ],
    indexes: [legacyAddressIndex()],
  });

  const dryRun = await migrateGatewayAddressReservations(collection, { dryRun: true });
  assert.deepEqual(dryRun.duplicateAddresses, [{ tunnelAddress: "10.88.0.2", count: 2 }]);
  assert.equal(dryRun.canApply, false);
  assert.deepEqual(state.mutations, []);

  await assert.rejects(
    migrateGatewayAddressReservations(collection),
    /reserved addresses are duplicated/,
  );
  assert.deepEqual(state.mutations, []);
  assert.deepEqual(state.indexes, [legacyAddressIndex()]);
});

test("migration leaves unrelated indexes intact and refuses a differently named global unique address index", async () => {
  const unrelatedIndex = { name: "routerId_1", key: { routerId: 1 }, unique: true };
  const lookupIndex = { name: "tunnelAddress_lookup", key: { tunnelAddress: 1 } };
  const safeCollection = createCollection({
    records: statusRecords,
    indexes: [legacyAddressIndex(), unrelatedIndex, lookupIndex],
  });
  const result = await migrateGatewayAddressReservations(safeCollection.collection, { dryRun: true });
  assert.deepEqual(result.unrelatedIndexesPreserved, ["routerId_1", "tunnelAddress_lookup"]);

  const unexpectedUniqueIndex = {
    name: "custom_tunnel_address_unique",
    key: { tunnelAddress: 1 },
    unique: true,
  };
  const unsafeCollection = createCollection({
    records: statusRecords,
    indexes: [legacyAddressIndex(), unexpectedUniqueIndex],
  });
  const unsafeDryRun = await migrateGatewayAddressReservations(unsafeCollection.collection, { dryRun: true });
  assert.equal(unsafeDryRun.canApply, false);
  assert.deepEqual(unsafeCollection.state.mutations, []);
  await assert.rejects(
    migrateGatewayAddressReservations(unsafeCollection.collection),
    /must be reviewed manually/,
  );
  assert.deepEqual(unsafeCollection.state.mutations, []);
  assert.deepEqual(unsafeCollection.state.indexes, [legacyAddressIndex(), unexpectedUniqueIndex]);
});

test("migration resumes after index-creation failure and is safe to rerun", async () => {
  const { collection, state } = createCollection({
    records: statusRecords,
    indexes: [legacyAddressIndex()],
    failCreateIndex: true,
  });

  await assert.rejects(migrateGatewayAddressReservations(collection), /createIndex interruption/);
  assert.equal(state.records[0].tunnelAddressReserved, true);
  assert.equal(state.records[2].tunnelAddressReserved, false);
  assert.deepEqual(state.indexes, []);

  const resumed = await migrateGatewayAddressReservations(collection);
  assert.equal(resumed.applied, true);
  assert.equal(resumed.reservationsToSet, 0);
  assert.equal(resumed.legacyIndexToDrop, null);
  assert.equal(resumed.createDesiredIndex, true);
  assert.deepEqual(state.indexes, [desiredAddressIndex()]);

  const rerun = await migrateGatewayAddressReservations(collection);
  assert.equal(rerun.applied, true);
  assert.equal(rerun.reservationsToSet, 0);
  assert.equal(rerun.createDesiredIndex, false);
  assert.deepEqual(state.indexes, [desiredAddressIndex()]);
});

test("migration resumes when dropping the legacy index is interrupted", async () => {
  const { collection, state } = createCollection({
    records: statusRecords,
    indexes: [legacyAddressIndex()],
    failDropIndex: true,
  });

  await assert.rejects(migrateGatewayAddressReservations(collection), /dropIndex interruption/);
  assert.deepEqual(state.indexes, [legacyAddressIndex()]);

  const resumed = await migrateGatewayAddressReservations(collection);
  assert.equal(resumed.applied, true);
  assert.deepEqual(state.indexes, [desiredAddressIndex()]);
});

test("migration connection disables Mongoose automatic index and collection creation", async () => {
  let connectionOptions;
  const connection = {
    async asPromise() { return this; },
  };
  const fakeMongoose = {
    createConnection(uri, options) {
      assert.equal(uri, "mongodb://localhost:27017/xlink_test");
      connectionOptions = options;
      return connection;
    },
  };

  assert.equal(await connectMigrationDatabase("mongodb://localhost:27017/xlink_test", fakeMongoose), connection);
  assert.deepEqual(connectionOptions, { autoIndex: false, autoCreate: false });
});

test("CLI dry-run reports its target before connecting and performs no writes", async () => {
  const { collection, state } = createCollection({
    records: statusRecords,
    indexes: [legacyAddressIndex()],
  });
  const order = [];
  const connection = {
    db: {
      collection(name) {
        assert.equal(name, "routergatewayregistrations");
        return collection;
      },
    },
    async close() { order.push("close"); },
  };

  await executeMigration({
    args: [
      "--dry-run",
      "--target-database", "xlink_test",
      "--target-environment", "test",
    ],
    env: {
      MONGODB_URI: "mongodb://localhost:27017/xlink_test",
      NODE_ENV: "test",
      XLINK_MIGRATION_ENVIRONMENT: "test",
    },
    connect: async () => {
      order.push("connect");
      return connection;
    },
    output: (...args) => {
      order.push(args);
    },
  });

  assert.deepEqual(order[0], [
    "Gateway address migration target.",
    {
      database: "xlink_test",
      environment: "test",
      nodeEnvironment: "test",
      configuredEnvironment: "test",
      mode: "dry-run",
    },
  ]);
  assert.equal(order[1], "connect");
  assert.deepEqual(state.mutations, []);
  assert.deepEqual(state.indexes, [legacyAddressIndex()]);
  assert.equal(order.at(-1), "close");
});

test("dry-run handles a missing collection without creating it", async () => {
  const { collection, state } = createCollection({ missingCollection: true });

  const result = await migrateGatewayAddressReservations(collection, { dryRun: true });

  assert.equal(result.documentCount, 0);
  assert.equal(result.createDesiredIndex, true);
  assert.equal(result.canApply, true);
  assert.deepEqual(state.mutations, []);
});

test("CLI requires an explicit matching database and environment", () => {
  const env = {
    MONGODB_URI: "mongodb://localhost:27017/xlink_test",
    NODE_ENV: "test",
    XLINK_MIGRATION_ENVIRONMENT: "test",
  };
  assert.throws(
    () => parseMigrationOptions(["--dry-run", "--target-environment", "test"], env),
    /--target-database/,
  );
  assert.throws(
    () => parseMigrationOptions([
      "--dry-run",
      "--target-database", "another_db",
      "--target-environment", "test",
    ], env),
    /must exactly match/,
  );
  assert.throws(
    () => parseMigrationOptions([
      "--dry-run",
      "--target-database", "xlink_test",
      "--target-environment", "test",
    ], { ...env, XLINK_MIGRATION_ENVIRONMENT: undefined }),
    /XLINK_MIGRATION_ENVIRONMENT/,
  );
  assert.throws(
    () => parseMigrationOptions([
      "--dry-run",
      "--target-database", "xlink_test",
      "--target-environment", "staging",
    ], env),
    /must match XLINK_MIGRATION_ENVIRONMENT/,
  );
});

test("ordinary confirmation cannot bypass the production target guard", () => {
  const env = {
    MONGODB_URI: "mongodb://localhost:27017/xlink_prod",
    NODE_ENV: "production",
    XLINK_MIGRATION_ENVIRONMENT: "production",
  };
  const ordinaryConfirmation = [
    "--target-database", "xlink_prod",
    "--target-environment", "production",
    "--confirm-maintenance-window",
  ];
  assert.throws(
    () => parseMigrationOptions(ordinaryConfirmation, env),
    /Production targets are blocked by default/,
  );
  assert.throws(
    () => parseMigrationOptions([
      ...ordinaryConfirmation,
      "--allow-production-migration",
    ], env),
    /XLINK_PRODUCTION_MIGRATION_APPROVAL/,
  );
  assert.equal(parseMigrationOptions([
    ...ordinaryConfirmation,
    "--allow-production-migration",
  ], {
    ...env,
    XLINK_PRODUCTION_MIGRATION_APPROVAL: "I_ACKNOWLEDGE_PRODUCTION:xlink_prod",
  }).targetDatabase, "xlink_prod");
});
