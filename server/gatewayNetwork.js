import { isIP } from "node:net";

function ipv4ToNumber(address) {
  if (isIP(address) !== 4) return null;
  return address.split(".").reduce((value, part) => (value * 256) + Number(part), 0);
}

function numberToIpv4(value) {
  return [
    (value >>> 24) & 255,
    (value >>> 16) & 255,
    (value >>> 8) & 255,
    value & 255,
  ].join(".");
}

export function parseIpv4Cidr(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(1[6-9]|2\d|30)$/.exec(value);
  if (!match) return null;

  const address = ipv4ToNumber(match[1]);
  const prefix = Number(match[2]);
  if (address === null) return null;

  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const network = (address & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return {
    prefix,
    network,
    broadcast,
    networkAddress: numberToIpv4(network),
    broadcastAddress: numberToIpv4(broadcast),
  };
}

export function* usableGatewayPeerAddresses(tunnelCidr, gatewayAddress) {
  const network = parseIpv4Cidr(tunnelCidr);
  const gateway = ipv4ToNumber(gatewayAddress);
  if (!network || gateway === null) return;
  for (let candidate = network.network + 1; candidate < network.broadcast; candidate += 1) {
    if (candidate !== gateway) yield numberToIpv4(candidate);
  }
}

export function isUsableGatewayPeerAddress(address, tunnelCidr, gatewayAddress) {
  const network = parseIpv4Cidr(tunnelCidr);
  const candidate = ipv4ToNumber(address);
  const gateway = ipv4ToNumber(gatewayAddress);
  return Boolean(
    network &&
    candidate !== null &&
    gateway !== null &&
    candidate >= network.network &&
    candidate <= network.broadcast &&
    candidate !== network.network &&
    candidate !== network.broadcast &&
    candidate !== gateway,
  );
}

export function assertGatewayTunnelNetwork(tunnelCidr, gatewayAddress) {
  const network = parseIpv4Cidr(tunnelCidr);
  if (
    !network ||
    !isUsableGatewayPeerAddress(gatewayAddress, tunnelCidr, network.networkAddress)
  ) {
    throw new Error("ROUTER_GATEWAY_TUNNEL_CIDR and ROUTER_GATEWAY_TUNNEL_ADDRESS must define a valid IPv4 gateway subnet.");
  }
}
