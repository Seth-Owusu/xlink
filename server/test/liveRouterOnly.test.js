import assert from "node:assert/strict";
import { test } from "node:test";
import request from "supertest";
import { createApp } from "../app.js";

test("the product simulator API is not mounted", async () => {
  const response = await request(createApp()).get("/api/admin/simulation/status");

  assert.equal(response.status, 404);
});
