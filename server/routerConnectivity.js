function classifyRouterOsError(error) {
  if (!error) return { status: "unavailable", reason: "RouterOS status is unavailable." };
  if (error.routerState === "authentication_failed") {
    return {
      status: "authentication_failed",
      reason: error.message || "RouterOS REST authentication failed.",
    };
  }
  if (error.routerState === "certificate_error") {
    return {
      status: "certificate_error",
      reason: error.message || "RouterOS TLS certificate validation failed.",
    };
  }
  if (
    error.diagnosticCode === "CONNECTION_TIMEOUT" ||
    error.status === 504 ||
    (typeof error.message === "string" && /timed out/i.test(error.message))
  ) {
    return {
      status: "timeout",
      reason: error.message || "RouterOS command timed out.",
    };
  }
  if (
    error.status === 503 &&
    typeof error.message === "string" &&
    /connector is unavailable/i.test(error.message)
  ) {
    return {
      status: "unavailable",
      reason: error.message,
    };
  }
  if (typeof error.message === "string" && /authentication failed|rejected/i.test(error.message)) {
    return {
      status: "authentication_failed",
      reason: error.message,
    };
  }
  if (typeof error.message === "string" && /certificate|tls/i.test(error.message)) {
    return {
      status: "certificate_error",
      reason: error.message,
    };
  }
  return {
    status: "disconnected",
    reason: error.message || "The MikroTik router is disconnected.",
  };
}

export function deriveTunnelStatus(
  gatewayRegistration,
  { now = new Date(), handshakeTtlSeconds = 120 } = {},
) {
  if (!gatewayRegistration) return "not_configured";
  if (gatewayRegistration.status === "revoked") return "revoked";
  if (
    gatewayRegistration.active === true &&
    gatewayRegistration.provisioningStatus === "provisioned" &&
    gatewayRegistration.status === "connected"
  ) {
    if ("lastHandshakeAt" in gatewayRegistration) {
      const handshakeRaw = gatewayRegistration.lastHandshakeAt;
      if (!handshakeRaw) return "offline";
      const handshakeMs = new Date(handshakeRaw).getTime();
      const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
      const ttlMs = Math.max(1, Number(handshakeTtlSeconds) || 120) * 1000;
      if (
        !Number.isFinite(handshakeMs) ||
        !Number.isFinite(nowMs) ||
        handshakeMs > nowMs + 30_000 ||
        nowMs - handshakeMs > ttlMs
      ) {
        return "offline";
      }
    }
    return "connected";
  }
  return "offline";
}

export function classifyRouterConnectivity({
  routerRecord,
  configuredTargetMatches = false,
  connectorConfigured = false,
  gatewayRegistration = null,
  connectionInfo = null,
  liveStatus = null,
  statusError = null,
  now = new Date(),
  handshakeTtlSeconds = 120,
} = {}) {
  const profileSaved = Boolean(routerRecord);
  const tunnelStatus = deriveTunnelStatus(gatewayRegistration, { now, handshakeTtlSeconds });
  const requiresVerifiedTunnel =
    Boolean(gatewayRegistration) || connectionInfo?.transport === "vps-proxy";

  const simulated = connectionInfo?.simulated === true;

  if (!connectorConfigured) {
    return {
      profileSaved,
      tunnelStatus,
      managementConnectionStatus: "not_configured",
      routerOsStatus: "unavailable",
      manageable: false,
      status: "unknown",
      simulated,
      managementReason: tunnelStatus === "connected"
        ? "WireGuard tunnel handshake is verified, but no management connector is configured."
        : "No management connector is configured.",
    };
  }

  if (!configuredTargetMatches) {
    return {
      profileSaved,
      tunnelStatus,
      managementConnectionStatus: "unmatched",
      routerOsStatus: "unknown",
      manageable: false,
      status: "unknown",
      simulated,
      managementReason: tunnelStatus === "connected"
        ? "WireGuard tunnel handshake is verified, but this router is not bound to the active management connector."
        : "This router is not bound to the active management connector.",
    };
  }

  const connectorExplicitlyDisconnected =
    connectionInfo?.connectorStatus === "disconnected" ||
    (statusError?.status === 503 &&
      typeof statusError?.message === "string" &&
      /connector is unavailable/i.test(statusError.message));

  if (connectorExplicitlyDisconnected) {
    return {
      profileSaved,
      tunnelStatus,
      managementConnectionStatus: "disconnected",
      routerOsStatus: "unavailable",
      manageable: false,
      status: "offline",
      simulated,
      managementReason: tunnelStatus === "connected"
        ? "WireGuard tunnel handshake is verified, but the management connector is disconnected."
        : "The management connector is disconnected.",
    };
  }

  if (liveStatus?.connected === true) {
    if (liveStatus.cached === true || liveStatus.stale === true) {
      return {
        profileSaved,
        tunnelStatus,
        managementConnectionStatus: "unknown",
        routerOsStatus: "unavailable",
        manageable: false,
        status: "offline",
        simulated,
        managementReason: "Cached management API status is not sufficient to report this router as connected.",
      };
    }
    if (requiresVerifiedTunnel && tunnelStatus !== "connected") {
      return {
        profileSaved,
        tunnelStatus,
        managementConnectionStatus: "connected",
        routerOsStatus: "authenticated",
        manageable: false,
        status: "offline",
        simulated,
        managementReason:
          tunnelStatus === "revoked"
            ? "WireGuard peer is revoked; router cannot be reported as connected."
            : tunnelStatus === "not_configured"
              ? "WireGuard tunnel registration is required in VPS proxy mode."
              : "WireGuard tunnel is not connected or its handshake is stale.",
      };
    }
    const enabled = routerRecord?.enabled !== false;
    return {
      profileSaved,
      tunnelStatus,
      managementConnectionStatus: "connected",
      routerOsStatus: "authenticated",
      manageable: profileSaved && enabled,
      status: profileSaved && enabled ? "online" : "offline",
      simulated,
      managementReason: enabled ? null : "Router profile is disabled.",
    };
  }

  const routerOsRespondedWithError =
    statusError?.routerState === "authentication_failed" ||
    statusError?.routerState === "certificate_error";
  const managementConnectionStatus =
    connectionInfo?.connectorStatus === "connected"
      ? "connected"
      : connectionInfo?.connectorStatus === "disconnected"
        ? "disconnected"
        : routerOsRespondedWithError
          ? "connected"
          : "unknown";

  if (statusError) {
    const classified = classifyRouterOsError(statusError);
    return {
      profileSaved,
      tunnelStatus,
      managementConnectionStatus:
        classified.status === "unavailable" ? "disconnected" : managementConnectionStatus,
      routerOsStatus: classified.status,
      manageable: false,
      status: "offline",
      simulated,
      managementReason: classified.reason,
    };
  }

  if (liveStatus?.connected === false) {
    const routerOsState = liveStatus.routerState;
    const routerOsStatus =
      routerOsState === "authentication_failed" || routerOsState === "certificate_error"
        ? routerOsState
        : "disconnected";
    return {
      profileSaved,
      tunnelStatus,
      managementConnectionStatus,
      routerOsStatus,
      manageable: false,
      status: "offline",
      simulated,
      managementReason:
        liveStatus.message ||
        liveStatus.unavailableReason ||
        "The MikroTik router did not confirm a RouterOS REST response.",
    };
  }

  return {
    profileSaved,
    tunnelStatus,
    managementConnectionStatus:
      connectionInfo?.connectorStatus === "connected" ? "connected" : "disconnected",
    routerOsStatus: "unavailable",
    manageable: false,
    status: "offline",
    simulated,
    managementReason: "Unable to retrieve a verified RouterOS response.",
  };
}
