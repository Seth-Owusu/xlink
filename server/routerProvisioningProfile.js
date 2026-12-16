import { isIP } from "node:net";
import { HttpError } from "./errors.js";
import { parseIpv4Cidr } from "./gatewayNetwork.js";

const physicalInterfacePattern = /^(?:ether\d+|sfp\d+|sfp-sfpplus\d+)$/i;

function ipv4ToNumber(address) {
  return address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

function numberToIpv4(value) {
  return [
    (value >>> 24) & 255,
    (value >>> 16) & 255,
    (value >>> 8) & 255,
    value & 255,
  ].join(".");
}

export function validateRouterProvisioningProfile(profile = {}) {
  const routerState = profile.routerState ?? "blank";
  const installationMode = profile.installationMode ?? "connect-only";
  const internetPort = profile.internetPort ?? "ether1";

  if (!["blank", "working"].includes(routerState)) {
    throw new HttpError(400, "Choose whether the router is blank or already working.");
  }
  if (!["connect-only", "full-provisioning"].includes(installationMode)) {
    throw new HttpError(400, "Choose a supported RouterOS installation mode.");
  }
  const lanInterfaces = profile.lanInterfaces ?? [];
  if (
    !Array.isArray(lanInterfaces) ||
    lanInterfaces.length > 16 ||
    !lanInterfaces.every(
      (name) =>
        typeof name === "string" &&
        name.length <= 15 &&
        physicalInterfacePattern.test(name),
    ) ||
    new Set(lanInterfaces.map((name) => name.toLowerCase())).size !== lanInterfaces.length
  ) {
    throw new HttpError(400, "LAN interfaces must be unique physical Ethernet or SFP interface names.");
  }
  const lanCidr = profile.lanCidr ?? "192.168.88.1/24";
  if (typeof lanCidr !== "string" || lanCidr.length > 18) {
    throw new HttpError(400, "Enter a LAN gateway address with an IPv4 prefix from /16 through /28.");
  }
  const [lanAddress, prefixText] = lanCidr.split("/");
  const network = parseIpv4Cidr(lanCidr);
  if (!network || !/(?:\/(?:1[6-9]|2[0-8]))$/.test(lanCidr) || isIP(lanAddress) !== 4) {
    throw new HttpError(400, "Enter a LAN gateway address with an IPv4 prefix from /16 through /28.");
  }
  if (installationMode === "connect-only") {
    return { routerState, installationMode, internetPort, lanInterfaces, lanCidr };
  }
  if (routerState !== "blank") {
    throw new HttpError(400, "Full provisioning is available only for routers explicitly marked blank.");
  }
  if (profile.fullProvisioningConfirmed !== true) {
    throw new HttpError(400, "Confirm that full provisioning will change network settings on this blank router.");
  }
  if (internetPort.length > 15 || !physicalInterfacePattern.test(internetPort)) {
    throw new HttpError(400, "Full provisioning v1 supports DHCP WAN only on a physical Ethernet or SFP interface.");
  }

  if (lanInterfaces.length < 1) {
    throw new HttpError(400, "Full provisioning requires a list of unique Ethernet or SFP LAN interfaces.");
  }
  if (lanInterfaces.some((name) => name.toLowerCase() === internetPort.toLowerCase())) {
    throw new HttpError(400, "The selected WAN interface cannot also be a LAN interface.");
  }

  const gateway = ipv4ToNumber(lanAddress);
  if (gateway !== network.network + 1) {
    throw new HttpError(400, "The LAN gateway must be the first usable address in its subnet.");
  }

  const tunnelNetwork = parseIpv4Cidr("10.89.0.0/24");
  if (
    network.network <= tunnelNetwork.broadcast &&
    network.broadcast >= tunnelNetwork.network
  ) {
    throw new HttpError(400, "The LAN subnet cannot overlap XLINK's 10.89.0.0/24 tunnel network.");
  }
  if (profile.pppoeLines === true || profile.brandedPortal === true ||
      profile.blockHotspotSharing === true || profile.officeNetwork === true) {
    throw new HttpError(
      400,
      "Full provisioning v1 does not configure PPPoE, branded portals, sharing controls, or a separate office network.",
    );
  }

  return {
    routerState,
    installationMode,
    fullProvisioningConfirmed: true,
    internetPort,
    lanInterfaces,
    lanCidr: `${lanAddress}/${prefixText}`,
    lanAddress,
    lanPrefix: network.prefix,
    lanNetworkAddress: network.networkAddress,
    lanBroadcastAddress: network.broadcastAddress,
    dhcpPoolStart: numberToIpv4(network.network + 2),
    dhcpPoolEnd: numberToIpv4(network.broadcast - 1),
    installHotspot: profile.wifiVouchers === true,
  };
}
