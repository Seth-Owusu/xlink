import express from "express";
import { rateLimit } from "express-rate-limit";
import { requireAdmin } from "./admin.js";
import { HttpError } from "./errors.js";

const managementRoles = new Set(["owner", "administrator"]);

function requireManagementRole(req, _res, next) {
  if (!managementRoles.has(req.admin?.role)) {
    next(new HttpError(403, "Only owners and administrators can perform this system health action."));
    return;
  }
  next();
}

export function createSystemHealthRouter({
  userRepository,
  systemHealthService,
} = {}) {
  if (!systemHealthService) {
    throw new Error("systemHealthService is required.");
  }
  const router = express.Router();

  const manualCheckLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 12,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: { status: 429, message: "Too many manual health checks. Wait a moment and retry." } },
  });

  const testNotificationLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: { status: 429, message: "Too many test notifications. Please wait before trying again." } },
  });

  router.use(requireAdmin(userRepository));
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/overview", async (req, res, next) => {
    try {
      res.json(await systemHealthService.getOverview(req.admin.role));
    } catch (error) {
      next(error);
    }
  });

  router.get("/services", async (req, res, next) => {
    try {
      res.json(await systemHealthService.getServices(req.admin.role));
    } catch (error) {
      next(error);
    }
  });

  router.get("/infrastructure", async (req, res, next) => {
    try {
      res.json(await systemHealthService.getInfrastructure(req.admin.role));
    } catch (error) {
      next(error);
    }
  });

  router.get("/routers", async (req, res, next) => {
    try {
      res.json(await systemHealthService.getRouters(req.admin.role));
    } catch (error) {
      next(error);
    }
  });

  router.get("/routers/:routerId", async (req, res, next) => {
    try {
      const detail = await systemHealthService.getRouterDetail(req.params.routerId);
      if (!detail) throw new HttpError(404, "Router not found.");
      res.json(detail);
    } catch (error) {
      next(error);
    }
  });

  router.post(
    "/routers/:routerId/actions",
    requireManagementRole,
    manualCheckLimiter,
    async (req, res, next) => {
      try {
        const body = req.body;
        if (
          !body ||
          typeof body !== "object" ||
          Array.isArray(body) ||
          typeof body.action !== "string" ||
          Object.keys(body).some((k) => k !== "action")
        ) {
          throw new HttpError(400, "Provide a valid router diagnostic action.");
        }
        const result = await systemHealthService.performRouterAction(
          req.params.routerId,
          body.action,
          req.admin,
          req.ip,
        );
        if (!result) throw new HttpError(404, "Router not found.");
        res.json(result);
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(400, error?.message || "Unable to complete router action."));
      }
    },
  );

  router.get("/alerts", async (req, res, next) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : "all";
      const severity = typeof req.query.severity === "string" ? req.query.severity : "all";
      const componentKey = typeof req.query.componentKey === "string" ? req.query.componentKey.slice(0, 80) : "";
      const alerts = await systemHealthService.listAlerts({
        status,
        severity,
        componentKey,
        limit: Number(req.query.limit) || 100,
      });
      res.json({ alerts });
    } catch (error) {
      next(error);
    }
  });

  router.post("/alerts/:id/acknowledge", requireManagementRole, async (req, res, next) => {
    try {
      const updated = await systemHealthService.acknowledgeAlert(req.params.id, req.admin);
      if (!updated) throw new HttpError(404, "Open alert not found.");
      res.json({ alert: updated });
    } catch (error) {
      next(error);
    }
  });

  router.post("/alerts/:id/resolve", requireManagementRole, async (req, res, next) => {
    try {
      const updated = await systemHealthService.resolveAlert(req.params.id, req.admin);
      if (!updated) throw new HttpError(404, "Active alert not found.");
      res.json({ alert: updated });
    } catch (error) {
      next(error);
    }
  });

  router.get("/alerts/preferences", async (_req, res, next) => {
    try {
      res.json({ preferences: await systemHealthService.loadPreferences() });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/alerts/preferences", requireManagementRole, async (req, res, next) => {
    try {
      const preferences = await systemHealthService.savePreferences(req.body);
      res.json({ preferences });
    } catch (error) {
      next(new HttpError(400, error?.message || "Invalid alert preferences."));
    }
  });

  router.get("/history", async (req, res, next) => {
    try {
      const componentKey = typeof req.query.componentKey === "string" ? req.query.componentKey.slice(0, 80) : "";
      const status = typeof req.query.status === "string" ? req.query.status : "";
      const range = ["24h", "7d", "30d"].includes(req.query.range) ? req.query.range : "24h";
      const data = await systemHealthService.getHistory({
        componentKey,
        status,
        range,
        limit: Number(req.query.limit) || 200,
      });
      res.json(data);
    } catch (error) {
      next(error);
    }
  });

  router.post("/check", requireManagementRole, manualCheckLimiter, async (req, res, next) => {
    try {
      const snapshot = await systemHealthService.runChecks({
        forcePersist: true,
        actorRole: req.admin.role,
      });
      const activeAlerts = await systemHealthService.countActiveAlerts();
      res.json({
        summary: {
          ...snapshot.summary,
          activeAlerts,
        },
        components: snapshot.components,
        routers: snapshot.routers,
        preferences: snapshot.preferences,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    "/test-notification",
    requireManagementRole,
    testNotificationLimiter,
    async (req, res, next) => {
      try {
        const body = req.body;
        if (
          !body ||
          typeof body !== "object" ||
          Array.isArray(body) ||
          typeof body.channel !== "string" ||
          body.confirmed !== true ||
          Object.keys(body).some((k) => !["channel", "recipient", "confirmed"].includes(k))
        ) {
          throw new HttpError(400, "Confirmation and a valid notification channel are required.");
        }
        const result = await systemHealthService.sendTestNotification({
          channel: body.channel,
          recipient: typeof body.recipient === "string" ? body.recipient.trim() : undefined,
          admin: req.admin,
        });
        res.json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(400, error?.message || "Failed to send test notification."));
      }
    },
  );

  return router;
}
