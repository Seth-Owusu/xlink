import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getRouterOnboardingSteps,
  routerOnboardingPollIntervalMs,
  startRouterOnboardingPolling,
} from "../../src/routerOnboardingStatus.js";

test("router onboarding status keeps enrollment, handshake, and management connectivity independent", () => {
  const waiting = getRouterOnboardingSteps({});
  assert.deepEqual(
    waiting.steps.map(({ state }) => state),
    ["active", "pending", "pending", "pending"],
  );

  const enrolled = getRouterOnboardingSteps({ enrollmentStatus: "registered" });
  assert.deepEqual(
    enrolled.steps.map(({ state }) => state),
    ["complete", "complete", "pending", "pending"],
  );

  const connected = getRouterOnboardingSteps({
    enrollmentStatus: "registered",
    gatewayStatus: "connected",
    managementStatus: "offline",
  });
  assert.deepEqual(
    connected.steps.map(({ state }) => state),
    ["complete", "complete", "complete", "pending"],
  );

  const managed = getRouterOnboardingSteps({
    enrollmentStatus: "registered",
    gatewayStatus: "connected",
    managementStatus: "online",
  });
  assert.ok(managed.steps.every(({ state }) => state === "complete"));
});

test("router onboarding reports installation failure separately from connection status", () => {
  const result = getRouterOnboardingSteps({
    enrollmentStatus: "unregistered",
    gatewayStatus: "connected",
    managementStatus: "online",
    installationError: "The gateway is unavailable.",
  });

  assert.equal(result.steps[1].state, "pending");
  assert.equal(result.steps[2].state, "complete");
  assert.equal(result.steps[3].state, "complete");
  assert.deepEqual(result.installationFailure, {
    state: "error",
    message: "The gateway is unavailable.",
  });
});

test("router onboarding polling refreshes immediately and every five seconds until stopped", () => {
  let intervalCallback;
  let intervalDelay;
  let clearedId;
  let refreshCount = 0;
  const stop = startRouterOnboardingPolling(
    () => { refreshCount += 1; },
    (callback, delayMs) => {
      intervalCallback = callback;
      intervalDelay = delayMs;
      return 42;
    },
    (intervalId) => { clearedId = intervalId; },
  );

  assert.equal(refreshCount, 1);
  assert.equal(intervalDelay, routerOnboardingPollIntervalMs);
  assert.equal(intervalDelay, 5_000);
  intervalCallback();
  assert.equal(refreshCount, 2);

  stop();
  assert.equal(clearedId, 42);
  intervalCallback();
  assert.equal(refreshCount, 2);
});
