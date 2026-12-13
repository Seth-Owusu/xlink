import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAccessCredentials,
  decryptAccessCredentials,
  encryptAccessCredentials,
} from "../accessCredentials.js";

test("generated access credentials use a stronger password and encrypt for payment SMS", () => {
  const credentials = createAccessCredentials();
  assert.match(credentials.username, /^[A-Z0-9]{8}$/);
  assert.match(credentials.password, /^[A-Z0-9]{16}$/);
  assert.match(credentials.username, /[A-Z]/);
  assert.match(credentials.username, /\d/);
  assert.match(credentials.password, /[A-Z]/);
  assert.match(credentials.password, /\d/);

  const encrypted = encryptAccessCredentials(
    credentials,
    "test-credential-encryption-key-at-least-32",
    "XL-reference",
  );
  assert.notEqual(encrypted, JSON.stringify(credentials));
  assert.deepEqual(
    decryptAccessCredentials(encrypted, "test-credential-encryption-key-at-least-32", "XL-reference"),
    credentials,
  );
  assert.throws(() =>
    decryptAccessCredentials(encrypted, "test-credential-encryption-key-at-least-32", "different-reference"),
  );
});

test("existing eight-character passwords remain decryptable", () => {
  const credentials = { username: "AB123456", password: "CD123456" };
  const encrypted = encryptAccessCredentials(
    credentials,
    "test-credential-encryption-key-at-least-32",
    "legacy-reference",
  );

  assert.deepEqual(
    decryptAccessCredentials(encrypted, "test-credential-encryption-key-at-least-32", "legacy-reference"),
    credentials,
  );
});
