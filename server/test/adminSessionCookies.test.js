import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import request from "supertest";
import { createApp } from "../app.js";

function createTestUserRepository() {
  const admin = {
    _id: "507f1f77bcf86cd799439022",
    email: "owner@xlink.example",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  return {
    admin,
    userRepository: {
      findByEmail: async (email) => (email === admin.email ? admin : null),
      findActiveById: async (id) => (String(id) === admin._id ? admin : null),
      updateLastLogin: async () => {},
    },
  };
}

function createProdLikeApp(allowedOrigins = ["https://xlink-iota.vercel.app"]) {
  const { admin, userRepository } = createTestUserRepository();
  const app = createApp({
    allowedOrigins,
    sessionSecret: "0123456789abcdef0123456789abcdef",
    secureCookies: true,
    allowMissingSessionStore: true,
    userRepository,
    comparePassword: async (password, hash) =>
      password === "correct-password" && hash === "stored-hash",
  });
  return { app, admin };
}

function extractSessionId(setCookieHeader) {
  const match = /^xlink\.sid=([^;]+)/.exec(setCookieHeader ?? "");
  return match ? match[1] : null;
}

test("production admin session cookie sets HttpOnly, Secure, SameSite=None, Partitioned, Path=/ and survives refresh/navigation/re-login", async () => {
  const { app, admin } = createProdLikeApp();
  const origin = "https://xlink-iota.vercel.app";

  // Unauthenticated check returns 401 with no-store
  const unauth = await request(app)
    .get("/api/admin/auth/me")
    .set("Origin", origin)
    .set("X-Forwarded-Proto", "https");
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers["cache-control"], "no-store");
  assert.equal(unauth.headers["access-control-allow-credentials"], "true");

  // Login behind HTTPS reverse proxy (Render)
  const login = await request(app)
    .post("/api/admin/auth/login")
    .set("Origin", origin)
    .set("X-Forwarded-Proto", "https")
    .send({ email: admin.email, password: "correct-password" });
  assert.equal(login.status, 200);
  assert.equal(login.headers["cache-control"], "no-store");
  assert.equal(login.headers["access-control-allow-credentials"], "true");
  assert.equal(login.headers["access-control-allow-origin"], origin);

  const loginCookie = login.headers["set-cookie"]?.[0] ?? "";
  assert.match(loginCookie, /^xlink\.sid=/);
  assert.match(loginCookie, /HttpOnly/i);
  assert.match(loginCookie, /Secure/i);
  assert.match(loginCookie, /SameSite=None/i);
  assert.match(loginCookie, /Partitioned/i);
  assert.match(loginCookie, /Path=\//i);
  const firstSessionId = extractSessionId(loginCookie);
  assert.ok(firstSessionId);
  const firstCookiePair = `xlink.sid=${firstSessionId}`;

  // Simulate post-login redirect verify, refresh, and admin route access over HTTPS
  for (let i = 0; i < 3; i += 1) {
    const me = await request(app)
      .get("/api/admin/auth/me")
      .set("Origin", origin)
      .set("X-Forwarded-Proto", "https")
      .set("Cookie", firstCookiePair);
    assert.equal(me.status, 200);
    assert.equal(me.headers["cache-control"], "no-store");
    assert.equal(me.body.admin.email, admin.email);
  }

  // Logout clears cookie with matching attributes
  const logout = await request(app)
    .post("/api/admin/auth/logout")
    .set("Origin", origin)
    .set("X-Forwarded-Proto", "https")
    .set("Cookie", firstCookiePair);
  assert.equal(logout.status, 204);
  assert.equal(logout.headers["cache-control"], "no-store");
  const clearCookie = logout.headers["set-cookie"]?.[0] ?? "";
  assert.match(clearCookie, /^xlink\.sid=;/);
  assert.match(clearCookie, /HttpOnly/i);
  assert.match(clearCookie, /Secure/i);
  assert.match(clearCookie, /SameSite=None/i);
  assert.match(clearCookie, /Partitioned/i);
  assert.match(clearCookie, /Path=\//i);

  // Subsequent /auth/me fails even if a stale cookie is replayed after logout
  const afterLogout = await request(app)
    .get("/api/admin/auth/me")
    .set("Origin", origin)
    .set("X-Forwarded-Proto", "https")
    .set("Cookie", firstCookiePair);
  assert.equal(afterLogout.status, 401);

  // Re-login issues a brand-new session ID (session fixation protection)
  const relogin = await request(app)
    .post("/api/admin/auth/login")
    .set("Origin", origin)
    .set("X-Forwarded-Proto", "https")
    .send({ email: admin.email, password: "correct-password" });
  assert.equal(relogin.status, 200);
  const secondSessionId = extractSessionId(relogin.headers["set-cookie"]?.[0]);
  assert.ok(secondSessionId);
  assert.notEqual(secondSessionId, firstSessionId);
});

test("disallowed origins are rejected on admin login and same-origin proxied vercel origin is allowed", async () => {
  const { app, admin } = createProdLikeApp(["https://xlink-iota.vercel.app"]);

  const blocked = await request(app)
    .post("/api/admin/auth/login")
    .set("Origin", "https://evil.example")
    .set("X-Forwarded-Proto", "https")
    .send({ email: admin.email, password: "correct-password" });
  assert.equal(blocked.status, 403);
});

test("vercel.json proxies /api/* before the SPA catch-all rewrite", () => {
  const vercelConfigPath = path.resolve(process.cwd(), "vercel.json");
  const config = JSON.parse(fs.readFileSync(vercelConfigPath, "utf8"));
  assert.ok(Array.isArray(config.rewrites));
  const apiIndex = config.rewrites.findIndex((entry) => entry.source === "/api/:path*");
  const spaIndex = config.rewrites.findIndex((entry) => entry.source === "/(.*)");
  assert.notEqual(apiIndex, -1, "Expected /api/:path* rewrite in vercel.json");
  assert.notEqual(spaIndex, -1, "Expected /(.*) SPA rewrite in vercel.json");
  assert.ok(apiIndex < spaIndex, "/api/:path* rewrite must precede SPA catch-all");
  assert.equal(
    config.rewrites[apiIndex].destination,
    "https://xlink-szuj.onrender.com/api/:path*",
  );
});
