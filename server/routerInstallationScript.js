import { isIP } from "node:net";
import { HttpError } from "./errors.js";
import { isUsableGatewayPeerAddress, parseIpv4Cidr } from "./gatewayNetwork.js";

const routerIdPattern = /^[a-f\d]{24}$/i;
const enrollmentTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const publicKeyPattern = /^[A-Za-z0-9+/]{43}=$/;
const gatewayIdPattern = /^[A-Za-z0-9_-]{1,100}$/;

function isPublicKey(value) {
  return typeof value === "string" &&
    publicKeyPattern.test(value) &&
    Buffer.from(value, "base64").toString("base64") === value;
}

function ipv4MaskForPrefix(prefix) {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return [
    (mask >>> 24) & 255,
    (mask >>> 16) & 255,
    (mask >>> 8) & 255,
    mask & 255,
  ].join(".");
}

export function createRouterEnrollmentConfiguration({ apiUrl, routerId, token, gatewaySettings }) {
  if (typeof apiUrl !== "string") {
    throw new HttpError(503, "The public API URL is not configured for router installation.");
  }
  let parsedApiUrl;
  try {
    parsedApiUrl = new URL(apiUrl);
  } catch {
    throw new HttpError(503, "The public API URL is invalid for router installation.");
  }
  if (
    parsedApiUrl.protocol !== "https:" ||
    parsedApiUrl.username ||
    parsedApiUrl.password ||
    parsedApiUrl.pathname !== "/" ||
    parsedApiUrl.search ||
    parsedApiUrl.hash
  ) {
    throw new HttpError(503, "The public API URL must be an HTTPS origin.");
  }
  if (!routerIdPattern.test(routerId ?? "")) {
    throw new HttpError(400, "Invalid router identifier.");
  }
  if (!enrollmentTokenPattern.test(token ?? "")) {
    throw new Error("Router installation authorization is invalid.");
  }
  const validatedGatewaySettings = validateRouterInstallationGatewaySettings(gatewaySettings);
  const tunnelNetwork = parseIpv4Cidr(validatedGatewaySettings.tunnelCidr);
  const redeemUrl = `${parsedApiUrl.origin}/api/router-enrollment/redeem`;
  const ipv4PrefixMasks = Array.from({ length: 33 }, (_, prefix) =>
    `"${ipv4MaskForPrefix(prefix)}"`,
  ).join(";");

  return String.raw`{
# XLINK MikroTik RouterOS 7.x WireGuard installation
# Personalized XLINK configuration imported by the one-command bootstrap.
# The private key is generated and retained by RouterOS.
# No atomic lock is used; run one copy at a time (resource checks are not atomic).
:local xlinkRouterId "${routerId.toLowerCase()}"
:local xlinkMarker "xlink:${routerId.toLowerCase()}"
:local xlinkReservedInterfaceName "xlink-wg"
:local xlinkExpectedGatewayId "${validatedGatewaySettings.gatewayId}"
:local xlinkExpectedGatewayPublicKey "${validatedGatewaySettings.publicKey}"
:local xlinkExpectedGatewayAddress "${validatedGatewaySettings.gatewayTunnelAddress}"
:local xlinkExpectedEndpointAddress "${validatedGatewaySettings.endpointAddress}"
:local xlinkExpectedEndpointPort ${validatedGatewaySettings.endpointPort}
:local xlinkExpectedTunnelCidr "${validatedGatewaySettings.tunnelCidr}"
:local xlinkTunnelNetwork [:toip "${tunnelNetwork.networkAddress}"]
:local xlinkTunnelBroadcast [:toip "${tunnelNetwork.broadcastAddress}"]
:local xlinkIpv4PrefixMasks {${ipv4PrefixMasks}}

:put "XLINK compatibility preflight: identifying this MikroTik device."
:local xlinkRouterOSVersion [/system/resource/get version]
:local xlinkBoardName [/system/resource/get board-name]
:local xlinkArchitecture [/system/resource/get architecture-name]
:if ([:typeof $xlinkRouterOSVersion] != "str" || [:typeof $xlinkBoardName] != "str" || [:typeof $xlinkArchitecture] != "str" || [:len $xlinkBoardName] = 0 || [:len $xlinkArchitecture] = 0) do={
  :error "Compatibility check failed: RouterOS version, board model, or architecture could not be detected."
}
:put ("Detected board=" . $xlinkBoardName . ", architecture=" . $xlinkArchitecture . ", RouterOS=" . $xlinkRouterOSVersion)
:if ([:pick $xlinkRouterOSVersion 0 2] != "7.") do={
  :error ("Unsupported RouterOS version " . $xlinkRouterOSVersion . ". XLINK requires RouterOS 7.x with WireGuard support.")
}
:local xlinkWireGuardInterfaces
:local xlinkWireGuardPeers
:onerror xlinkWireGuardFeatureError in={
  :set xlinkWireGuardInterfaces [/interface/wireguard/find]
  :set xlinkWireGuardPeers [/interface/wireguard/peers/find]
} do={
  :error "Compatibility check failed: this device does not expose the RouterOS WireGuard interface and peer commands."
}
:if ([:typeof $xlinkWireGuardInterfaces] != "array" || [:typeof $xlinkWireGuardPeers] != "array") do={
  :error "Compatibility check failed: RouterOS WireGuard functionality is unavailable."
}

:put "XLINK preflight: checking XLINK ownership and reserved interface name."
:local xlinkOwnedInterfaces [/interface/wireguard/find where comment=$xlinkMarker]
:local xlinkNamedInterfaces [/interface/wireguard/find where name=$xlinkReservedInterfaceName]
:if ([:len $xlinkOwnedInterfaces] > 1) do={
  :error "Preflight failed: multiple WireGuard interfaces have this XLINK profile marker. Resolve them manually."
}
:if ([:len $xlinkNamedInterfaces] > 1) do={
  :error "Preflight failed: the reserved interface name xlink-wg is ambiguous."
}
:local xlinkInterfaceExists false
:local xlinkInterfaceId
:local xlinkInterfaceName
:if ([:len $xlinkOwnedInterfaces] = 1) do={
  :set xlinkInterfaceId [:pick $xlinkOwnedInterfaces 0]
  :set xlinkInterfaceName [/interface/wireguard/get $xlinkInterfaceId name]
  :set xlinkInterfaceExists true
  :if ([:len $xlinkNamedInterfaces] = 1 && [:pick $xlinkNamedInterfaces 0] != $xlinkInterfaceId) do={
    :error "Preflight failed: xlink-wg is used by a different, unowned interface."
  }
  :if ([/interface/wireguard/get $xlinkInterfaceId disabled] = true) do={
    :error ("Preflight failed: XLINK-owned interface " . $xlinkInterfaceName . " is disabled. Inspect it manually.")
  }
} else={
  :if ([:len $xlinkNamedInterfaces] > 0) do={
    :error "Preflight failed: xlink-wg exists without this profile's XLINK ownership marker."
  }
}

:put "XLINK preflight: checking every configured IPv4 address against the gateway tunnel subnet."
:local xlinkOwnedAddressCount 0
:foreach xlinkAddressId in=[/ip/address/find] do={
  :local xlinkAddressReadFailed false
  :local xlinkConfiguredAddressValue
  :onerror xlinkAddressReadError in={
    :set xlinkConfiguredAddressValue [/ip/address/get $xlinkAddressId address]
  } do={
    :set xlinkAddressReadFailed true
  }
  :if ($xlinkAddressReadFailed = true) do={
    :error "Preflight failed: an IPv4 address/prefix entry could not be read (possibly invalid). Inspect all address entries manually."
  }
  :local xlinkConfiguredAddress [:tostr $xlinkConfiguredAddressValue]
  :local xlinkConfiguredSlash [:find $xlinkConfiguredAddress "/"]
  :if ([:typeof $xlinkConfiguredSlash] != "num" || $xlinkConfiguredSlash = 0 || $xlinkConfiguredSlash >= ([:len $xlinkConfiguredAddress] - 1)) do={
    :error "Preflight failed: an IPv4 address entry has no readable address/prefix value. Inspect all address entries manually."
  }
  :local xlinkConfiguredIpText [:pick $xlinkConfiguredAddress 0 $xlinkConfiguredSlash]
  :local xlinkConfiguredPrefixText [:pick $xlinkConfiguredAddress ($xlinkConfiguredSlash + 1) [:len $xlinkConfiguredAddress]]
  :local xlinkConfiguredIp
  :local xlinkIpParseFailed false
  :onerror xlinkIpParseError in={
    :set xlinkConfiguredIp [:toip $xlinkConfiguredIpText]
  } do={
    :set xlinkIpParseFailed true
  }
  :if ($xlinkIpParseFailed = true || [:typeof $xlinkConfiguredIp] != "ip" || [:tostr $xlinkConfiguredIp] != $xlinkConfiguredIpText) do={
    :error "Preflight failed: an existing IPv4 address could not be parsed reliably. Inspect all address entries manually."
  }
  :local xlinkConfiguredPrefix
  :local xlinkPrefixParseFailed false
  :onerror xlinkPrefixParseError in={
    :set xlinkConfiguredPrefix [:tonum $xlinkConfiguredPrefixText]
  } do={
    :set xlinkPrefixParseFailed true
  }
  :if ($xlinkPrefixParseFailed = true || [:typeof $xlinkConfiguredPrefix] != "num" || [:tostr $xlinkConfiguredPrefix] != $xlinkConfiguredPrefixText || $xlinkConfiguredPrefix < 0 || $xlinkConfiguredPrefix > 32 || ($xlinkConfiguredPrefix % 1) != 0) do={
    :error "Preflight failed: an existing IPv4 prefix could not be parsed as a whole number from 0 through 32. Inspect all address entries manually."
  }
  :local xlinkConfiguredNetmask [:toip [:pick $xlinkIpv4PrefixMasks $xlinkConfiguredPrefix]]
  :local xlinkConfiguredNetwork ($xlinkConfiguredIp & $xlinkConfiguredNetmask)
  :local xlinkConfiguredBroadcast ($xlinkConfiguredNetwork | (~$xlinkConfiguredNetmask))
  :if ($xlinkConfiguredNetwork <= $xlinkTunnelBroadcast && $xlinkConfiguredBroadcast >= $xlinkTunnelNetwork) do={
    :local xlinkOwnedHostAssignment false
    :if ($xlinkInterfaceExists = true && $xlinkConfiguredPrefix = 32 && [/ip/address/get $xlinkAddressId interface] = $xlinkInterfaceName && [/ip/address/get $xlinkAddressId comment] = $xlinkMarker) do={
      :set xlinkOwnedHostAssignment true
      :set xlinkOwnedAddressCount ($xlinkOwnedAddressCount + 1)
    }
    :if ($xlinkOwnedHostAssignment != true) do={
      :error ("Preflight failed: configured address " . $xlinkConfiguredAddress . " overlaps the XLINK tunnel subnet " . $xlinkExpectedTunnelCidr . ". Resolve the conflict without deleting unrelated configuration.")
    }
  }
}
:if ($xlinkOwnedAddressCount > 1) do={
  :error "Preflight failed: multiple XLINK-marked tunnel addresses exist on the owned interface. Resolve them manually."
}

:put "XLINK preflight: checking the gateway peer key without changing existing peers."
:local xlinkOwnedPeers [/interface/wireguard/peers/find where comment=$xlinkMarker]
:if ([:len $xlinkOwnedPeers] > 1) do={
  :error "Preflight failed: multiple peers have this XLINK profile marker. Resolve them manually."
}
:if ([:len $xlinkOwnedPeers] = 1) do={
  :local xlinkExistingPeer [:pick $xlinkOwnedPeers 0]
  :if ($xlinkInterfaceExists != true || [/interface/wireguard/peers/get $xlinkExistingPeer interface] != $xlinkInterfaceName || [/interface/wireguard/peers/get $xlinkExistingPeer public-key] != $xlinkExpectedGatewayPublicKey) do={
    :error "Preflight failed: the marked XLINK peer does not match the owned interface and configured gateway key."
  }
  :if ([/interface/wireguard/peers/get $xlinkExistingPeer disabled] = true) do={
    :error "Preflight failed: the XLINK gateway peer is disabled. Review it manually before retrying."
  }
} else={
  :local xlinkConflictingGatewayPeers [/interface/wireguard/peers/find where public-key=$xlinkExpectedGatewayPublicKey]
  :if ([:len $xlinkConflictingGatewayPeers] > 0) do={
    :error "Preflight failed: the configured XLINK gateway key already belongs to an unowned peer. No peer was changed."
  }
}

:put "XLINK preflight passed. Preparing the XLINK interface and local router identity."
:if ($xlinkInterfaceExists != true) do={
  /interface/wireguard/add name=$xlinkReservedInterfaceName comment=$xlinkMarker
  :set xlinkOwnedInterfaces [/interface/wireguard/find where comment=$xlinkMarker]
  :if ([:len $xlinkOwnedInterfaces] != 1) do={
    :error "Stage 1: the XLINK interface could not be uniquely identified after creation. Inspect the router before retrying."
  }
  :set xlinkInterfaceId [:pick $xlinkOwnedInterfaces 0]
  :set xlinkInterfaceName [/interface/wireguard/get $xlinkInterfaceId name]
}
:local xlinkDevicePublicKey [/interface/wireguard/get $xlinkInterfaceId public-key]
:if ([:typeof $xlinkDevicePublicKey] != "str" || [:len $xlinkDevicePublicKey] != 44) do={
  :error "Stage 1: RouterOS did not provide a valid public key for the XLINK-owned interface."
}

:put "Stage 2: redeeming the short-lived authorization over verified HTTPS."
:local xlinkReply
:onerror xlinkFetchError,xlinkFetchErrorAttributes in={
  :set xlinkReply [/tool fetch url="${redeemUrl}" http-method=post http-header-field="Content-Type: application/json" http-data=("{\"token\":\"${token}\",\"devicePublicKey\":\"" . $xlinkDevicePublicKey . "\"}") check-certificate=yes output=user as-value]
} do={
  :local xlinkFetchErrorCode
  :if ([:typeof $xlinkFetchErrorAttributes] = "array") do={
    :set xlinkFetchErrorCode ($xlinkFetchErrorAttributes->"code")
  }
  :if ([:typeof $xlinkFetchErrorCode] = "num" && ($xlinkFetchErrorCode < 200 || $xlinkFetchErrorCode >= 300)) do={
    :error ("Stage 2: XLINK returned HTTP " . $xlinkFetchErrorCode . ". The response body was not processed; check Router Profiles before retrying.")
  }
  :error "Stage 2: the XLINK API request failed. The local interface and key were kept; the backend may have processed enrollment before the response was lost."
}
:if ([:typeof $xlinkReply] != "array") do={
  :error "Stage 2: RouterOS returned an unexpected fetch result."
}
:local xlinkFetchStatus ($xlinkReply->"status")
:local xlinkHttpCode ($xlinkReply->"code")
:if ([:typeof $xlinkFetchStatus] != "str" || $xlinkFetchStatus != "finished") do={
  :error "Stage 2: the RouterOS fetch operation did not finish successfully."
}
:if ([:typeof $xlinkHttpCode] != "num" || $xlinkHttpCode < 200 || $xlinkHttpCode >= 300) do={
  :error "Stage 2: XLINK returned a non-2xx or missing HTTP status code. The response body was not processed."
}
:local xlinkData ($xlinkReply->"data")
:if ([:typeof $xlinkData] != "str" || [:len $xlinkData] = 0) do={
  :error "Stage 3: the XLINK API response contained no JSON data."
}
:put "Stage 3: validating the XLINK registration response."
:local xlinkResult
:onerror xlinkJsonError in={
  :set xlinkResult [:deserialize from=json value=$xlinkData options=json.no-string-conversion]
} do={
  :error "Stage 3: the XLINK API response was not valid JSON."
}
:if ([:typeof $xlinkResult] != "array") do={
  :error "Stage 3: the XLINK API response has an unexpected structure."
}
:local xlinkResponseRouterId ($xlinkResult->"routerId")
:local xlinkRegistrationStatus ($xlinkResult->"registrationStatus")
:if ([:typeof $xlinkResponseRouterId] != "str" || $xlinkResponseRouterId != $xlinkRouterId) do={
  :error "Stage 3: the XLINK response is for a different router profile."
}
:if ([:typeof $xlinkRegistrationStatus] != "str" || $xlinkRegistrationStatus != "registered") do={
  :error "Stage 3: XLINK did not confirm successful router enrollment."
}
:local xlinkGateway ($xlinkResult->"gateway")
:if ([:typeof $xlinkGateway] != "array") do={
  :error "Stage 3: the XLINK API response is missing its gateway settings object."
}
:local xlinkResponseGatewayId ($xlinkGateway->"gatewayId")
:local xlinkResponseTunnelCidr ($xlinkGateway->"tunnelCidr")
:local xlinkTunnelAddress ($xlinkGateway->"tunnelAddress")
:local xlinkGatewayPublicKey ($xlinkGateway->"publicKey")
:local xlinkGatewayAddress ($xlinkGateway->"gatewayTunnelAddress")
:local xlinkEndpointAddress ($xlinkGateway->"endpointAddress")
:local xlinkEndpointPort ($xlinkGateway->"endpointPort")
:if ([:typeof $xlinkResponseGatewayId] != "str" || $xlinkResponseGatewayId != $xlinkExpectedGatewayId || [:typeof $xlinkResponseTunnelCidr] != "str" || $xlinkResponseTunnelCidr != $xlinkExpectedTunnelCidr || [:typeof $xlinkTunnelAddress] != "str" || [:typeof $xlinkGatewayPublicKey] != "str" || [:typeof $xlinkGatewayAddress] != "str" || [:typeof $xlinkEndpointAddress] != "str" || [:typeof $xlinkEndpointPort] != "num") do={
  :error "Stage 3: required gateway response fields are missing, malformed, or bound to a different gateway."
}
:if ($xlinkGatewayPublicKey != $xlinkExpectedGatewayPublicKey || $xlinkGatewayAddress != $xlinkExpectedGatewayAddress || $xlinkEndpointAddress != $xlinkExpectedEndpointAddress || $xlinkEndpointPort != $xlinkExpectedEndpointPort) do={
  :error "Stage 3: the gateway settings changed after this script was generated. Generate a fresh script before retrying."
}

:local xlinkIsIPv4 do={
  :local input $1
  :if ([:typeof $input] != "str") do={ :return false }
  :local parsedAddress
  :local conversionFailed false
  :onerror conversionError in={
    :set parsedAddress [:toip $input]
  } do={
    :set conversionFailed true
  }
  :if ($conversionFailed) do={ :return false }
  :return ([:typeof $parsedAddress] = "ip" && [:tostr $parsedAddress] = $input)
}
:if ([$xlinkIsIPv4 $xlinkTunnelAddress] != true || [$xlinkIsIPv4 $xlinkGatewayAddress] != true || [$xlinkIsIPv4 $xlinkEndpointAddress] != true) do={
  :error "Stage 3: tunnel, gateway, and endpoint values must be valid IPv4 addresses."
}
:local xlinkAssignedTunnelIp [:toip $xlinkTunnelAddress]
:if ($xlinkAssignedTunnelIp <= $xlinkTunnelNetwork || $xlinkAssignedTunnelIp >= $xlinkTunnelBroadcast || $xlinkTunnelAddress = $xlinkExpectedGatewayAddress) do={
  :error "Stage 3: the assigned router tunnel address is outside the usable XLINK peer subnet or uses a reserved network, broadcast, or gateway address."
}
:if ([:len $xlinkGatewayPublicKey] != 44 || [:pick $xlinkGatewayPublicKey 43 44] != "=") do={
  :error "Stage 3: the XLINK gateway public key is not a padded 32-byte base64 key."
}
:local xlinkBase64Alphabet "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
:for xlinkKeyIndex from=0 to=42 do={
  :if ([:find $xlinkBase64Alphabet [:pick $xlinkGatewayPublicKey $xlinkKeyIndex ($xlinkKeyIndex + 1)]] = nil) do={
    :error "Stage 3: the XLINK gateway public key contains invalid base64 characters."
  }
}
:if ([:find "AQgw" [:pick $xlinkGatewayPublicKey 42 43]] = nil) do={
  :error "Stage 3: the XLINK gateway public key has invalid base64 padding bits."
}
:if ($xlinkEndpointPort < 1 || $xlinkEndpointPort > 65535 || ($xlinkEndpointPort % 1) != 0) do={
  :error "Stage 3: the XLINK endpoint port must be an integer from 1 through 65535."
}

:put "Stage 4: confirming the assigned /32 does not conflict with existing addresses."
:local xlinkAddress ($xlinkTunnelAddress . "/32")
:local xlinkFinalAddressCount 0
:foreach xlinkFinalAddressId in=[/ip/address/find] do={
  :local xlinkFinalAddress [/ip/address/get $xlinkFinalAddressId address]
  :local xlinkFinalSlash [:find $xlinkFinalAddress "/"]
  :if ([:typeof $xlinkFinalSlash] = "num" && [:pick $xlinkFinalAddress 0 $xlinkFinalSlash] = $xlinkTunnelAddress) do={
    :if ($xlinkFinalAddress != $xlinkAddress || [/ip/address/get $xlinkFinalAddressId interface] != $xlinkInterfaceName || [/ip/address/get $xlinkFinalAddressId comment] != $xlinkMarker || [/ip/address/get $xlinkFinalAddressId disabled] = true) do={
      :error "Stage 4: the assigned tunnel IP already exists with a different prefix, owner, interface, or disabled state."
    }
    :set xlinkFinalAddressCount ($xlinkFinalAddressCount + 1)
  }
  :if ([:typeof $xlinkFinalSlash] = "num" && [/ip/address/get $xlinkFinalAddressId comment] = $xlinkMarker && [/ip/address/get $xlinkFinalAddressId interface] = $xlinkInterfaceName && [:pick $xlinkFinalAddress ($xlinkFinalSlash + 1) [:len $xlinkFinalAddress]] = "32" && [:pick $xlinkFinalAddress 0 $xlinkFinalSlash] != $xlinkTunnelAddress) do={
    :error "Stage 4: an XLINK-marked address has a different assigned tunnel IP. Inspect the registration and router before retrying."
  }
}
:if ($xlinkFinalAddressCount > 1) do={
  :error "Stage 4: the assigned XLINK tunnel address is configured more than once."
}

:put "Stage 5: applying only the XLINK address and gateway peer."
:if ($xlinkFinalAddressCount = 0) do={
  /ip/address/add address=$xlinkAddress interface=$xlinkInterfaceName comment=$xlinkMarker
}
:local xlinkFinalPeers [/interface/wireguard/peers/find where comment=$xlinkMarker]
:if ([:len $xlinkFinalPeers] = 0) do={
  /interface/wireguard/peers/add interface=$xlinkInterfaceName public-key=$xlinkGatewayPublicKey endpoint-address=$xlinkEndpointAddress endpoint-port=$xlinkEndpointPort allowed-address=($xlinkGatewayAddress . "/32") persistent-keepalive=25s comment=$xlinkMarker
  :set xlinkFinalPeers [/interface/wireguard/peers/find where comment=$xlinkMarker]
  :if ([:len $xlinkFinalPeers] != 1) do={
    :error "Stage 5: the XLINK peer could not be uniquely identified after creation. Inspect the router before retrying."
  }
}
:local xlinkFinalPeerId [:pick $xlinkFinalPeers 0]
:if ([/interface/wireguard/peers/get $xlinkFinalPeerId disabled] = true) do={
  :error "Stage 5: the XLINK gateway peer is disabled. Review it manually before retrying."
}
:if ([/interface/wireguard/peers/get $xlinkFinalPeerId interface] != $xlinkInterfaceName || [/interface/wireguard/peers/get $xlinkFinalPeerId public-key] != $xlinkGatewayPublicKey) do={
  :error "Stage 5: the XLINK peer does not match the owned interface and gateway key."
}
/interface/wireguard/peers/set $xlinkFinalPeerId endpoint-address=$xlinkEndpointAddress endpoint-port=$xlinkEndpointPort allowed-address=($xlinkGatewayAddress . "/32") persistent-keepalive=25s

:put ("XLINK configuration installed for router " . $xlinkRouterId . ". Assigned tunnel address: " . $xlinkAddress)
:put "Waiting for a verified WireGuard handshake. XLINK will not report a connection until the gateway confirms it."
:put "Router management connectivity is reported separately from the WireGuard tunnel."
}
`;
}

export function createRouterInstallationScript({
  apiUrl,
  routerId,
  authorization,
  temporaryFileName,
}) {
  if (typeof apiUrl !== "string") {
    throw new HttpError(503, "The public API URL is not configured for router installation.");
  }
  let parsedApiUrl;
  try {
    parsedApiUrl = new URL(apiUrl);
  } catch {
    throw new HttpError(503, "The public API URL is invalid for router installation.");
  }
  if (
    parsedApiUrl.protocol !== "https:" ||
    parsedApiUrl.username ||
    parsedApiUrl.password ||
    parsedApiUrl.pathname !== "/" ||
    parsedApiUrl.search ||
    parsedApiUrl.hash
  ) {
    throw new HttpError(503, "The public API URL must be an HTTPS origin.");
  }
  if (!routerIdPattern.test(routerId ?? "")) {
    throw new HttpError(400, "Invalid router identifier.");
  }
  if (!enrollmentTokenPattern.test(authorization ?? "")) {
    throw new Error("Router installation authorization is invalid.");
  }
  if (!/^xlink-install-[a-f0-9]{16}\.rsc$/.test(temporaryFileName ?? "")) {
    throw new Error("Router installation temporary filename is invalid.");
  }

  const healthUrl = `${parsedApiUrl.origin}/api/health`;
  const configurationUrl = `${parsedApiUrl.origin}/api/router-installation/${routerId.toLowerCase()}/config`;
  return String.raw`{
# XLINK MikroTik one-command installation
# Connect to a trusted local management session and paste this complete command.
:local xlinkRouterId "${routerId.toLowerCase()}"
:local xlinkInstallFile "${temporaryFileName}"
:local xlinkInternetReady false
:local xlinkActiveRouteSeen false
:local xlinkHealthLastCode

:local xlinkExistingInstallFiles [/file/find where name=$xlinkInstallFile]
:if ([:len $xlinkExistingInstallFiles] > 0) do={
  :error "XLINK: the generated temporary filename already exists. It was not overwritten, removed, or imported. Generate a fresh command to retry safely."
}

:put "XLINK: waiting for an active default route and certificate-validated HTTPS API health (up to 30 attempts)."
:for xlinkAttempt from=1 to=30 do={
  :local xlinkDefaultRoutes [/ip/route/find where dst-address=0.0.0.0/0 && active]
  :if ([:len $xlinkDefaultRoutes] > 0) do={
    :set xlinkActiveRouteSeen true
    :local xlinkHealthResult
    :local xlinkHealthFailed false
    :onerror xlinkHealthError,xlinkHealthErrorAttributes in={
      :set xlinkHealthResult [/tool fetch url="${healthUrl}" check-certificate=yes output=none as-value]
    } do={
      :set xlinkHealthFailed true
      :if ([:typeof $xlinkHealthErrorAttributes] = "array") do={
        :set xlinkHealthLastCode ($xlinkHealthErrorAttributes->"code")
      }
    }
    :if ($xlinkHealthFailed != true && [:typeof $xlinkHealthResult] = "array") do={
      :local xlinkHealthStatus ($xlinkHealthResult->"status")
      :local xlinkHealthCode ($xlinkHealthResult->"code")
      :if ([:typeof $xlinkHealthStatus] = "str" && $xlinkHealthStatus = "finished" && [:typeof $xlinkHealthCode] = "num" && $xlinkHealthCode >= 200 && $xlinkHealthCode < 300) do={
        :set xlinkInternetReady true
        :break
      }
      :if ([:typeof $xlinkHealthCode] = "num") do={
        :set xlinkHealthLastCode $xlinkHealthCode
      }
    }
  }
  :if ($xlinkInternetReady != true && $xlinkAttempt < 30) do={ :delay 1s }
}
:if ($xlinkInternetReady != true) do={
  :if ($xlinkActiveRouteSeen != true) do={
    :error "XLINK: no active IPv4 default route was detected after 30 attempts. WAN configuration was not changed."
  }
  :if ([:typeof $xlinkHealthLastCode] = "num") do={
    :error ("XLINK: certificate-validated HTTPS health checks failed after 30 attempts; the last HTTP status was " . $xlinkHealthLastCode . ". Check DNS, router time, trusted CA certificates, and API availability. WAN configuration was not changed.")
  }
  :error "XLINK: certificate-validated HTTPS health checks failed after 30 attempts. Check DNS, router time, trusted CA certificates, and API availability. WAN configuration was not changed."
}

:put "XLINK: downloading this router's personalized configuration over certificate-validated HTTPS."
:local xlinkDownloadResult
:onerror xlinkDownloadError,xlinkDownloadErrorAttributes in={
  :set xlinkDownloadResult [/tool fetch url="${configurationUrl}" http-method=get http-header-field="Authorization: Bearer ${authorization}" check-certificate=yes dst-path=$xlinkInstallFile output=file as-value]
} do={
  :local xlinkDownloadErrorCode
  :if ([:typeof $xlinkDownloadErrorAttributes] = "array") do={
    :set xlinkDownloadErrorCode ($xlinkDownloadErrorAttributes->"code")
  }
  :if ([:typeof $xlinkDownloadErrorCode] = "num" && ($xlinkDownloadErrorCode < 200 || $xlinkDownloadErrorCode >= 300)) do={
    :error ("XLINK: configuration download failed with HTTP " . $xlinkDownloadErrorCode . ". No file was imported; generate a fresh command before retrying.")
  }
  :error "XLINK: HTTPS configuration download failed. No file was imported; generate a fresh command before retrying. Check router time, trusted CA certificates, and internet access."
}
:if ([:typeof $xlinkDownloadResult] != "array") do={
  :error "XLINK: the download returned an unexpected result. No file was imported."
}
:local xlinkDownloadStatus ($xlinkDownloadResult->"status")
:local xlinkDownloadCode ($xlinkDownloadResult->"code")
:if ([:typeof $xlinkDownloadStatus] != "str" || $xlinkDownloadStatus != "finished") do={
  :error "XLINK: configuration download did not finish. No file was imported; generate a fresh command before retrying."
}
:if ([:typeof $xlinkDownloadCode] != "num" || $xlinkDownloadCode < 200 || $xlinkDownloadCode >= 300) do={
  :error "XLINK: configuration download returned a non-success or missing HTTP status. No file was imported; generate a fresh command before retrying."
}
:local xlinkDownloadedFiles [/file/find where name=$xlinkInstallFile]
:if ([:len $xlinkDownloadedFiles] != 1) do={
  :error "XLINK: the successful download did not create exactly one expected temporary file. No file was imported."
}
:local xlinkDownloadedFileSize [/file/get [:pick $xlinkDownloadedFiles 0] size]
:if ([:typeof $xlinkDownloadedFileSize] != "num" || $xlinkDownloadedFileSize <= 0) do={
  :error "XLINK: the downloaded configuration file is empty or unreadable. No file was imported."
}

:put "XLINK: importing the personalized configuration. Existing router configuration is preserved."
:onerror xlinkImportError in={
  /import file-name=$xlinkInstallFile
} do={
  :error ("XLINK: configuration import failed: " . $xlinkImportError . ". The temporary file was kept for recovery.")
}
:local xlinkImportedFiles [/file/find where name=$xlinkInstallFile]
:if ([:len $xlinkImportedFiles] != 1) do={
  :error "XLINK: import returned but the owned temporary file could not be uniquely identified; it was not removed."
}
/file/remove [:pick $xlinkImportedFiles 0]
:put ("XLINK: installation command completed for router " . $xlinkRouterId . ".")
:put "Enrollment, WireGuard handshake, and management connectivity are shown separately in XLINK Admin."
}
`;
}

export function validateRouterInstallationGatewaySettings(settings) {
  const tunnel = settings && parseIpv4Cidr(settings.tunnelCidr);
  if (
    !settings ||
    !gatewayIdPattern.test(settings.gatewayId ?? "") ||
    !tunnel ||
    !isUsableGatewayPeerAddress(settings.gatewayTunnelAddress, settings.tunnelCidr, tunnel.networkAddress) ||
    isIP(settings.endpointAddress) !== 4 ||
    !Number.isSafeInteger(settings.endpointPort) ||
    settings.endpointPort < 1 ||
    settings.endpointPort > 65535 ||
    !isPublicKey(settings.publicKey)
  ) {
    throw new HttpError(503, "Router installation gateway settings are incomplete or invalid.");
  }
  return settings;
}

const apiUsernamePattern = /^[a-z][a-z0-9._-]{2,31}$/;

/**
 * Generates a fresh XLINK-only MikroTik RouterOS 7.25.2 onboarding script
 * (zero dependency on legacy SityLink configuration).
 *
 * Stages:
 * 1. Preflight (RouterOS 7.x, board/arch, WireGuard commands, clock check)
 * 2. Local WireGuard interface (xlink-wg; private key stays on RouterOS)
 * 3. One-time HTTPS enrollment redeem (/api/router-enrollment/redeem)
 * 4. Strict response validation + /32 tunnel address + VPS peer (keepalive=25s)
 * 5. Management API bootstrap (least-privilege xlink-api-group + user,
 *    www-ssl:8443 restricted to <gatewayTunnelAddress>/32, scoped firewall
 *    input rule on in-interface=xlink-wg)
 * 6. One-time bootstrap self-verification callback (/api/router-enrollment/verify)
 *    — reports bootstrap readiness only; NEVER marks router online/manageable.
 */
export function createFreshXlinkRouterConfiguration({
  apiUrl,
  routerId,
  token,
  verificationToken,
  gatewaySettings,
  apiPort = 8443,
  apiUsername = "xlink-api",
  apiPassword,
  apiCertificateName = "xlink-router-tls",
  setupProfile = null,
}) {
  if (typeof apiUrl !== "string") {
    throw new HttpError(503, "The public API URL is not configured for router installation.");
  }
  let parsedApiUrl;
  try {
    parsedApiUrl = new URL(apiUrl);
  } catch {
    throw new HttpError(503, "The public API URL is invalid for router installation.");
  }
  if (
    parsedApiUrl.protocol !== "https:" ||
    parsedApiUrl.username ||
    parsedApiUrl.password ||
    parsedApiUrl.pathname !== "/" ||
    parsedApiUrl.search ||
    parsedApiUrl.hash
  ) {
    throw new HttpError(503, "The public API URL must be an HTTPS origin.");
  }
  if (!routerIdPattern.test(routerId ?? "")) {
    throw new HttpError(400, "Invalid router identifier.");
  }
  if (!enrollmentTokenPattern.test(token ?? "")) {
    throw new Error("Router installation authorization is invalid.");
  }
  if (!enrollmentTokenPattern.test(verificationToken ?? "")) {
    throw new Error("Router bootstrap verification token is invalid.");
  }
  if (!apiUsernamePattern.test(apiUsername ?? "")) {
    throw new HttpError(400, "RouterOS API username is invalid.");
  }
  if (typeof apiPassword !== "string" || apiPassword.length < 16 || apiPassword.length > 64 || /["\\$\r\n]/.test(apiPassword)) {
    throw new Error("RouterOS API bootstrap password is invalid.");
  }
  if (!Number.isSafeInteger(apiPort) || apiPort < 1 || apiPort > 65535) {
    throw new HttpError(400, "RouterOS API port must be between 1 and 65535.");
  }
  if (!/^[A-Za-z0-9._-]{3,64}$/.test(apiCertificateName)) {
    throw new HttpError(400, "RouterOS TLS certificate name is invalid.");
  }

  const validatedGateway = validateRouterInstallationGatewaySettings(gatewaySettings);
  const tunnelNetwork = parseIpv4Cidr(validatedGateway.tunnelCidr);
  const normalizedId = routerId.toLowerCase();
  const redeemUrl = `${parsedApiUrl.origin}/api/router-enrollment/redeem`;
  const verifyUrl = `${parsedApiUrl.origin}/api/router-enrollment/verify`;
  const hotspotEnabled = setupProfile?.wifiVouchers !== false;
  const hotspotPortalHost = parsedApiUrl.hostname;
  const ipv4PrefixMasks = Array.from({ length: 33 }, (_, prefix) =>
    `"${ipv4MaskForPrefix(prefix)}"`,
  ).join(";");

  const hotspotScaffold = hotspotEnabled
    ? String.raw`
# Optional fresh XLINK Hotspot walled-garden scaffold (run after LAN/bridge hotspot wizard)
:put "Stage 7: adding XLINK API walled-garden rule if hotspot is present."
:onerror xlinkHotspotError in={
  :if ([:len [/ip/hotspot/walled-garden/find where comment=($xlinkMarker . ":api")]] = 0) do={
    /ip/hotspot/walled-garden/add dst-host="${hotspotPortalHost}" action=allow comment=($xlinkMarker . ":api")
  }
} do={
  :put "Stage 7 note: hotspot walled-garden skipped until hotspot server is configured."
}`
    : "";

  return String.raw`{
# XLINK MikroTik RouterOS 7.25.2 FRESH Onboarding Script
# Mode: fresh-xlink (no SityLink dependency; WireGuard private key stays on RouterOS)
# Transport: VPS WireGuard gateway -> private internal CA TLS on www-ssl:${apiPort}
# IMPORTANT: Run /certificate/import with your offline XLINK leaf cert+key named "${apiCertificateName}"
#            before expecting the VPS management proxy to pass strict TLS verification.
:local xlinkRouterId "${normalizedId}"
:local xlinkMarker "xlink:${normalizedId}"
:local xlinkInterfaceName "xlink-wg"
:local xlinkExpectedGatewayId "${validatedGateway.gatewayId}"
:local xlinkExpectedGatewayPublicKey "${validatedGateway.publicKey}"
:local xlinkExpectedGatewayAddress "${validatedGateway.gatewayTunnelAddress}"
:local xlinkExpectedEndpointAddress "${validatedGateway.endpointAddress}"
:local xlinkExpectedEndpointPort ${validatedGateway.endpointPort}
:local xlinkExpectedTunnelCidr "${validatedGateway.tunnelCidr}"
:local xlinkTunnelNetwork [:toip "${tunnelNetwork.networkAddress}"]
:local xlinkTunnelBroadcast [:toip "${tunnelNetwork.broadcastAddress}"]
:local xlinkApiPort ${apiPort}
:local xlinkApiUser "${apiUsername}"
:local xlinkApiGroup "xlink-api-group"
:local xlinkCertName "${apiCertificateName}"
:local xlinkIpv4PrefixMasks {${ipv4PrefixMasks}}

:put "XLINK Fresh Onboarding — Preflight: verifying RouterOS 7.x, board identity, and WireGuard."
:local xlinkRouterOSVersion [/system/resource/get version]
:local xlinkBoardName [/system/resource/get board-name]
:local xlinkArchitecture [/system/resource/get architecture-name]
:if ([:typeof $xlinkRouterOSVersion] != "str" || [:typeof $xlinkBoardName] != "str" || [:typeof $xlinkArchitecture] != "str") do={
  :error "Preflight failed: unable to read RouterOS version, board-name, or architecture-name."
}
:put ("Detected board=" . $xlinkBoardName . ", arch=" . $xlinkArchitecture . ", RouterOS=" . $xlinkRouterOSVersion)
:if ([:pick $xlinkRouterOSVersion 0 2] != "7.") do={
  :error ("Unsupported RouterOS " . $xlinkRouterOSVersion . ". XLINK requires RouterOS 7.x (target: 7.25.2).")
}
:onerror xlinkWgCheckError in={
  :local _wgIfs [/interface/wireguard/find]
  :local _wgPeers [/interface/wireguard/peers/find]
} do={
  :error "Preflight failed: WireGuard commands are unavailable on this RouterOS build."
}

:put "Preflight: verifying NTP client enabled (required for HTTPS certificate validation)."
:onerror xlinkNtpError in={
  /system/ntp/client/set enabled=yes
} do={
  :put "Preflight note: NTP client could not be toggled automatically; confirm system clock manually."
}

:put "Stage 1: creating XLINK WireGuard interface (private key remains on RouterOS)."
:local xlinkOwnedInterfaces [/interface/wireguard/find where comment=$xlinkMarker]
:if ([:len $xlinkOwnedInterfaces] > 1) do={
  :error "Stage 1 failed: multiple WireGuard interfaces share this XLINK marker."
}
:local xlinkInterfaceId
:if ([:len $xlinkOwnedInterfaces] = 1) do={
  :set xlinkInterfaceId [:pick $xlinkOwnedInterfaces 0]
  :set xlinkInterfaceName [/interface/wireguard/get $xlinkInterfaceId name]
} else={
  :if ([:len [/interface/wireguard/find where name=$xlinkInterfaceName]] > 0) do={
    :error "Stage 1 failed: xlink-wg exists without this profile's ownership marker."
  }
  /interface/wireguard/add name=$xlinkInterfaceName comment=$xlinkMarker
  :set xlinkInterfaceId [:pick [/interface/wireguard/find where comment=$xlinkMarker] 0]
}
:local xlinkDevicePublicKey [/interface/wireguard/get $xlinkInterfaceId public-key]
:if ([:typeof $xlinkDevicePublicKey] != "str" || [:len $xlinkDevicePublicKey] != 44) do={
  :error "Stage 1 failed: RouterOS did not return a valid 44-char WireGuard public key."
}

:put "Stage 2: redeeming one-time enrollment token over verified HTTPS."
:local xlinkReply
:onerror xlinkFetchError,xlinkFetchAttrs in={
  :set xlinkReply [/tool fetch url="${redeemUrl}" http-method=post http-header-field="Content-Type: application/json" http-data=("{\"token\":\"${token}\",\"devicePublicKey\":\"" . $xlinkDevicePublicKey . "\"}") check-certificate=yes output=user as-value]
} do={
  :local xlinkErrCode
  :if ([:typeof $xlinkFetchAttrs] = "array") do={ :set xlinkErrCode ($xlinkFetchAttrs->"code") }
  :if ([:typeof $xlinkErrCode] = "num") do={
    :error ("Stage 2 failed: XLINK returned HTTP " . $xlinkErrCode . ". Check Router Profiles before retrying.")
  }
  :error "Stage 2 failed: HTTPS enrollment request failed. Verify internet, DNS, clock, and CA trust."
}
:if (($xlinkReply->"status") != "finished" || ($xlinkReply->"code") < 200 || ($xlinkReply->"code") >= 300) do={
  :error "Stage 2 failed: XLINK did not return a 2xx enrollment response."
}

:put "Stage 3: validating registration response and assigned tunnel address."
:local xlinkResult [:deserialize from=json value=($xlinkReply->"data") options=json.no-string-conversion]
:if (($xlinkResult->"routerId") != $xlinkRouterId || ($xlinkResult->"registrationStatus") != "registered") do={
  :error "Stage 3 failed: response routerId or registrationStatus did not match."
}
:local xlinkGateway ($xlinkResult->"gateway")
:local xlinkTunnelAddress ($xlinkGateway->"tunnelAddress")
:if (($xlinkGateway->"gatewayId") != $xlinkExpectedGatewayId || ($xlinkGateway->"tunnelCidr") != $xlinkExpectedTunnelCidr || ($xlinkGateway->"publicKey") != $xlinkExpectedGatewayPublicKey || ($xlinkGateway->"gatewayTunnelAddress") != $xlinkExpectedGatewayAddress || ($xlinkGateway->"endpointAddress") != $xlinkExpectedEndpointAddress || ($xlinkGateway->"endpointPort") != $xlinkExpectedEndpointPort) do={
  :error "Stage 3 failed: gateway parameters changed since this script was generated."
}
:local xlinkAssignedIp [:toip $xlinkTunnelAddress]
:if ($xlinkAssignedIp <= $xlinkTunnelNetwork || $xlinkAssignedIp >= $xlinkTunnelBroadcast || $xlinkTunnelAddress = $xlinkExpectedGatewayAddress) do={
  :error "Stage 3 failed: assigned tunnel address is outside the usable peer subnet."
}

:put "Stage 4: configuring tunnel address and VPS WireGuard peer (keepalive=25s)."
:local xlinkAddress ($xlinkTunnelAddress . "/32")
:local xlinkExistingAddr [/ip/address/find where comment=$xlinkMarker]
:if ([:len $xlinkExistingAddr] = 0) do={
  /ip/address/add address=$xlinkAddress interface=$xlinkInterfaceName comment=$xlinkMarker
}
:local xlinkExistingPeer [/interface/wireguard/peers/find where comment=$xlinkMarker]
:if ([:len $xlinkExistingPeer] = 0) do={
  /interface/wireguard/peers/add interface=$xlinkInterfaceName public-key=$xlinkExpectedGatewayPublicKey endpoint-address=$xlinkExpectedEndpointAddress endpoint-port=$xlinkExpectedEndpointPort allowed-address=($xlinkExpectedGatewayAddress . "/32") persistent-keepalive=25s comment=$xlinkMarker
} else={
  /interface/wireguard/peers/set [:pick $xlinkExistingPeer 0] endpoint-address=$xlinkExpectedEndpointAddress endpoint-port=$xlinkExpectedEndpointPort allowed-address=($xlinkExpectedGatewayAddress . "/32") persistent-keepalive=25s
}

:put "Stage 5: configuring least-privilege REST API user, www-ssl:${apiPort}, and scoped firewall rule."
:local xlinkApiServiceEnabled false
:local xlinkTlsCertPresent false
:local xlinkFirewallRuleInstalled false
:if ([:len [/user/group/find where name=$xlinkApiGroup]] = 0) do={
  /user/group/add name=$xlinkApiGroup policy=rest-api,read,write,test,!sensitive,!ftp,!reboot,!policy,!sniff,!romon,!winbox,!telnet,!ssh comment=$xlinkMarker
}
:if ([:len [/user/find where name=$xlinkApiUser]] = 0) do={
  /user/add name=$xlinkApiUser group=$xlinkApiGroup password="${apiPassword}" address=($xlinkExpectedGatewayAddress . "/32") comment=$xlinkMarker
} else={
  /user/set [:pick [/user/find where name=$xlinkApiUser] 0] group=$xlinkApiGroup password="${apiPassword}" address=($xlinkExpectedGatewayAddress . "/32")
}
# Disable plaintext legacy services (keeps WinBox/SSH intact on LAN during initial onboarding)
:onerror xlinkSvcDisableErr in={
  /ip/service/disable telnet
  /ip/service/disable ftp
  /ip/service/disable www
  /ip/service/disable api
} do={}
:local xlinkTlsCerts [/certificate/find where name=$xlinkCertName]
:if ([:len $xlinkTlsCerts] = 1) do={
  :set xlinkTlsCertPresent true
  /ip/service/set www-ssl port=$xlinkApiPort address=($xlinkExpectedGatewayAddress . "/32") certificate=$xlinkCertName disabled=no
  :if ([/ip/service/get www-ssl disabled] = false && [/ip/service/get www-ssl certificate] = $xlinkCertName) do={
    :set xlinkApiServiceEnabled true
    :put ("Stage 5: www-ssl:" . $xlinkApiPort . " enabled with certificate '" . $xlinkCertName . "' restricted to " . $xlinkExpectedGatewayAddress . "/32.")
  } else={
    :put ("Stage 5 WARNING: www-ssl did not report enabled with '" . $xlinkCertName . "'. Verify with /ip/service/print.")
  }
} else={
  /ip/service/set www-ssl port=$xlinkApiPort address=($xlinkExpectedGatewayAddress . "/32") disabled=yes
  :put ("Stage 5 TLS STEP REQUIRED: certificate '" . $xlinkCertName . "' is not yet imported.")
  :put ("  1. Issue a leaf cert signed by your offline XLINK CA with CN=" . $xlinkTunnelAddress . " and subjectAltName=IP:" . $xlinkTunnelAddress)
  :put ("  2. Upload " . $xlinkCertName . ".crt and " . $xlinkCertName . ".key to RouterOS and run:")
  :put ("     /certificate/import file-name=" . $xlinkCertName . ".crt passphrase=\"\"")
  :put ("     /certificate/import file-name=" . $xlinkCertName . ".key passphrase=\"\"")
  :put ("     /certificate/set [find where common-name=\"" . $xlinkTunnelAddress . "\"] name=" . $xlinkCertName)
  :put ("     (if common-name differs, check /certificate/print detail for the K-flag entry and rename it to " . $xlinkCertName . ")")
  :put ("  3. Enable TLS REST API: /ip/service/set www-ssl port=" . $xlinkApiPort . " address=" . $xlinkExpectedGatewayAddress . "/32 certificate=" . $xlinkCertName . " disabled=no")
  :put ("  4. Verify & remove uploaded key: /ip/service/print where name=www-ssl ; /file/remove " . $xlinkCertName . ".key")
}
:put "Stage 5 credential handoff: claim the one-time API credentials in XLINK Admin and store them in /var/lib/xlink-proxy/router-credentials.json (mode 0600) on the London VPS."
:local xlinkFwMarker ($xlinkMarker . ":mgmt-api")
:if ([:len [/ip/firewall/filter/find where comment=$xlinkFwMarker]] = 0) do={
  :local xlinkInputRules [/ip/firewall/filter/find where chain=input]
  :if ([:len $xlinkInputRules] > 0) do={
    /ip/firewall/filter/add chain=input action=accept protocol=tcp in-interface=$xlinkInterfaceName src-address=($xlinkExpectedGatewayAddress . "/32") dst-port=$xlinkApiPort place-before=[:pick $xlinkInputRules 0] comment=$xlinkFwMarker
  } else={
    /ip/firewall/filter/add chain=input action=accept protocol=tcp in-interface=$xlinkInterfaceName src-address=($xlinkExpectedGatewayAddress . "/32") dst-port=$xlinkApiPort comment=$xlinkFwMarker
  }
}
:set xlinkFirewallRuleInstalled true

:put "Stage 6: reporting bootstrap status back to XLINK over verified HTTPS."
:local xlinkJsonEscape do={
  :local input [:tostr $1]
  :local out ""
  :for i from=0 to=([:len $input] - 1) do={
    :local ch [:pick $input $i ($i + 1)]
    :if ($ch = "\\") do={
      :set out ($out . "\\\\")
    } else={
      :if ($ch = "\"") do={
        :set out ($out . "\\\"")
      } else={
        :if ($ch = "\r") do={
          :set out ($out . "\\r")
        } else={
          :if ($ch = "\n") do={
            :set out ($out . "\\n")
          } else={
            :if ($ch = "\t") do={
              :set out ($out . "\\t")
            } else={
              :if ($ch = "\b") do={
                :set out ($out . "\\b")
              } else={
                :if ($ch = "\f") do={
                  :set out ($out . "\\f")
                } else={
                  :local allowed " !#\$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[]^_\`abcdefghijklmnopqrstuvwxyz{|}~"
                  :if ([:typeof [:find $allowed $ch]] = "num") do={
                    :set out ($out . $ch)
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  :return $out
}
:local xlinkVerifyBody ("{\"routerId\":\"" . $xlinkRouterId . "\",\"token\":\"${verificationToken}\",\"boardName\":\"" . [$xlinkJsonEscape $xlinkBoardName] . "\",\"architecture\":\"" . [$xlinkJsonEscape $xlinkArchitecture] . "\",\"routerOsVersion\":\"" . [$xlinkJsonEscape $xlinkRouterOSVersion] . "\",\"tunnelAddress\":\"" . $xlinkTunnelAddress . "\",\"apiPort\":" . $xlinkApiPort . ",\"apiServiceEnabled\":" . [:tostr $xlinkApiServiceEnabled] . ",\"tlsCertificatePresent\":" . [:tostr $xlinkTlsCertPresent] . ",\"firewallRuleInstalled\":" . [:tostr $xlinkFirewallRuleInstalled] . "}")
:onerror xlinkVerifyError in={
  :local xlinkVerifyReply [/tool fetch url="${verifyUrl}" http-method=post http-header-field="Content-Type: application/json" http-data=$xlinkVerifyBody check-certificate=yes output=user as-value]
  :if (($xlinkVerifyReply->"status") = "finished" && ($xlinkVerifyReply->"code") >= 200 && ($xlinkVerifyReply->"code") < 300) do={
    :put "Stage 6: bootstrap report accepted by XLINK. Awaiting WireGuard handshake and VPS proxy REST verification."
  } else={
    :put "Stage 6 warning: XLINK did not confirm the bootstrap report. Check XLINK Admin onboarding status."
  }
} do={
  :put "Stage 6 warning: bootstrap self-verification callback failed; enrollment and tunnel setup were preserved."
}
${hotspotScaffold}
:put ("XLINK fresh onboarding script completed for router " . $xlinkRouterId . " (" . $xlinkAddress . ").")
:put "Status honesty: XLINK will NOT mark this router online or manageable until the VPS gateway verifies the handshake AND the VPS management proxy authenticates over www-ssl:${apiPort}."
}
`;
}

/**
 * Generates exact, non-secret copy-paste commands for completing two-phase
 * internal-CA TLS certificate activation after the router receives its /32 tunnel IP.
 */
export function formatRouterTlsActivationInstructions({
  routerId,
  tunnelAddress,
  gatewayTunnelAddress = "10.89.0.1",
  apiPort = 8443,
  certificateName = "xlink-router-tls",
} = {}) {
  if (!tunnelAddress || isIP(tunnelAddress) !== 4) {
    return null;
  }
  const safeGatewayIp = isIP(gatewayTunnelAddress) === 4 ? gatewayTunnelAddress : "10.89.0.1";
  const safePort = Number.isSafeInteger(apiPort) && apiPort >= 1 && apiPort <= 65535 ? apiPort : 8443;
  const safeCertName = /^[A-Za-z0-9._-]{3,64}$/.test(certificateName) ? certificateName : "xlink-router-tls";
  const safeRouterId = typeof routerId === "string" ? routerId.toLowerCase() : "router";

  return {
    routerId: safeRouterId,
    tunnelAddress,
    certificateName: safeCertName,
    apiPort: safePort,
    commonName: tunnelAddress,
    sanExtension: `subjectAltName=IP:${tunnelAddress}`,
    certificateFiles: [`${safeCertName}.crt`, `${safeCertName}.key`],
    routerOsCommands: [
      `# Issue leaf cert with CN=${tunnelAddress} and subjectAltName=IP:${tunnelAddress} signed by your offline XLINK CA.`,
      `# Upload ${safeCertName}.crt and ${safeCertName}.key to RouterOS Files, then run:`,
      `/certificate/import file-name=${safeCertName}.crt passphrase=""`,
      `/certificate/import file-name=${safeCertName}.key passphrase=""`,
      `/certificate/set [find where common-name="${tunnelAddress}"] name=${safeCertName}`,
      `# If common-name differs, check /certificate/print detail for the K-flag entry and rename it to ${safeCertName}.`,
      `/ip/service/set www-ssl port=${safePort} address=${safeGatewayIp}/32 certificate=${safeCertName} disabled=no`,
      `/ip/service/print where name=www-ssl`,
      `/file/remove ${safeCertName}.key`,
    ],
  };
}

