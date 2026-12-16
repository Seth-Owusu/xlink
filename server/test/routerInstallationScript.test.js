import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../errors.js";
import {
  createRouterEnrollmentConfiguration,
  createRouterInstallationScript,
  validateRouterInstallationGatewaySettings,
} from "../routerInstallationScript.js";

const routerId = "607f1f77bcf86cd799439011";
const token = Buffer.alloc(32, 7).toString("base64url");
const gatewaySettings = {
  gatewayId: "edge-gateway-1",
  tunnelCidr: "10.89.0.0/24",
  publicKey: Buffer.alloc(32, 9).toString("base64"),
  gatewayTunnelAddress: "10.89.0.1",
  endpointAddress: "203.0.113.8",
  endpointPort: 51820,
};
const fullProvisioningProfile = {
  routerState: "blank",
  installationMode: "full-provisioning",
  fullProvisioningConfirmed: true,
  wifiVouchers: false,
  pppoeLines: false,
  brandedPortal: false,
  blockHotspotSharing: false,
  officeNetwork: false,
  internetPort: "ether1",
  lanInterfaces: ["ether2", "ether3"],
  lanCidr: "192.168.88.1/24",
};

function createScript(overrides = {}) {
  return createRouterEnrollmentConfiguration({
    apiUrl: "https://api.xlink.test",
    routerId,
    token,
    gatewaySettings,
    ...overrides,
  });
}

function createBootstrap(overrides = {}) {
  return createRouterInstallationScript({
    apiUrl: "https://api.xlink.test",
    routerId,
    authorization: token,
    temporaryFileName: "xlink-install-0123456789abcdef.rsc",
    ...overrides,
  });
}

function generatedPrefixMasks(script) {
  const match = script.match(/:local xlinkIpv4PrefixMasks \{([^}]*)\}/);
  assert.ok(match);
  return match[1].split(";").map((value) => value.slice(1, -1));
}

function ipv4ToNumber(address) {
  return address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

function generatedPreflightOverlaps(script, addressCidr) {
  const [address, prefixText] = addressCidr.split("/");
  const mask = ipv4ToNumber(generatedPrefixMasks(script)[Number(prefixText)]);
  const configuredAddress = ipv4ToNumber(address);
  const configuredNetwork = (configuredAddress & mask) >>> 0;
  const configuredBroadcast = (configuredNetwork | (~mask >>> 0)) >>> 0;
  const tunnelNetwork = ipv4ToNumber("10.89.0.0");
  const tunnelBroadcast = ipv4ToNumber("10.89.0.255");
  return configuredNetwork <= tunnelBroadcast && configuredBroadcast >= tunnelNetwork;
}

test("personalized RouterOS configuration keeps key generation local and requests gateway settings", () => {
  const script = createScript();

  assert.match(script, /RouterOS 7\.x/);
  assert.match(script, /^\{\r?\n# XLINK MikroTik RouterOS 7\.x WireGuard installation\r?\n/);
  assert.match(script.trimEnd(), /\r?\n\}$/);
  assert.match(script, /No atomic lock is used; run one copy at a time \(resource checks are not atomic\)\./);
  assert.match(script, /\/system\/resource\/get version/);
  assert.match(script, /\/system\/resource\/get board-name/);
  assert.match(script, /\/system\/resource\/get architecture-name/);
  assert.match(script, /xlinkRouterOSVersion 0 2\] != "7\."/);
  assert.match(script, /\/interface\/wireguard\/peers\/find/);
  assert.match(script, /Preflight failed: configured address .* overlaps the XLINK tunnel subnet/);
  assert.match(script, /xlinkExpectedTunnelCidr "10\.89\.0\.0\/24"/);
  assert.match(script, /\/interface\/wireguard\/add name=\$xlinkReservedInterfaceName/);
  assert.match(script, /find where comment=\$xlinkMarker/);
  assert.match(script, /multiple WireGuard interfaces have this XLINK profile marker/);
  assert.match(script, /xlink-wg exists without this profile's XLINK ownership marker/);
  assert.match(script, /\/system\/resource\/get version/);
  assert.match(script, /\/system\/resource\/get board-name/);
  assert.match(script, /\/system\/resource\/get architecture-name/);
  assert.match(script, /\/interface\/wireguard\/find/);
  assert.match(script, /\/interface\/wireguard\/peers\/find/);
  assert.match(script, /devicePublicKey/);
  assert.match(script, /xlinkTunnelAddress \. "\/32"/);
  assert.match(script, /xlinkResponseGatewayId/);
  assert.match(script, /xlinkResponseTunnelCidr/);
  assert.match(script, /xlinkAssignedTunnelIp <= \$xlinkTunnelNetwork/);
  assert.match(script, /xlinkAssignedTunnelIp >= \$xlinkTunnelBroadcast/);
  assert.match(script, /xlinkConfiguredIp & \$xlinkConfiguredNetmask/);
  assert.match(script, /xlinkConfiguredNetwork \| \(~\$xlinkConfiguredNetmask\)/);
  assert.match(script, /persistent-keepalive=25s/);
  assert.match(script, /publicKey/);
  assert.match(script, /endpointAddress/);
  assert.match(script, /endpointPort/);
  assert.match(script, /check-certificate=yes/);
  assert.match(script, /xlinkConflictingGatewayPeers/);
  assert.match(script, /different prefix, owner, interface, or disabled state/);
  assert.match(script, /multiple peers have this XLINK profile marker/);
  assert.match(script, /\/interface\/wireguard\/peers\/set/);
  assert.match(script, /Stage 2:/);
  assert.match(script, /Stage 3:/);
  assert.match(script, /Stage 4:/);
  assert.match(script, /Stage 5:/);
  assert.doesNotMatch(script, /private-key\s*=/i);
  assert.doesNotMatch(script, /get[^\r\n]*private-key/i);
  assert.doesNotMatch(script, /\/interface\/wireguard\/remove/i);
  assert.doesNotMatch(script, /\/ip\/firewall\//i);
  assert.doesNotMatch(script, /\/ip\/route\//i);
  assert.doesNotMatch(script, /\/ip\/dhcp-server\//i);
  assert.doesNotMatch(script, /\/ip\/hotspot\//i);
  assert.doesNotMatch(script, /\/interface\/bridge\//i);
  assert.ok(script.includes(token));
  assert.ok(script.includes(routerId));
});

test("one-command bootstrap verifies HTTPS without depending on ICMP and bounds readiness retries", () => {
  const command = createBootstrap();
  const routeCheck = command.indexOf("/ip/route/find where dst-address=0.0.0.0/0 && active");
  const healthFetch = command.indexOf('/tool fetch url="https://api.xlink.test/api/health"');
  const configurationFetch = command.indexOf("/api/router-installation/607f1f77bcf86cd799439011/config");

  assert.match(command, /XLINK MikroTik one-command installation/);
  assert.ok(routeCheck >= 0);
  assert.ok(healthFetch > routeCheck);
  assert.ok(configurationFetch > healthFetch);
  assert.match(command, /:for xlinkAttempt from=1 to=30/);
  assert.match(command, /:delay 1s/);
  assert.match(command, /\/tool fetch url="https:\/\/api\.xlink\.test\/api\/health" check-certificate=yes output=none as-value/);
  assert.match(command, /health checks failed after 30 attempts/);
  assert.match(command, /no active IPv4 default route was detected after 30 attempts/);
  assert.doesNotMatch(command, /\/ping\b|xlinkApiHost/);
  assert.match(command, /check-certificate=yes/);
  assert.match(command, /http-header-field="Authorization: Bearer [A-Za-z0-9_-]{43}"/);
  assert.match(command, /\/api\/router-installation\/607f1f77bcf86cd799439011\/config/);
  assert.match(command, /dst-path=\$xlinkInstallFile output=file as-value/);
  assert.match(command, /xlinkDownloadCode < 200 \|\| \$xlinkDownloadCode >= 300/);
  assert.match(command, /xlinkDownloadErrorAttributes/);
  assert.match(command, /\/import file-name=\$xlinkInstallFile/);
  assert.match(command, /XLINK: configuration import failed/);
  assert.ok(command.indexOf("/import file-name=") < command.indexOf("/file/remove"));
  assert.doesNotMatch(command, /\/interface\/wireguard\/add/);
  assert.doesNotMatch(command, /\/ip\/dhcp-client|\/ip\/route\/add|\/ip\/route\/set/);
  assert.doesNotMatch(command, /\/ip\/firewall\/|\/ip\/hotspot\/|\/interface\/bridge\//);
  assert.doesNotMatch(command, /\/api\/router-installation\/[^"\r\n]*\?/);
  assert.doesNotMatch(command, /private-key\s*=/i);
  assert.ok(command.includes(token));
});

test("bootstrap refuses stale temporary files and never imports after an unsuccessful download", () => {
  const command = createBootstrap();
  const existingFileGuard = command.indexOf(":local xlinkExistingInstallFiles");
  const configurationFetch = command.indexOf('/tool fetch url="https://api.xlink.test/api/router-installation/607f1f77bcf86cd799439011/config"');
  const fetchErrorHandler = command.indexOf(":onerror xlinkDownloadError");
  const downloadStatusCheck = command.indexOf("configuration download returned a non-success");
  const downloadedFileCheck = command.indexOf(":local xlinkDownloadedFiles");
  const importCommand = command.indexOf("/import file-name=$xlinkInstallFile");
  const cleanupCommand = command.indexOf("/file/remove");

  assert.ok(existingFileGuard >= 0);
  assert.ok(existingFileGuard < configurationFetch);
  assert.ok(fetchErrorHandler < configurationFetch);
  assert.ok(configurationFetch < downloadStatusCheck);
  assert.ok(downloadStatusCheck < downloadedFileCheck);
  assert.ok(downloadedFileCheck < importCommand);
  assert.ok(importCommand < cleanupCommand);
  assert.match(command, /file\/find where name=\$xlinkInstallFile/);
  assert.match(command, /already exists\. It was not overwritten, removed, or imported/);
  assert.match(command, /generate a fresh command before retrying/);
  assert.match(command, /successful download did not create exactly one expected temporary file/);
  assert.match(command, /downloaded configuration file is empty or unreadable/);
  assert.doesNotMatch(command.slice(0, importCommand), /\/file\/remove/);
});

test("installation is independent of WAN naming and does not alter existing SityLink services", () => {
  const command = createBootstrap();
  const configuration = createScript();

  for (const interfaceName of ["ether1", "lte1", "pppoe-out1", "sfp-sfpplus1"]) {
    assert.doesNotMatch(command, new RegExp(interfaceName));
    assert.doesNotMatch(configuration, new RegExp(interfaceName));
  }
  for (const commandText of [command, configuration]) {
    assert.doesNotMatch(
      commandText,
      /\/ip\/dhcp-client\/|\/ip\/dhcp-server\/|\/ip\/route\/(?:add|set|remove)|\/interface\/bridge\/|\/ip\/hotspot\/|\/ip\/firewall\/|\/ip\/nat\/|\/ppp\/|\/radius\/|\/snmp\/|\/interface\/wireguard\/(?:remove|peers\/remove)/i,
    );
  }
  assert.match(configuration, /find where comment=\$xlinkMarker/);
  assert.match(configuration, /xlink-wg exists without this profile's XLINK ownership marker/);
});

test("full-provisioning bootstrap never changes WAN before authorization", () => {
  const command = createBootstrap({ setupProfile: fullProvisioningProfile });
  const configuration = createScript({ setupProfile: fullProvisioningProfile });
  const healthCheck = command.indexOf('/tool fetch url="https://api.xlink.test/api/health"');
  const download = command.indexOf('http-header-field="Authorization: Bearer');

  assert.ok(healthCheck >= 0 && download > healthCheck);
  assert.doesNotMatch(command, /\/ip\/dhcp-client\/(?:add|set|remove)/);
  assert.doesNotMatch(command, /\/interface\/(?:bridge|wireguard)\/add/);
  assert.match(configuration, /exactly one bound DHCP client on the selected WAN/);
  assert.match(configuration, /active default route uses/);
  assert.doesNotMatch(createBootstrap(), /\/ip\/dhcp-client\/add/);
});

test("full-provisioning .rsc validates conflicts before applying marked DHCP LAN and firewall resources", () => {
  const script = createScript({ setupProfile: fullProvisioningProfile });
  const fullPreflight = script.indexOf("Full provisioning preflight");
  const firstResourceChange = script.indexOf("/interface/wireguard/add");
  const enrollment = script.indexOf("/tool fetch url=");
  const fullApply = script.indexOf("Full provisioning: adding only marked");
  const completion = script.indexOf("XLINK configuration installed for router");

  assert.ok(fullPreflight >= 0 && fullPreflight < firstResourceChange);
  assert.ok(firstResourceChange < enrollment && enrollment < fullApply && fullApply < completion);
  assert.match(script, /xlinkProvisioningBridgeName "xlink-lan"/);
  assert.match(script, /\/interface\/bridge\/add name=\$xlinkProvisioningBridgeName/);
  assert.match(script, /name="xlink-lan-pool"/);
  assert.match(script, /name="xlink-lan-dhcp"/);
  assert.match(script, /\/ip\/dhcp-server\/network\/add/);
  assert.match(script, /\/ip\/firewall\/filter\/add/);
  assert.match(script, /\/ip\/firewall\/nat\/add chain=srcnat out-interface=\$xlinkProvisioningWanName action=masquerade/);
  assert.match(script, /existing bridge is not XLINK-owned/);
  assert.match(script, /existing firewall filter rules must be reviewed/);
  assert.match(script, /existing XLINK firewall rules are out of order/);
  assert.match(script, /marked XLINK firewall rule was changed or disabled/);
  assert.match(script, /XLINK-owned DHCP pool has different ranges/);
  assert.match(script, /XLINK-owned DHCP server was changed or disabled/);
  assert.match(script, /XLINK LAN gateway address was changed, disabled, or moved/);
  assert.match(script, /existing PPPoE or RADIUS configuration was detected/);
  assert.match(script, /exactly one bound DHCP client on the selected WAN/);
  assert.match(script, /active default route uses/);
  assert.match(script, /existing address .* overlaps the planned LAN subnet/);
  assert.doesNotMatch(script, /\/system\/reset|\/interface\/(?:bridge|wireguard)\/remove|\/ip\/(?:firewall|dhcp-server|address)\/remove/i);
  assert.doesNotMatch(script, /private-key\s*=/i);
});

test("full-provisioning can add optional basic HotSpot but does not create voucher credentials", () => {
  const script = createScript({
    setupProfile: { ...fullProvisioningProfile, wifiVouchers: true },
  });

  assert.match(script, /\/ip\/hotspot\/add name="xlink-hotspot"/);
  assert.match(script, /Create and manage voucher users separately; no user credentials were created/);
  assert.doesNotMatch(script, /\/ip\/hotspot\/user\/add|password=/i);
});

test("compatibility matrix is model- and architecture-independent and gates on runtime features", () => {
  const matrix = [
    { model: "hEX S", architecture: "mmips", version: "6.49.17", expected: "reject-version" },
    { model: "RB5009", architecture: "arm64", version: "7.1", expected: "require-wireguard" },
    { model: "CCR", architecture: "tile", version: "7.15.3", expected: "require-wireguard" },
    { model: "CHR", architecture: "x86_64", version: "7.25.2", expected: "require-wireguard" },
    { model: "future-model", architecture: "future-arch", version: "7.99.1", expected: "require-wireguard" },
  ];
  const script = createScript();
  const versionGuard = script.indexOf('[:pick $xlinkRouterOSVersion 0 2] != "7."');
  const featureProbe = script.indexOf(":onerror xlinkWireGuardFeatureError");
  const firstResourceChange = script.indexOf("/interface/wireguard/add");
  const enrollment = script.indexOf("/tool fetch");

  assert.ok(versionGuard >= 0);
  assert.ok(featureProbe > versionGuard);
  assert.ok(firstResourceChange > featureProbe);
  assert.ok(enrollment > featureProbe);
  assert.equal(matrix.length, 5);
  for (const device of matrix) {
    assert.ok(device.model && device.architecture && device.version && device.expected);
  }
  for (const device of matrix) {
    assert.ok(!script.includes(device.model));
    assert.ok(!script.includes(device.architecture));
    assert.ok(!script.includes(device.version));
  }
});

test("network-overlap preflight includes all address records and runs before interface creation or enrollment", () => {
  const script = createScript();
  const scan = script.indexOf(":foreach xlinkAddressId in=[/ip/address/find]");
  const networkCheck = script.indexOf("$xlinkConfiguredNetwork <= $xlinkTunnelBroadcast");
  const interfaceAdd = script.indexOf("/interface/wireguard/add");
  const enrollment = script.indexOf("/tool fetch");

  assert.ok(scan >= 0 && networkCheck > scan);
  assert.ok(interfaceAdd > networkCheck);
  assert.ok(enrollment > networkCheck);
  assert.match(script, /get \$xlinkAddressId address/);
  assert.match(script, /:tostr \$xlinkConfiguredAddressValue/);
  assert.match(script, /:find \$xlinkConfiguredAddress "\/"/);
  assert.match(script, /Preflight failed: an existing IPv4 address could not be parsed reliably/);
  assert.match(script, /Preflight failed: an existing IPv4 prefix could not be parsed/);
  assert.match(script, /:tostr \$xlinkConfiguredPrefix\] != \$xlinkConfiguredPrefixText/);
  assert.match(script, /:local xlinkConfiguredNetwork \(\$xlinkConfiguredIp & \$xlinkConfiguredNetmask\)/);
  assert.doesNotMatch(script, /\/ip\/address\/get \$xlinkAddressId (?:network|netmask)/);
  assert.doesNotMatch(script, /xlinkAddressId in=\[\/ip\/address\/find where/);
  assert.doesNotMatch(script, /\/ip\/address\/(?:set|remove)/);
});

test("prefix-derived preflight detects /16 and /32 overlaps but accepts a separate subnet", () => {
  const script = createScript();
  const masks = generatedPrefixMasks(script);

  assert.equal(masks.length, 33);
  assert.equal(masks[16], "255.255.0.0");
  assert.equal(masks[24], "255.255.255.0");
  assert.equal(masks[32], "255.255.255.255");
  assert.equal(generatedPreflightOverlaps(script, "10.89.0.78/16"), true);
  assert.equal(generatedPreflightOverlaps(script, "10.89.0.2/32"), true);
  assert.equal(generatedPreflightOverlaps(script, "10.90.0.2/24"), false);
});

test("unreadable or malformed address/prefix records abort before interface creation and enrollment", () => {
  const script = createScript();
  const addressScan = script.indexOf(":foreach xlinkAddressId in=[/ip/address/find]");
  const readFailure = script.indexOf("an IPv4 address/prefix entry could not be read");
  const formatFailure = script.indexOf("an IPv4 address entry has no readable address/prefix value");
  const ipFailure = script.indexOf("an existing IPv4 address could not be parsed reliably");
  const prefixFailure = script.indexOf("an existing IPv4 prefix could not be parsed");
  const interfaceAdd = script.indexOf("/interface/wireguard/add");
  const enrollment = script.indexOf("/tool fetch");

  assert.ok(addressScan >= 0);
  assert.ok(readFailure > addressScan && readFailure < interfaceAdd && readFailure < enrollment);
  assert.ok(formatFailure < interfaceAdd && formatFailure < enrollment);
  assert.ok(ipFailure < interfaceAdd && ipFailure < enrollment);
  assert.ok(prefixFailure < interfaceAdd && prefixFailure < enrollment);
});

test("RouterOS script validates response structure, IPv4 values, base64 key, and UDP port before configuration", () => {
  const script = createScript();
  const fetchIndex = script.indexOf("/tool fetch");
  const parseIndex = script.indexOf(":deserialize from=json");
  const validationIndex = script.indexOf(":local xlinkIsIPv4 do=");
  const addressAddIndex = script.indexOf("/ip/address/add");
  const peerAddIndex = script.indexOf("/interface/wireguard/peers/add");

  assert.ok(fetchIndex >= 0 && parseIndex > fetchIndex);
  assert.ok(validationIndex > parseIndex);
  assert.ok(addressAddIndex > validationIndex);
  assert.ok(peerAddIndex > validationIndex);
  assert.match(script, /typeof \$xlinkResult\] != "array"/);
  assert.match(script, /typeof \$xlinkGateway\] != "array"/);
  assert.match(script, /typeof \$xlinkEndpointPort\] != "num"/);
  assert.match(script, /:deserialize from=json value=\$xlinkData options=json\.no-string-conversion/);
  assert.match(script, /typeof \$xlinkTunnelAddress\] != "str"/);
  assert.match(script, /typeof \$xlinkGatewayAddress\] != "str"/);
  assert.match(script, /typeof \$xlinkEndpointAddress\] != "str"/);
  assert.match(script, /xlinkResponseGatewayId != \$xlinkExpectedGatewayId/);
  assert.match(script, /xlinkResponseTunnelCidr != \$xlinkExpectedTunnelCidr/);
  assert.match(script, /assigned router tunnel address is outside the usable XLINK peer subnet or uses a reserved network, broadcast, or gateway address/);
  assert.match(script, /xlinkIsIPv4 \$xlinkTunnelAddress/);
  assert.match(script, /xlinkIsIPv4 \$xlinkGatewayAddress/);
  assert.match(script, /xlinkIsIPv4 \$xlinkEndpointAddress/);
  assert.match(script, /xlinkBase64Alphabet/);
  assert.match(script, /base64 padding bits/);
  assert.match(script, /\$xlinkEndpointPort % 1/);
});

test("RouterOS accepts an HTTP success response only for the expected registered router", () => {
  const script = createScript();
  const completedStatusCheck = script.indexOf('$xlinkFetchStatus != "finished"');
  const httpCodeCheck = script.indexOf("$xlinkHttpCode < 200 || $xlinkHttpCode >= 300");
  const bodyRead = script.indexOf('($xlinkReply->"data")');
  const parse = script.indexOf(":deserialize from=json");
  const routerIdentityCheck = script.indexOf("$xlinkResponseRouterId != $xlinkRouterId");
  const registrationStatusCheck = script.indexOf('$xlinkRegistrationStatus != "registered"');
  const gatewaySettingsRead = script.indexOf('($xlinkResult->"gateway")');

  assert.ok(completedStatusCheck >= 0);
  assert.ok(httpCodeCheck > completedStatusCheck);
  assert.ok(bodyRead > httpCodeCheck);
  assert.ok(parse > bodyRead);
  assert.ok(routerIdentityCheck > parse);
  assert.ok(registrationStatusCheck > routerIdentityCheck);
  assert.ok(gatewaySettingsRead > registrationStatusCheck);
});

test("RouterOS explicitly rejects HTTP error and missing status codes before reading the body", () => {
  const script = createScript();
  const fetchErrorHandler = script.indexOf(":onerror xlinkFetchError,xlinkFetchErrorAttributes in={");
  const errorHttpCodeCheck = script.indexOf('$xlinkFetchErrorCode < 200 || $xlinkFetchErrorCode >= 300');
  const codeGuard = script.indexOf('[:typeof $xlinkHttpCode] != "num" || $xlinkHttpCode < 200 || $xlinkHttpCode >= 300');
  const bodyRead = script.indexOf('($xlinkReply->"data")');

  assert.ok(fetchErrorHandler >= 0);
  assert.ok(errorHttpCodeCheck > fetchErrorHandler);
  assert.ok(codeGuard >= 0);
  assert.ok(bodyRead > codeGuard);
  assert.match(script, /non-2xx or missing HTTP status code/);
  assert.match(script, /XLINK returned HTTP .*response body was not processed/);
});

test("RouterOS rejects malformed JSON before validating gateway settings", () => {
  const script = createScript();
  const deserialize = script.indexOf(":deserialize from=json");
  const parseErrorHandler = script.indexOf("XLINK API response was not valid JSON");
  const gatewayRead = script.indexOf('($xlinkResult->"gateway")');

  assert.ok(deserialize >= 0);
  assert.ok(parseErrorHandler > deserialize);
  assert.ok(gatewayRead > parseErrorHandler);
});

test("RouterOS rejects a mismatched router identity and a non-registered response", () => {
  const script = createScript();

  assert.match(script, /xlinkResponseRouterId != \$xlinkRouterId/);
  assert.match(script, /different router profile/);
  assert.match(script, /xlinkRegistrationStatus != "registered"/);
  assert.match(script, /did not confirm successful router enrollment/);
});

test("RouterOS preflight reuses a single marked interface and refuses interface or address conflicts", () => {
  const script = createScript();
  const interfaceLookup = script.indexOf("find where comment=$xlinkMarker");
  const interfaceCreate = script.indexOf("/interface/wireguard/add");
  const redemption = script.indexOf("/tool fetch");
  const addressScan = script.indexOf("checking every configured IPv4 address");
  const peerConflictCheck = script.indexOf("checking the gateway peer key");
  const addressCreate = script.indexOf("/ip/address/add");
  const peerCreate = script.indexOf("/interface/wireguard/peers/add");

  assert.ok(interfaceLookup >= 0 && interfaceCreate > interfaceLookup);
  assert.ok(addressScan > interfaceLookup && addressScan < interfaceCreate);
  assert.ok(peerConflictCheck > addressScan && peerConflictCheck < interfaceCreate);
  assert.ok(interfaceCreate < redemption);
  assert.ok(addressScan < redemption);
  assert.ok(peerConflictCheck < redemption);
  assert.ok(addressCreate > redemption);
  assert.ok(peerCreate > addressCreate);
  assert.match(script, /xlinkNamedInterfaces\] > 0/);
  assert.match(script, /xlinkOwnedAddressCount > 1/);
  assert.match(script, /get \$xlinkAddressId address/);
  assert.match(script, /xlinkConfiguredPrefix = 32/);
});

test("RouterOS refuses to reuse a disabled XLINK tunnel address", () => {
  const script = createScript();
  const disabledAddressCheck = script.indexOf("/ip/address/get $xlinkFinalAddressId disabled");
  const addressAdd = script.indexOf("/ip/address/add");
  const completedMessage = script.indexOf("XLINK configuration installed");

  assert.ok(disabledAddressCheck >= 0);
  assert.ok(addressAdd > disabledAddressCheck);
  assert.ok(completedMessage > disabledAddressCheck);
  assert.match(script, /different prefix, owner, interface, or disabled state/);
});

test("RouterOS refuses to re-enable a disabled XLINK peer", () => {
  const script = createScript();
  const disabledPeerCheck = script.indexOf("/interface/wireguard/peers/get $xlinkFinalPeerId disabled");
  const peerSet = script.indexOf("/interface/wireguard/peers/set");
  const peerSetCommand = script.slice(peerSet, script.indexOf("\n", peerSet));

  assert.ok(disabledPeerCheck >= 0);
  assert.ok(peerSet > disabledPeerCheck);
  assert.doesNotMatch(peerSetCommand, /disabled=no/);
  assert.match(script, /the XLINK gateway peer is disabled\. Review it manually/);
});

test("RouterOS retries retain XLINK-owned state and do not delete user configuration", () => {
  const script = createScript();

  assert.match(script, /find where comment=\$xlinkMarker/);
  assert.match(script, /xlinkFinalAddressCount = 0/);
  assert.match(script, /\/interface\/wireguard\/peers\/set/);
  assert.doesNotMatch(script, /\/interface\/wireguard\/remove/i);
  assert.doesNotMatch(script, /\/ip\/address\/remove/i);
  assert.doesNotMatch(script, /\/interface\/wireguard\/peers\/remove/i);
});

test("RouterOS configuration rejects invalid API origins, authorization tokens, and router identifiers", () => {
  for (const apiUrl of ["http://api.xlink.test", "https://user:pass@api.xlink.test", "https://api.xlink.test/path"]) {
    assert.throws(
      () => createRouterEnrollmentConfiguration({ apiUrl, routerId, token, gatewaySettings }),
      (error) => error instanceof HttpError && error.status === 503,
    );
  }
  assert.throws(
    () => createRouterEnrollmentConfiguration({ apiUrl: "https://api.xlink.test", routerId: "../other", token, gatewaySettings }),
    (error) => error instanceof HttpError && error.status === 400,
  );
  assert.throws(
    () => createRouterEnrollmentConfiguration({ apiUrl: "https://api.xlink.test", routerId, token: "short", gatewaySettings }),
    /authorization is invalid/,
  );
  assert.throws(
    () => createRouterInstallationScript({
      apiUrl: "https://api.xlink.test",
      routerId,
      authorization: "short",
      temporaryFileName: "xlink-install-0123456789abcdef.rsc",
    }),
    /authorization is invalid/,
  );
  assert.throws(
    () => createRouterInstallationScript({
      apiUrl: "https://api.xlink.test",
      routerId,
      authorization: token,
      temporaryFileName: "../router.rsc",
    }),
    /temporary filename is invalid/,
  );
});

test("gateway settings require a valid tunnel network, gateway address, endpoint, and public key", () => {
  const valid = gatewaySettings;
  assert.equal(validateRouterInstallationGatewaySettings(valid), valid);
  assert.throws(
    () => validateRouterInstallationGatewaySettings({ ...valid, endpointAddress: "not-an-ip" }),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.throws(
    () => validateRouterInstallationGatewaySettings({ ...valid, endpointPort: 70000 }),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.throws(
    () => validateRouterInstallationGatewaySettings({ ...valid, endpointPort: "51820" }),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.throws(
    () => validateRouterInstallationGatewaySettings({ ...valid, endpointPort: 51820.5 }),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.throws(
    () => validateRouterInstallationGatewaySettings({ ...valid, endpointPort: 0 }),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.throws(
    () => validateRouterInstallationGatewaySettings({ ...valid, gatewayTunnelAddress: "not-an-ip" }),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.throws(
    () => validateRouterInstallationGatewaySettings({ ...valid, tunnelCidr: "not-a-cidr" }),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.throws(
    () => validateRouterInstallationGatewaySettings({ ...valid, gatewayTunnelAddress: "192.168.10.1" }),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.throws(
    () => validateRouterInstallationGatewaySettings({ ...valid, publicKey: "invalid" }),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.throws(
    () => validateRouterInstallationGatewaySettings({
      ...valid,
      publicKey: `${valid.publicKey.slice(0, -2)}B=`,
    }),
    (error) => error instanceof HttpError && error.status === 503,
  );
});
