const LOCAL_MONGODB_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const TEST_DATABASE_PATTERN = /^xlink_migration_test_[a-z0-9][a-z0-9_-]*$/;
const PRODUCTION_DATABASE_PATTERN = /(^|[_-])(prod(?:uction)?|live)(?=$|[_-]|\d)/i;
const ATLAS_HOST_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+mongodb\.net$/i;

function decodeValue(value, label) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`MongoDB test target has an invalid ${label}.`);
  }
}

function validateDatabaseName(databaseName) {
  if (!databaseName || databaseName.includes("/") || databaseName.includes("\\")) {
    throw new Error("MongoDB test target must include one database name.");
  }
  if (PRODUCTION_DATABASE_PATTERN.test(databaseName)) {
    throw new Error("Production-like database names are not allowed for migration tests.");
  }
  if (!TEST_DATABASE_PATTERN.test(databaseName)) {
    throw new Error("Migration test database must start with xlink_migration_test_.");
  }
  return databaseName;
}

function parseOptions(query) {
  const options = new Map();
  for (const [name, value] of new URLSearchParams(query.replace(/;/g, "&"))) {
    const key = name.toLowerCase();
    const values = options.get(key) || [];
    values.push(value);
    options.set(key, values);
  }
  return options;
}

function optionValues(options, name) {
  return options.get(name.toLowerCase()) || [];
}

function parseHostEntry(entry) {
  let hostname;
  let port;
  const ipv6Match = /^(\[[0-9a-f:.]+\])(?::(\d+))?$/i.exec(entry);
  if (ipv6Match) {
    hostname = ipv6Match[1].toLowerCase();
    port = ipv6Match[2];
  } else {
    const hostMatch = /^([^:,[\]]+)(?::(\d+))?$/.exec(entry);
    if (!hostMatch) {
      throw new Error("MongoDB URI contains an invalid host entry.");
    }
    hostname = hostMatch[1].toLowerCase();
    port = hostMatch[2];
  }
  if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    throw new Error("MongoDB URI contains an invalid host port.");
  }
  return { hostname, port: port ? Number(port) : undefined };
}

function parseSrvUri(value) {
  let uri;
  try {
    uri = new URL(value);
  } catch {
    throw new Error("MONGODB_MIGRATION_TEST_URI must be a valid MongoDB URI.");
  }
  if (uri.hash || uri.port) {
    throw new Error("Atlas SRV URI must not contain a fragment or port.");
  }
  const host = uri.hostname.toLowerCase();
  return {
    protocol: "mongodb+srv:",
    databaseName: decodeValue(uri.pathname.slice(1), "database name"),
    hostEntries: [{ hostname: host }],
    options: parseOptions(uri.search.slice(1)),
    hasCredentials: uri.username.length > 0 && uri.password.length > 0,
    uri: uri.toString(),
  };
}

function parseStandardUri(value) {
  if (value.includes("#")) {
    throw new Error("MongoDB URI fragments are not allowed.");
  }
  const remainder = value.slice("mongodb://".length);
  const slash = remainder.indexOf("/");
  const queryStart = remainder.indexOf("?");
  const hasPath = slash !== -1 && (queryStart === -1 || slash < queryStart);
  const authorityEnd = hasPath
    ? slash
    : queryStart === -1
      ? remainder.length
      : queryStart;
  const authority = remainder.slice(0, authorityEnd);
  const suffix = hasPath ? remainder.slice(slash + 1) : "";
  const queryIndex = suffix.indexOf("?");
  const encodedDatabase = hasPath
    ? queryIndex === -1
      ? suffix
      : suffix.slice(0, queryIndex)
    : "";
  const query = hasPath
    ? queryIndex === -1
      ? ""
      : suffix.slice(queryIndex + 1)
    : queryStart === -1
      ? ""
      : remainder.slice(queryStart + 1);
  if (!authority) {
    throw new Error("MongoDB URI must include at least one host.");
  }
  if (encodedDatabase.includes("/")) {
    throw new Error("MongoDB URI must include one database path.");
  }

  const atIndex = authority.lastIndexOf("@");
  const userInfo = atIndex === -1 ? "" : authority.slice(0, atIndex);
  const hostList = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  if (userInfo.includes("@")) {
    throw new Error("MongoDB URI has invalid authentication information.");
  }
  const credentialSeparator = userInfo.indexOf(":");
  const username = credentialSeparator === -1 ? "" : userInfo.slice(0, credentialSeparator);
  const password = credentialSeparator === -1 ? "" : userInfo.slice(credentialSeparator + 1);
  if (username) decodeValue(username, "username");
  if (password) decodeValue(password, "password");

  const hostEntries = hostList.split(",").map((entry) => parseHostEntry(entry));
  if (hostEntries.length === 0 || hostEntries.some((entry) => !entry.hostname)) {
    throw new Error("MongoDB URI must include at least one host.");
  }
  return {
    protocol: "mongodb:",
    databaseName: decodeValue(encodedDatabase, "database name"),
    hostEntries,
    options: parseOptions(query),
    hasCredentials: username.length > 0 && password.length > 0,
    uri: value,
  };
}

function parseMongoUri(value) {
  if (!value) {
    throw new Error("MONGODB_MIGRATION_TEST_URI is required.");
  }
  if (value.startsWith("mongodb+srv://")) {
    return parseSrvUri(value);
  }
  if (value.startsWith("mongodb://")) {
    return parseStandardUri(value);
  }
  throw new Error("MONGODB_MIGRATION_TEST_URI must use mongodb:// or mongodb+srv://.");
}

function requireSecureAtlasOptions(parsed) {
  if (!parsed.hasCredentials) {
    throw new Error("Atlas migration-test URI must include database-user credentials.");
  }
  const tlsValues = [...optionValues(parsed.options, "tls"), ...optionValues(parsed.options, "ssl")]
    .map((value) => value.toLowerCase());
  if (tlsValues.some((value) => value === "false")) {
    throw new Error("TLS cannot be disabled for Atlas migration tests.");
  }
  if (
    parsed.protocol === "mongodb:" &&
    !tlsValues.some((value) => value === "true")
  ) {
    throw new Error("Standard Atlas URI must explicitly enable TLS with tls=true.");
  }
  if (parsed.protocol === "mongodb:") {
    const authSources = optionValues(parsed.options, "authSource");
    if (authSources.length !== 1 || authSources[0] !== "admin") {
      throw new Error("Standard Atlas URI must explicitly authenticate against authSource=admin.");
    }
  }
  for (const option of [
    "tlsInsecure",
    "tlsAllowInvalidCertificates",
    "tlsAllowInvalidHostnames",
  ]) {
    if (optionValues(parsed.options, option).some((value) => value.toLowerCase() === "true")) {
      throw new Error("Atlas migration tests cannot disable TLS certificate validation.");
    }
  }
}

function normalizeExpectedHosts(value) {
  if (!value) {
    throw new Error(
      "Standard Atlas URI requires XLINK_MIGRATION_TEST_ATLAS_HOSTS with the approved shard hostnames.",
    );
  }
  const hosts = value.split(",").map((host) => host.trim().toLowerCase());
  if (
    hosts.some((host) => !ATLAS_HOST_PATTERN.test(host)) ||
    new Set(hosts).size !== hosts.length
  ) {
    throw new Error("Approved Atlas shard hostnames are invalid or duplicated.");
  }
  return hosts;
}

function assertExactHostSet(actualEntries, expectedHosts) {
  const actualHosts = actualEntries.map(({ hostname, port }) => {
    if (!ATLAS_HOST_PATTERN.test(hostname) || (port !== undefined && port !== 27017)) {
      throw new Error("MongoDB URI contains an unapproved Atlas host or port.");
    }
    return hostname;
  });
  if (
    new Set(actualHosts).size !== actualHosts.length ||
    actualHosts.length !== expectedHosts.length ||
    actualHosts.some((host) => !expectedHosts.includes(host))
  ) {
    throw new Error("MongoDB URI hosts do not exactly match the approved Atlas test hosts.");
  }
}

function replaceDatabasePath(uri, databaseName) {
  const prefixLength = "mongodb://".length;
  const remainder = uri.slice(prefixLength);
  const slash = remainder.indexOf("/");
  const queryStart = remainder.indexOf("?");
  if (slash === -1 || (queryStart !== -1 && queryStart < slash)) {
    const insertAt = queryStart === -1 ? uri.length : prefixLength + queryStart;
    return `${uri.slice(0, insertAt)}/${encodeURIComponent(databaseName)}${uri.slice(insertAt)}`;
  }
  const pathStart = prefixLength + slash + 1;
  const queryIndex = uri.indexOf("?", pathStart);
  const suffix = queryIndex === -1 ? "" : uri.slice(queryIndex);
  return `${uri.slice(0, pathStart)}${encodeURIComponent(databaseName)}${suffix}`;
}

export function resolveMigrationTestTarget(env, localDatabaseName) {
  const parsed = parseMongoUri(env.MONGODB_MIGRATION_TEST_URI);
  const atlasMode = env.XLINK_MIGRATION_TEST_ATLAS === "true";

  if (atlasMode) {
    const expectedDatabase = env.XLINK_MIGRATION_TEST_ATLAS_DATABASE;
    if (!expectedDatabase) {
      throw new Error(
        "Atlas test mode requires XLINK_MIGRATION_TEST_ATLAS_DATABASE.",
      );
    }
    const databaseName = validateDatabaseName(parsed.databaseName);
    if (databaseName !== expectedDatabase) {
      throw new Error("MongoDB URI database does not match the explicit Atlas test target.");
    }
    requireSecureAtlasOptions(parsed);

    if (parsed.protocol === "mongodb+srv:") {
      const expectedHost = env.XLINK_MIGRATION_TEST_ATLAS_HOST?.toLowerCase();
      if (!expectedHost || !ATLAS_HOST_PATTERN.test(expectedHost)) {
        throw new Error(
          "Atlas SRV mode requires XLINK_MIGRATION_TEST_ATLAS_HOST with the expected cluster hostname.",
        );
      }
      if (parsed.hostEntries[0].hostname !== expectedHost) {
        throw new Error("MongoDB URI hostname does not match the explicit Atlas test target.");
      }
      return {
        atlasMode,
        databaseName,
        hostname: expectedHost,
        hostnames: [expectedHost],
        uri: parsed.uri,
      };
    }

    const expectedHosts = normalizeExpectedHosts(env.XLINK_MIGRATION_TEST_ATLAS_HOSTS);
    assertExactHostSet(parsed.hostEntries, expectedHosts);
    return {
      atlasMode,
      databaseName,
      hostnames: parsed.hostEntries.map(({ hostname }) => hostname),
      uri: parsed.uri,
    };
  }

  if (parsed.protocol !== "mongodb:" || parsed.hostEntries.length !== 1) {
    throw new Error(
      "Local migration tests accept only a single-host mongodb:// loopback host; use explicit Atlas mode for Atlas.",
    );
  }
  const hostname = parsed.hostEntries[0].hostname;
  if (!LOCAL_MONGODB_HOSTS.has(hostname)) {
    throw new Error(
      "Local migration tests accept only mongodb:// loopback hosts; set Atlas mode and its explicit target to use Atlas.",
    );
  }
  if (!TEST_DATABASE_PATTERN.test(localDatabaseName)) {
    throw new Error("Generated migration test database has an invalid name.");
  }
  return {
    atlasMode,
    databaseName: localDatabaseName,
    hostname,
    hostnames: [hostname],
    uri: replaceDatabasePath(parsed.uri, localDatabaseName),
  };
}
