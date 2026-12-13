import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const deployPath = new URL("../../deploy/gateway-firewall/", import.meta.url);
const ruleset = await readFile(new URL("xlink-gateway.nft", deployPath), "utf8");
const installer = await readFile(new URL("install.sh", deployPath), "utf8");
const remover = await readFile(new URL("remove.sh", deployPath), "utf8");
const rulesetPath = fileURLToPath(new URL("xlink-gateway.nft", deployPath));
const nftAvailable = process.platform === "linux" &&
  process.getuid?.() === 0 &&
  spawnSync("nft", ["--version"], { encoding: "utf8" }).status === 0;

test("gateway ruleset drops all forwarded IPv4 and IPv6 traffic involving wg0", () => {
  assert.match(ruleset, /table inet xlink_gateway/);
  assert.match(ruleset, /type filter hook forward priority -10; policy accept;/);
  assert.match(ruleset, /iifname \$wg_iface oifname \$wg_iface counter drop/);
  assert.match(ruleset, /iifname \$wg_iface counter drop/);
  assert.match(ruleset, /oifname \$wg_iface counter drop/);
  assert.doesNotMatch(ruleset, /ct state|^\s*(?:iifname|oifname).* accept|masquerade|snat|dnat/im);
});

test("gateway ruleset leaves host services and unrelated firewall tables untouched", () => {
  assert.doesNotMatch(ruleset, /hook input|hook output|hook prerouting|hook postrouting/i);
  assert.doesNotMatch(ruleset, /flush ruleset|delete table|table ip |table ip6 /i);
  assert.match(ruleset, /table inet xlink_gateway/);
});

test("installer checks syntax and interface before adding only the dedicated table", () => {
  assert.match(installer, /nft --check --file/);
  assert.match(installer, /ip link show dev/);
  assert.match(installer, /nft list table inet xlink_gateway/);
  assert.match(installer, /nft --file "\$temporary_ruleset"/);
  assert.doesNotMatch(installer, /flush ruleset|systemctl restart|wg-quick down/i);
});

test("remover requires explicit confirmation and deletes only the dedicated table", () => {
  assert.match(remover, /--remove/);
  assert.match(remover, /nft delete table inet xlink_gateway/);
  assert.doesNotMatch(remover, /flush ruleset|delete table inet [^x]/i);
});

test("nft validates the ruleset syntax when running in Linux with nft installed", {
  skip: !nftAvailable && "Linux nftables validator is unavailable in this environment.",
}, () => {
  const result = spawnSync("nft", ["--check", "--file", rulesetPath], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
