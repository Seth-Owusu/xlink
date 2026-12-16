import { isIP } from "node:net";
import { HttpError } from "./errors.js";
import { isUsableGatewayPeerAddress, parseIpv4Cidr } from "./gatewayNetwork.js";
import { validateRouterProvisioningProfile } from "./routerProvisioningProfile.js";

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

function createFullProvisioningSections(setupProfile, routerId) {
  const profile = validateRouterProvisioningProfile(setupProfile);
  if (profile.installationMode !== "full-provisioning") {
    return { preflight: "", apply: "", bootstrap: "" };
  }

  const marker = `xlink:${routerId.toLowerCase()}:network`;
  const lanPortChecks = profile.lanInterfaces.map((name, index) => String.raw`
:local xlinkLanInterface${index} [/interface/find where name="${name}"]
:if ([:len $xlinkLanInterface${index}] != 1) do={
  :error ("Full provisioning preflight failed: selected LAN interface ${name} is missing or ambiguous.")
}
:local xlinkLanBridgePorts${index} [/interface/bridge/port/find where interface="${name}"]
:if ([:len $xlinkLanBridgePorts${index}] > 1) do={
  :error ("Full provisioning preflight failed: selected LAN interface ${name} is already assigned to multiple bridges.")
}
:if ([:len $xlinkLanBridgePorts${index}] = 1 && ([/interface/bridge/port/get [:pick $xlinkLanBridgePorts${index} 0] bridge] != $xlinkProvisioningBridgeName || [/interface/bridge/port/get [:pick $xlinkLanBridgePorts${index} 0] comment] != $xlinkProvisioningMarker)) do={
  :error ("Full provisioning preflight failed: selected LAN interface ${name} already belongs to an unrelated bridge.")
}`).join("\n");
  const lanPortAdds = profile.lanInterfaces.map((name, index) => String.raw`
:if ([:len $xlinkLanBridgePorts${index}] = 0) do={
  /interface/bridge/port/add bridge=$xlinkProvisioningBridgeName interface="${name}" comment=$xlinkProvisioningMarker
}`).join("\n");
  const firewallRules = [
    { suffix: "input-established", chain: "input", state: "established,related", action: "accept" },
    { suffix: "input-invalid", chain: "input", state: "invalid", action: "drop" },
    { suffix: "input-icmp", chain: "input", protocol: "icmp", action: "accept" },
    { suffix: "input-lan", chain: "input", inInterface: "$xlinkProvisioningBridgeName", action: "accept" },
    { suffix: "input-wireguard", chain: "input", inInterface: "$xlinkInterfaceName", action: "accept" },
    { suffix: "input-wan", chain: "input", inInterface: "$xlinkProvisioningWanName", action: "drop" },
    { suffix: "input-drop-rest", chain: "input", action: "drop" },
    { suffix: "forward-established", chain: "forward", state: "established,related", action: "accept" },
    { suffix: "forward-invalid", chain: "forward", state: "invalid", action: "drop" },
    { suffix: "forward-lan-wan", chain: "forward", inInterface: "$xlinkProvisioningBridgeName", outInterface: "$xlinkProvisioningWanName", action: "accept" },
    { suffix: "forward-wan-new", chain: "forward", inInterface: "$xlinkProvisioningWanName", state: "new", natState: "!dstnat", action: "drop" },
    { suffix: "forward-drop-rest", chain: "forward", action: "drop" },
  ];
  const firewallSetup = firewallRules.map((rule) => {
    const comment = `${marker}:${rule.suffix}`;
    const conditions = [
      rule.state ? `connection-state=${rule.state}` : "",
      rule.protocol ? `protocol=${rule.protocol}` : "",
      rule.inInterface ? `in-interface=${rule.inInterface}` : "",
      rule.outInterface ? `out-interface=${rule.outInterface}` : "",
      rule.natState ? `connection-nat-state=${rule.natState}` : "",
    ].filter(Boolean).join(" ");
    const idName = `xlinkFirewallRule_${rule.suffix.replace(/-/g, "_")}`;
    return String.raw`
:local ${idName} [/ip/firewall/filter/find where comment="${comment}"]
:if ([:len $${idName}] = 0) do={
  /ip/firewall/filter/add chain=${rule.chain} ${conditions} action=${rule.action} comment="${comment}"
}`;
  }).join("\n");
  const firewallPreflight = firewallRules.map((rule, index) => {
    const comment = `${marker}:${rule.suffix}`;
    const idName = `xlinkFirewallCheck_${rule.suffix.replace(/-/g, "_")}`;
    const checks = [
      `[/ip/firewall/filter/get [:pick $${idName} 0] chain] != "${rule.chain}"`,
      `[/ip/firewall/filter/get [:pick $${idName} 0] action] != "${rule.action}"`,
      `[/ip/firewall/filter/get [:pick $${idName} 0] disabled] = true`,
      ...(rule.state ? [`[/ip/firewall/filter/get [:pick $${idName} 0] connection-state] != "${rule.state}"`] : []),
      ...(rule.protocol ? [`[/ip/firewall/filter/get [:pick $${idName} 0] protocol] != "${rule.protocol}"`] : []),
      ...(rule.inInterface ? [`[/ip/firewall/filter/get [:pick $${idName} 0] in-interface] != ${rule.inInterface}`] : []),
      ...(rule.outInterface ? [`[/ip/firewall/filter/get [:pick $${idName} 0] out-interface] != ${rule.outInterface}`] : []),
      ...(rule.natState ? [`[/ip/firewall/filter/get [:pick $${idName} 0] connection-nat-state] != "${rule.natState}"`] : []),
    ].join(" || ");
    return String.raw`
:local ${idName} [/ip/firewall/filter/find where comment="${comment}"]
:if ([:len $${idName}] > 1) do={
  :error "Full provisioning preflight failed: a marked XLINK firewall rule is duplicated."
}
:if ([:len $${idName}] = 1 && (${checks})) do={
  :error "Full provisioning preflight failed: a marked XLINK firewall rule was changed or disabled. Review it manually."
}
:if ([:len $xlinkProvisioningExistingFilterRules] > ${index} && [:pick $xlinkProvisioningExistingFilterRules ${index}] != [:pick $${idName} 0]) do={
  :error "Full provisioning preflight failed: existing XLINK firewall rules are out of order. Review them manually."
}`;
  }).join("\n");
  const hotspotSetup = profile.installHotspot ? String.raw`
:local xlinkHotspotProfiles [/ip/hotspot/profile/find where name="xlink-hotspot-profile"]
:if ([:len $xlinkHotspotProfiles] = 0) do={
  /ip/hotspot/profile/add name="xlink-hotspot-profile" hotspot-address="${profile.lanAddress}" login-by=http-chap comment="${marker}:hotspot-profile"
}
:if ([:len $xlinkHotspotProfiles] > 1) do={
  :error "Full provisioning failed: the XLINK HotSpot profile is ambiguous."
}
:if ([:len $xlinkHotspotProfiles] = 1 && [/ip/hotspot/profile/get [:pick $xlinkHotspotProfiles 0] comment] != "${marker}:hotspot-profile") do={
  :error "Full provisioning failed: the reserved XLINK HotSpot profile name belongs to an unrelated resource."
}
:local xlinkHotspotServers [/ip/hotspot/find where name="xlink-hotspot"]
:if ([:len $xlinkHotspotServers] = 0) do={
  /ip/hotspot/add name="xlink-hotspot" interface=$xlinkProvisioningBridgeName address-pool=none profile="xlink-hotspot-profile" disabled=no comment="${marker}:hotspot-server"
}
:if ([:len $xlinkHotspotServers] > 1) do={
  :error "Full provisioning failed: the XLINK HotSpot server is ambiguous."
}
:if ([:len $xlinkHotspotServers] = 1 && [/ip/hotspot/get [:pick $xlinkHotspotServers 0] comment] != "${marker}:hotspot-server") do={
  :error "Full provisioning failed: the reserved XLINK HotSpot server name belongs to an unrelated resource."
}
:put "XLINK HotSpot server configured. Create and manage voucher users separately; no user credentials were created."` : "";

  const bootstrap = "";

  const preflight = String.raw`
:local xlinkProvisioningEnabled true
:local xlinkProvisioningMarker "${marker}"
:local xlinkProvisioningWanName "${profile.internetPort}"
:local xlinkProvisioningBridgeName "xlink-lan"
:local xlinkProvisioningLanAddress "${profile.lanCidr}"
:local xlinkProvisioningLanNetwork [:toip "${profile.lanNetworkAddress}"]
:local xlinkProvisioningLanBroadcast [:toip "${profile.lanBroadcastAddress}"]
:local xlinkProvisioningGateway [:toip "${profile.lanAddress}"]
:local xlinkProvisioningLanPrefix ${profile.lanPrefix}
:local xlinkProvisioningDefaultRoutes [/ip/route/find where dst-address=0.0.0.0/0 && active]
:if ([:len $xlinkProvisioningDefaultRoutes] = 0) do={
  :error "Full provisioning preflight failed: no active default route exists after the selected DHCP WAN wait."
}
:local xlinkProvisioningBoundDhcpClients [/ip/dhcp-client/find where interface=$xlinkProvisioningWanName && status=bound]
:if ([:len $xlinkProvisioningBoundDhcpClients] != 1) do={
  :error "Full provisioning preflight failed: v1 requires exactly one bound DHCP client on the selected WAN. Static and PPPoE WAN modes are not supported here."
}
:foreach xlinkProvisioningDefaultRoute in=$xlinkProvisioningDefaultRoutes do={
  :local xlinkProvisioningImmediateGateway [/ip/route/get $xlinkProvisioningDefaultRoute immediate-gw]
  :local xlinkProvisioningGatewayInterfacePosition [:find $xlinkProvisioningImmediateGateway "%"]
  :local xlinkProvisioningGatewayInterface
  :if ([:typeof $xlinkProvisioningGatewayInterfacePosition] = "num") do={
    :set xlinkProvisioningGatewayInterface [:pick $xlinkProvisioningImmediateGateway ($xlinkProvisioningGatewayInterfacePosition + 1) [:len $xlinkProvisioningImmediateGateway]]
  } else={
    :set xlinkProvisioningGatewayInterface $xlinkProvisioningImmediateGateway
  }
  :if ($xlinkProvisioningGatewayInterface != $xlinkProvisioningWanName) do={
    :error ("Full provisioning preflight failed: active default route uses " . $xlinkProvisioningGatewayInterface . " rather than the selected WAN " . $xlinkProvisioningWanName . ". No LAN/firewall changes were made.")
  }
}
:local xlinkProvisioningBridges [/interface/bridge/find where comment=$xlinkProvisioningMarker]
:local xlinkProvisioningNamedBridges [/interface/bridge/find where name=$xlinkProvisioningBridgeName]
:if ([:len $xlinkProvisioningBridges] > 1) do={
  :error "Full provisioning preflight failed: multiple XLINK LAN bridges exist."
}
:if ([:len $xlinkProvisioningNamedBridges] = 1 && ([:len $xlinkProvisioningBridges] != 1 || [:pick $xlinkProvisioningBridges 0] != [:pick $xlinkProvisioningNamedBridges 0])) do={
  :error "Full provisioning preflight failed: the reserved xlink-lan bridge name belongs to an unrelated resource."
}
:if ([:len $xlinkProvisioningBridges] = 1 && [/interface/bridge/get [:pick $xlinkProvisioningBridges 0] name] != $xlinkProvisioningBridgeName) do={
  :error "Full provisioning preflight failed: the XLINK-owned LAN bridge has an unexpected name."
}
:if ([:len $xlinkProvisioningBridges] = 1 && [/interface/bridge/get [:pick $xlinkProvisioningBridges 0] disabled] = true) do={
  :error "Full provisioning preflight failed: the XLINK-owned LAN bridge is disabled."
}
:foreach xlinkExistingBridge in=[/interface/bridge/find] do={
  :if ([/interface/bridge/get $xlinkExistingBridge comment] != $xlinkProvisioningMarker) do={
    :error "Full provisioning preflight failed: an existing bridge is not XLINK-owned. No bridge or port was changed."
  }
}
${lanPortChecks}
:local xlinkProvisioningPools [/ip/pool/find where name="xlink-lan-pool"]
:if ([:len $xlinkProvisioningPools] > 1) do={
  :error "Full provisioning preflight failed: the reserved XLINK DHCP pool name is ambiguous."
}
:if ([:len $xlinkProvisioningPools] = 1 && [/ip/pool/get [:pick $xlinkProvisioningPools 0] comment] != $xlinkProvisioningMarker) do={
  :error "Full provisioning preflight failed: the reserved DHCP pool name belongs to an unrelated resource."
}
:if ([:len $xlinkProvisioningPools] = 1 && [/ip/pool/get [:pick $xlinkProvisioningPools 0] ranges] != "${profile.dhcpPoolStart}-${profile.dhcpPoolEnd}") do={
  :error "Full provisioning preflight failed: the XLINK-owned DHCP pool has different ranges."
}
:local xlinkProvisioningDhcpServers [/ip/dhcp-server/find where name="xlink-lan-dhcp"]
:if ([:len $xlinkProvisioningDhcpServers] > 1) do={
  :error "Full provisioning preflight failed: the reserved XLINK DHCP server name is ambiguous."
}
:if ([:len $xlinkProvisioningDhcpServers] = 1 && [/ip/dhcp-server/get [:pick $xlinkProvisioningDhcpServers 0] comment] != $xlinkProvisioningMarker) do={
  :error "Full provisioning preflight failed: the reserved DHCP server name belongs to an unrelated resource."
}
:if ([:len $xlinkProvisioningDhcpServers] = 1 && ([/ip/dhcp-server/get [:pick $xlinkProvisioningDhcpServers 0] interface] != $xlinkProvisioningBridgeName || [/ip/dhcp-server/get [:pick $xlinkProvisioningDhcpServers 0] address-pool] != "xlink-lan-pool" || [/ip/dhcp-server/get [:pick $xlinkProvisioningDhcpServers 0] disabled] = true)) do={
  :error "Full provisioning preflight failed: the XLINK-owned DHCP server was changed or disabled."
}
:foreach xlinkExistingDhcpNetwork in=[/ip/dhcp-server/network/find] do={
  :if ([/ip/dhcp-server/network/get $xlinkExistingDhcpNetwork comment] != $xlinkProvisioningMarker) do={
    :error "Full provisioning preflight failed: an existing DHCP network record is not XLINK-owned."
  }
}
:local xlinkProvisioningNetworks [/ip/dhcp-server/network/find where comment=$xlinkProvisioningMarker]
:if ([:len $xlinkProvisioningNetworks] > 1) do={
  :error "Full provisioning preflight failed: multiple XLINK DHCP network records exist."
}
:if ([:len $xlinkProvisioningNetworks] = 1 && ([/ip/dhcp-server/network/get [:pick $xlinkProvisioningNetworks 0] address] != "${profile.lanNetworkAddress}/${profile.lanPrefix}" || [/ip/dhcp-server/network/get [:pick $xlinkProvisioningNetworks 0] gateway] != "${profile.lanAddress}" || [/ip/dhcp-server/network/get [:pick $xlinkProvisioningNetworks 0] dns-server] != "${profile.lanAddress}")) do={
  :error "Full provisioning preflight failed: the XLINK-owned DHCP network settings have changed."
}
:local xlinkProvisioningLanAddresses [/ip/address/find where comment=$xlinkProvisioningMarker]
:if ([:len $xlinkProvisioningLanAddresses] > 1) do={
  :error "Full provisioning preflight failed: multiple XLINK LAN gateway addresses exist."
}
:if ([:len $xlinkProvisioningLanAddresses] = 1 && ([/ip/address/get [:pick $xlinkProvisioningLanAddresses 0] address] != $xlinkProvisioningLanAddress || [/ip/address/get [:pick $xlinkProvisioningLanAddresses 0] interface] != $xlinkProvisioningBridgeName || [/ip/address/get [:pick $xlinkProvisioningLanAddresses 0] disabled] = true)) do={
  :error "Full provisioning preflight failed: the XLINK LAN gateway address was changed, disabled, or moved."
}
:foreach xlinkExistingDhcpServer in=[/ip/dhcp-server/find] do={
  :if ([/ip/dhcp-server/get $xlinkExistingDhcpServer comment] != $xlinkProvisioningMarker) do={
    :error "Full provisioning preflight failed: an existing DHCP server is not XLINK-owned. No service was replaced."
  }
}
:foreach xlinkExistingFirewallRule in=[/ip/firewall/filter/find] do={
  :local xlinkExistingFirewallComment [/ip/firewall/filter/get $xlinkExistingFirewallRule comment]
  :if ([:pick $xlinkExistingFirewallComment 0 [:len $xlinkProvisioningMarker]] != $xlinkProvisioningMarker) do={
    :error "Full provisioning preflight failed: existing firewall filter rules must be reviewed; XLINK will not reorder or replace them."
  }
}
:local xlinkProvisioningExistingFilterRules [/ip/firewall/filter/find]
:if ([:len $xlinkProvisioningExistingFilterRules] > ${firewallRules.length}) do={
  :error "Full provisioning preflight failed: there are more firewall rules than this XLINK baseline owns."
}
${firewallPreflight}
:local xlinkProvisioningNatRules [/ip/firewall/nat/find where comment="${marker}:masquerade"]
:if ([:len $xlinkProvisioningNatRules] > 1) do={
  :error "Full provisioning preflight failed: the XLINK masquerade rule is duplicated."
}
:if ([:len $xlinkProvisioningNatRules] = 1 && ([/ip/firewall/nat/get [:pick $xlinkProvisioningNatRules 0] chain] != "srcnat" || [/ip/firewall/nat/get [:pick $xlinkProvisioningNatRules 0] out-interface] != $xlinkProvisioningWanName || [/ip/firewall/nat/get [:pick $xlinkProvisioningNatRules 0] action] != "masquerade" || [/ip/firewall/nat/get [:pick $xlinkProvisioningNatRules 0] disabled] = true)) do={
  :error "Full provisioning preflight failed: the XLINK masquerade rule was changed or disabled."
}
:foreach xlinkExistingNatRule in=[/ip/firewall/nat/find] do={
  :local xlinkExistingNatComment [/ip/firewall/nat/get $xlinkExistingNatRule comment]
  :if ([:pick $xlinkExistingNatComment 0 [:len $xlinkProvisioningMarker]] != $xlinkProvisioningMarker) do={
    :error "Full provisioning preflight failed: existing NAT rules must be reviewed; XLINK will not reorder or replace them."
  }
}
:foreach xlinkExistingHotspot in=[/ip/hotspot/find] do={
  :local xlinkExistingHotspotComment [/ip/hotspot/get $xlinkExistingHotspot comment]
  :if ([:pick $xlinkExistingHotspotComment 0 [:len $xlinkProvisioningMarker]] != $xlinkProvisioningMarker) do={
    :error "Full provisioning preflight failed: an existing HotSpot server is not XLINK-owned."
  }
}
:local xlinkProvisioningHotspotProfiles [/ip/hotspot/profile/find where name="xlink-hotspot-profile"]
:if ([:len $xlinkProvisioningHotspotProfiles] > 1) do={
  :error "Full provisioning preflight failed: the reserved XLINK HotSpot profile is duplicated."
}
:if ([:len $xlinkProvisioningHotspotProfiles] = 1 && [/ip/hotspot/profile/get [:pick $xlinkProvisioningHotspotProfiles 0] comment] != "${marker}:hotspot-profile") do={
  :error "Full provisioning preflight failed: the reserved XLINK HotSpot profile belongs to an unrelated resource."
}
:if ([:len $xlinkProvisioningHotspotProfiles] = 1 && [/ip/hotspot/profile/get [:pick $xlinkProvisioningHotspotProfiles 0] hotspot-address] != "${profile.lanAddress}") do={
  :error "Full provisioning preflight failed: the XLINK HotSpot profile address changed."
}
:local xlinkProvisioningHotspotServers [/ip/hotspot/find where name="xlink-hotspot"]
:if ([:len $xlinkProvisioningHotspotServers] > 1) do={
  :error "Full provisioning preflight failed: the reserved XLINK HotSpot server is duplicated."
}
:if ([:len $xlinkProvisioningHotspotServers] = 1 && ([/ip/hotspot/get [:pick $xlinkProvisioningHotspotServers 0] comment] != "${marker}:hotspot-server" || [/ip/hotspot/get [:pick $xlinkProvisioningHotspotServers 0] interface] != $xlinkProvisioningBridgeName || [/ip/hotspot/get [:pick $xlinkProvisioningHotspotServers 0] profile] != "xlink-hotspot-profile" || [/ip/hotspot/get [:pick $xlinkProvisioningHotspotServers 0] disabled] = true)) do={
  :error "Full provisioning preflight failed: the XLINK HotSpot server was changed or disabled."
}
:if ([:len [/interface/pppoe-client/find]] > 0 || [:len [/interface/pppoe-server/server/find]] > 0 || [:len [/radius/find]] > 0) do={
  :error "Full provisioning preflight failed: existing PPPoE or RADIUS configuration was detected. No services were changed."
}
`;

  const addressConflict = String.raw`
:if ($xlinkConfiguredNetwork <= $xlinkProvisioningLanBroadcast && $xlinkConfiguredBroadcast >= $xlinkProvisioningLanNetwork) do={
  :local xlinkExistingProvisioningAddressOwned false
  :if ($xlinkConfiguredAddress = $xlinkProvisioningLanAddress && $xlinkConfiguredPrefix = $xlinkProvisioningLanPrefix && [/ip/address/get $xlinkAddressId interface] = $xlinkProvisioningBridgeName && [/ip/address/get $xlinkAddressId comment] = $xlinkProvisioningMarker) do={
    :set xlinkExistingProvisioningAddressOwned true
  }
  :if ($xlinkExistingProvisioningAddressOwned != true) do={
    :error ("Full provisioning preflight failed: existing address " . $xlinkConfiguredAddress . " overlaps the planned LAN subnet. No network settings were changed.")
  }
}`;

  const apply = String.raw`
:put "Full provisioning: adding only marked DHCP, LAN, firewall, NAT${profile.installHotspot ? ", and basic HotSpot" : ""} resources."
:if ([:len $xlinkProvisioningBridges] = 0) do={
  /interface/bridge/add name=$xlinkProvisioningBridgeName protocol-mode=rstp comment=$xlinkProvisioningMarker
}
${lanPortAdds}
:local xlinkProvisioningAddresses [/ip/address/find where interface=$xlinkProvisioningBridgeName && comment=$xlinkProvisioningMarker]
:if ([:len $xlinkProvisioningAddresses] = 0) do={
  /ip/address/add address=$xlinkProvisioningLanAddress interface=$xlinkProvisioningBridgeName comment=$xlinkProvisioningMarker
}
:if ([:len $xlinkProvisioningAddresses] > 1) do={
  :error "Full provisioning failed: multiple XLINK LAN gateway addresses exist."
}
:local xlinkProvisioningPoolsForApply [/ip/pool/find where name="xlink-lan-pool"]
:if ([:len $xlinkProvisioningPoolsForApply] = 0) do={
  /ip/pool/add name="xlink-lan-pool" ranges="${profile.dhcpPoolStart}-${profile.dhcpPoolEnd}" comment=$xlinkProvisioningMarker
}
:local xlinkProvisioningNetworksForApply [/ip/dhcp-server/network/find where comment=$xlinkProvisioningMarker]
:if ([:len $xlinkProvisioningNetworksForApply] = 0) do={
  /ip/dhcp-server/network/add address="${profile.lanNetworkAddress}/${profile.lanPrefix}" gateway="${profile.lanAddress}" dns-server="${profile.lanAddress}" comment=$xlinkProvisioningMarker
}
:local xlinkProvisioningDhcpServersForApply [/ip/dhcp-server/find where name="xlink-lan-dhcp"]
:if ([:len $xlinkProvisioningDhcpServersForApply] = 0) do={
  /ip/dhcp-server/add name="xlink-lan-dhcp" interface=$xlinkProvisioningBridgeName address-pool="xlink-lan-pool" lease-time=1d disabled=no comment=$xlinkProvisioningMarker
}
:if ([/ip/dns/get allow-remote-requests] != true) do={
  /ip/dns/set allow-remote-requests=yes
}
${firewallSetup}
:local xlinkProvisioningNat [/ip/firewall/nat/find where comment="${marker}:masquerade"]
:if ([:len $xlinkProvisioningNat] = 0) do={
  /ip/firewall/nat/add chain=srcnat out-interface=$xlinkProvisioningWanName action=masquerade comment="${marker}:masquerade"
}
${hotspotSetup}
`;

  return { preflight, addressConflict, apply, bootstrap };
}

export function createRouterEnrollmentConfiguration({
  apiUrl,
  routerId,
  token,
  gatewaySettings,
  setupProfile = {},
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
  const validatedGatewaySettings = validateRouterInstallationGatewaySettings(gatewaySettings);
  if (!routerIdPattern.test(routerId ?? "")) {
    throw new HttpError(400, "Invalid router identifier.");
  }
  const provisioning = createFullProvisioningSections(setupProfile, routerId);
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
${provisioning.preflight}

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
${provisioning.addressConflict}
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
${provisioning.apply}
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
  setupProfile = {},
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

  const provisioning = createFullProvisioningSections(setupProfile, routerId);
  const healthUrl = `${parsedApiUrl.origin}/api/health`;
  const configurationUrl = `${parsedApiUrl.origin}/api/router-installation/${routerId.toLowerCase()}/config`;
  const routeFailureMessage =
    "XLINK: no active IPv4 default route was detected after 30 attempts. WAN configuration was not changed.";
  const healthFailureMessage =
    "XLINK: certificate-validated HTTPS health checks failed after 30 attempts. Check DNS, router time, trusted CA certificates, and API availability. WAN configuration was not changed.";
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

${provisioning.bootstrap}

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
    :error "${routeFailureMessage}"
  }
  :if ([:typeof $xlinkHealthLastCode] = "num") do={
    :error ("XLINK: certificate-validated HTTPS health checks failed after 30 attempts; the last HTTP status was " . $xlinkHealthLastCode . ". Check DNS, router time, trusted CA certificates, and API availability. WAN configuration was not changed.")
  }
  :error "${healthFailureMessage}"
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
