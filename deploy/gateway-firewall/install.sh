#!/bin/sh
set -eu

usage() {
    echo "Usage: $0 --check|--apply [wireguard-interface]" >&2
    exit 2
}

[ "$#" -ge 1 ] && [ "$#" -le 2 ] || usage
mode=$1
interface=${2:-${XLINK_WG_INTERFACE:-wg0}}

case "$mode" in
    --check|--apply) ;;
    *) usage ;;
esac
case "$interface" in
    ""|*[!A-Za-z0-9_.-]*) echo "Invalid WireGuard interface name." >&2; exit 2 ;;
esac
[ "${#interface}" -le 15 ] || {
    echo "WireGuard interface name exceeds the Linux interface limit." >&2
    exit 2
}

if [ "$(id -u)" -ne 0 ]; then
    echo "Run this command as root." >&2
    exit 1
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ruleset="$script_dir/xlink-gateway.nft"
command -v nft >/dev/null 2>&1 || {
    echo "nft is required." >&2
    exit 1
}
command -v ip >/dev/null 2>&1 || {
    echo "ip is required to verify the interface." >&2
    exit 1
}
ip link show dev "$interface" >/dev/null 2>&1 || {
    echo "WireGuard interface '$interface' does not exist." >&2
    exit 1
}

temporary_ruleset=$(mktemp)
trap 'rm -f "$temporary_ruleset"' EXIT HUP INT TERM
sed "s/define wg_iface = \"wg0\"/define wg_iface = \"$interface\"/" \
    "$ruleset" > "$temporary_ruleset"

nft --check --file "$temporary_ruleset"
if [ "$mode" = "--check" ]; then
    echo "Ruleset syntax and interface checks passed; no firewall changes made."
    exit 0
fi

if nft list table inet xlink_gateway >/dev/null 2>&1; then
    echo "The inet xlink_gateway table already exists; refusing to replace it." >&2
    exit 1
fi
nft --file "$temporary_ruleset"
echo "Installed the XLINK forwarding guard in inet xlink_gateway."
