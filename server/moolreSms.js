const moolreSmsUrl = "https://api.moolre.com/open/sms/send";
const moolreSmsStatusUrl = "https://api.moolre.com/open/sms/status";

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

    async getBalance() {
      let response;
      try {
        response = await fetchImpl(moolreSmsStatusUrl, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-API-VASKEY": vasKey,
          },
          body: JSON.stringify({ type: 2 }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        throw new Error("Moolre SMS balance request failed.");
      }

      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error("Moolre returned an invalid SMS balance response.");
      }

      const rawBalance = payload?.data?.balance;
      const balance = typeof rawBalance === "number" ? rawBalance : Number(rawBalance);
      if (
        !response.ok ||
        payload?.status !== 1 ||
        rawBalance === null ||
        rawBalance === undefined ||
        rawBalance === "" ||
        !Number.isFinite(balance) ||
        balance < 0
      ) {
        throw new Error("Moolre did not return a valid SMS balance.");
      }

      return {
        balance,
        unit: "credits",
        code: typeof payload?.code === "string" ? payload.code : null,
        checkedAt: new Date().toISOString(),
      };
    },
  };
}
