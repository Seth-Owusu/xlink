export const routerOnboardingPollIntervalMs = 5_000;

export function getRouterOnboardingSteps({
  enrollmentStatus,
  gatewayStatus,
  managementStatus,
  installationError,
}) {
  const enrollmentReceived = enrollmentStatus === "registered";

  return {
    steps: [
      {
        id: "waiting",
        label: "Waiting for router",
        state: enrollmentReceived ? "complete" : "active",
      },
      {
        id: "enrollment",
        label: "Router enrollment received",
        state: enrollmentReceived ? "complete" : "pending",
      },
      {
        id: "wireguard",
        label: "WireGuard handshake established",
        state: gatewayStatus === "connected" ? "complete" : "pending",
      },
      {
        id: "management",
        label: "Management connectivity verified",
        state: managementStatus === "online" ? "complete" : "pending",
      },
    ],
    installationFailure: installationError
      ? { state: "error", message: installationError }
      : { state: "inactive", message: null },
  };
}

export function startRouterOnboardingPolling(
  refresh,
  setIntervalImpl = globalThis.setInterval,
  clearIntervalImpl = globalThis.clearInterval,
) {
  let active = true;
  const poll = () => {
    if (active) void refresh();
  };

  poll();
  const intervalId = setIntervalImpl(poll, routerOnboardingPollIntervalMs);
  return () => {
    active = false;
    clearIntervalImpl(intervalId);
  };
}
