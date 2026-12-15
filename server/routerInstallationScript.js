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
