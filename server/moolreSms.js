const moolreSmsUrl = "https://api.moolre.com/open/sms/send";

export function createMoolreSmsSender({
  vasKey = process.env.MOOLRE_SMS_VAS_KEY,
  senderId = process.env.MOOLRE_SMS_SENDER_ID,
  fetchImpl = globalThis.fetch,
} = {}) {
  const hasVasKey = typeof vasKey === "string" && vasKey.trim().length > 0;
  const normalizedSenderId = typeof senderId === "string" ? senderId.trim() : "";
  const hasSenderId = normalizedSenderId.length > 0;

  if (!hasVasKey && !hasSenderId) return undefined;
  if (!hasVasKey || !hasSenderId) {
    throw new Error("MOOLRE_SMS_VAS_KEY and MOOLRE_SMS_SENDER_ID must both be configured.");
  }
  if (!/^[A-Za-z0-9]{1,11}$/.test(normalizedSenderId)) {
    throw new Error("MOOLRE_SMS_SENDER_ID must be 1 to 11 letters or numbers.");
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("A fetch implementation is required for Moolre SMS.");
  }

  return {
    async send({ to, message, idempotencyKey }) {
      if (
        typeof to !== "string" ||
        !/^\+233\d{9}$/.test(to) ||
        typeof message !== "string" ||
        message.trim().length === 0 ||
        typeof idempotencyKey !== "string" ||
        !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)
      ) {
        throw new Error("Invalid Moolre SMS request.");
      }

      let response;
      try {
        response = await fetchImpl(moolreSmsUrl, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-API-VASKEY": vasKey,
            "X-Moolre-Http-Status": "strict",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({
            type: 1,
            senderid: normalizedSenderId,
            messages: [{
              recipient: to,
              message,
              ref: idempotencyKey,
            }],
          }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        throw new Error("Moolre SMS request failed.");
      }

      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error("Moolre returned an invalid SMS response.");
      }
      if (!response.ok || payload?.status !== 1 || payload?.code !== "SMS01") {
        throw new Error("Moolre did not accept the SMS request.");
      }
      return { sent: true };
    },
  };
}
