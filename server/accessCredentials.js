import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from "node:crypto";

const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const digits = "0123456789";
const alphabet = `${letters}${digits}`;

function createLoginValue() {
  let value = letters[randomInt(letters.length)] + digits[randomInt(digits.length)];
  for (let index = 2; index < 8; index += 1) {
    value += alphabet[randomInt(alphabet.length)];
  }
  return value;
}

function createPasswordValue() {
  let value = letters[randomInt(letters.length)] + digits[randomInt(digits.length)];
  for (let index = 2; index < 16; index += 1) {
    value += alphabet[randomInt(alphabet.length)];
  }
  return value;
}

export function createAccessCredentials() {
  const username = createLoginValue();
  let password;
  do {
    password = createPasswordValue();
  } while (password === username);
  return {
    username,
    password,
  };
}

function encryptionKey(secret) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("ACCESS_CREDENTIAL_ENCRYPTION_KEY must contain at least 32 characters.");
  }
  return createHash("sha256").update(secret, "utf8").digest();
}

export function encryptAccessCredentials(credentials, secret, reference) {
  const key = encryptionKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(reference, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(credentials), "utf8"),
    cipher.final(),
  ]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64url")).join(".");
}

export function decryptAccessCredentials(encrypted, secret, reference) {
  const [encodedIv, encodedTag, encodedCiphertext, ...extra] = String(encrypted ?? "").split(".");
  if (!encodedIv || !encodedTag || !encodedCiphertext || extra.length > 0) {
    throw new Error("Stored access credentials are invalid.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(secret),
    Buffer.from(encodedIv, "base64url"),
  );
  decipher.setAAD(Buffer.from(reference, "utf8"));
  decipher.setAuthTag(Buffer.from(encodedTag, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encodedCiphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
  const credentials = JSON.parse(plaintext);
  if (
    typeof credentials.username !== "string" ||
    !/^[A-Z0-9]{8}$/.test(credentials.username) ||
    typeof credentials.password !== "string" ||
    !/^[A-Z0-9]{8,16}$/.test(credentials.password)
  ) {
    throw new Error("Stored access credentials are invalid.");
  }
  return credentials;
}
