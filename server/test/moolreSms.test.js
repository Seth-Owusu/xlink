import assert from "node:assert/strict";
import { test } from "node:test";
import { createMoolreSmsSender } from "../moolreSms.js";

test("Moolre sender posts a correlated SMS and accepts only the documented success response", async () => {
  let request;
  const sender = createMoolreSmsSender({
    vasKey: "test-vas-key",
    senderId: "XLINK",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return new Response(JSON.stringify({ status: 1, code: "SMS01" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const result = await sender.send({
    to: "+233209876543",
    message: "Your Wi-Fi login is ready.",
    idempotencyKey: "XL-1700000000000-0123456789abcdef",
  });

  assert.deepEqual(result, { sent: true });
  assert.equal(request.url, "https://api.moolre.com/open/sms/send");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.headers["X-API-VASKEY"], "test-vas-key");
  assert.equal(request.options.headers["X-Moolre-Http-Status"], "strict");
  assert.equal(
    request.options.headers["Idempotency-Key"],
    "XL-1700000000000-0123456789abcdef",
  );
  assert.deepEqual(JSON.parse(request.options.body), {
    type: 1,
    senderid: "XLINK",
    messages: [{
      recipient: "+233209876543",
      message: "Your Wi-Fi login is ready.",
      ref: "XL-1700000000000-0123456789abcdef",
    }],
  });
});

test("Moolre rejection and network failures never report SMS success", async () => {
  const rejectedSender = createMoolreSmsSender({
    vasKey: "test-vas-key",
    senderId: "XLINK",
    fetchImpl: async () => new Response(JSON.stringify({
      status: 0,
      code: "ASMS07",
      message: "Provider detail must not be surfaced.",
    }), { status: 400 }),
  });
  const request = {
    to: "+233209876543",
    message: "Your Wi-Fi login is ready.",
    idempotencyKey: "XL-1700000000000-0123456789abcdef",
  };

  await assert.rejects(rejectedSender.send(request), (error) => {
    assert.equal(error.message, "Moolre did not accept the SMS request.");
    assert.doesNotMatch(error.message, /Provider detail/);
    return true;
  });

  const failedSender = createMoolreSmsSender({
    vasKey: "test-vas-key",
    senderId: "XLINK",
    fetchImpl: async () => {
      throw new Error("Transport details must not be surfaced.");
    },
  });
  await assert.rejects(failedSender.send(request), {
    message: "Moolre SMS request failed.",
  });
});

test("Moolre sender remains unconfigured when credentials are absent and rejects partial setup", () => {
  assert.equal(createMoolreSmsSender({
    vasKey: "",
    senderId: "",
  }), undefined);
  assert.throws(
    () => createMoolreSmsSender({ vasKey: "test-vas-key", senderId: "" }),
    /MOOLRE_SMS_VAS_KEY and MOOLRE_SMS_SENDER_ID/,
  );
});
