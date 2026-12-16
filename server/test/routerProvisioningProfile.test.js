import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../errors.js";
import { validateRouterProvisioningProfile } from "../routerProvisioningProfile.js";

const confirmedBlankProfile = {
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

test("full provisioning derives an explicit DHCP LAN plan without accepting secret settings", () => {
  assert.deepEqual(validateRouterProvisioningProfile(confirmedBlankProfile), {
    routerState: "blank",
    installationMode: "full-provisioning",
    fullProvisioningConfirmed: true,
    internetPort: "ether1",
    lanInterfaces: ["ether2", "ether3"],
    lanCidr: "192.168.88.1/24",
    lanAddress: "192.168.88.1",
    lanPrefix: 24,
    lanNetworkAddress: "192.168.88.0",
    lanBroadcastAddress: "192.168.88.255",
    dhcpPoolStart: "192.168.88.2",
    dhcpPoolEnd: "192.168.88.254",
    installHotspot: false,
  });
});

test("full provisioning requires explicit blank-router confirmation and physical DHCP interfaces", () => {
  for (const profile of [
    { ...confirmedBlankProfile, fullProvisioningConfirmed: false },
    { ...confirmedBlankProfile, routerState: "working" },
    { ...confirmedBlankProfile, internetPort: "lte1" },
    { ...confirmedBlankProfile, lanInterfaces: ["ether1"] },
    { ...confirmedBlankProfile, lanInterfaces: ["ether2", "ETHER2"] },
    { ...confirmedBlankProfile, lanInterfaces: ["ether1; /system/reset"] },
  ]) {
    assert.throws(
      () => validateRouterProvisioningProfile(profile),
      (error) => error instanceof HttpError && error.status === 400,
    );
  }
});

test("full provisioning rejects invalid, tunnel-overlapping, or unsupported LAN service plans", () => {
  for (const profile of [
    { ...confirmedBlankProfile, lanCidr: "192.168.88.2/24" },
    { ...confirmedBlankProfile, lanCidr: "10.89.0.1/24" },
    { ...confirmedBlankProfile, lanCidr: "192.168.88.1/29" },
    { ...confirmedBlankProfile, pppoeLines: true },
    { ...confirmedBlankProfile, brandedPortal: true },
    { ...confirmedBlankProfile, officeNetwork: true },
  ]) {
    assert.throws(
      () => validateRouterProvisioningProfile(profile),
      (error) => error instanceof HttpError && error.status === 400,
    );
  }
});

test("connect-only remains the default and does not require full-provisioning fields", () => {
  assert.deepEqual(
    validateRouterProvisioningProfile({ routerState: "working", internetPort: "lte1" }),
    {
      routerState: "working",
      installationMode: "connect-only",
      internetPort: "lte1",
      lanInterfaces: [],
      lanCidr: "192.168.88.1/24",
    },
  );
});
