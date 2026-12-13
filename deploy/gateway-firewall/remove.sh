#!/bin/sh
set -eu

if [ "$#" -ne 1 ] || [ "$1" != "--remove" ]; then
    echo "Usage: $0 --remove" >&2
    exit 2
fi
if [ "$(id -u)" -ne 0 ]; then
    echo "Run this command as root." >&2
    exit 1
fi
command -v nft >/dev/null 2>&1 || {
    echo "nft is required." >&2
    exit 1
}

if nft list table inet xlink_gateway >/dev/null 2>&1; then
    nft delete table inet xlink_gateway
    echo "Removed only the inet xlink_gateway table."
else
    echo "The inet xlink_gateway table is not installed."
fi
