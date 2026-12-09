import "server-only";

export type SmsProviderResult = {
  success: boolean;
  status?: number;
  response?: string;
  error?: string;
  errorCode?: "configuration" | "invalid_recipient" | "provider_rejected" | "timeout" | "network";
  providerMessageId?: string;
};

export function normalizeKenyanMsisdn(value: string): string {
  const digits = value.replace(/\\D/g, "");
  if (digits.startsWith("00")) return digits.slice(2);
  if (digits.startsWith("254")) return digits;
  if (digits.startsWith("0")) return `254${digits.slice(1)}`;
  if (digits.length === 9) return `254${digits}`;
  return digits;
}

/**
 * Temporary SMS gateway: TalkSasa.
 * Existing call sites retain the legacy function name to keep this a provider-only swap.
 */
export async function sendAirTouchSms(
  msisdn: string,
  message: string,
): Promise<SmsProviderResult> {
  const apiKey = (process.env.TALKSASA_API_KEY || "").trim();
  const senderId = (process.env.TALKSASA_SENDER_ID || "TALK-SASA").trim();
  const apiUrl = (process.env.TALKSASA_API_URL || "https://bulksms.talksasa.com/api/v3/sms/send").trim();

  if (!apiKey) {
    console.error("TalkSasa runtime configuration missing: TALKSASA_API_KEY");
    return {
      success: false,
      errorCode: "configuration",
      error: "TalkSasa API key is not configured on the server. No SMS was sent.",
    };
  }

  const recipient = normalizeKenyanMsisdn(msisdn);
  if (!/^254[17]\\d{8}$/.test(recipient)) {
    return {
      success: false,
      errorCode: "invalid_recipient",
      error: "Invalid Kenyan mobile number. Use 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX / 2541XXXXXXXX.",
    };
  }

  try {
    const response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify({
        recipient,
        sender_id: senderId,
        type: "plain",
        message,
      }),
    });

    const rawBody = (await response.text()).slice(0, 1500);
    const safeBody = rawBody.replaceAll(apiKey, "[redacted]");
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      // Keep the provider response for the SMS history.
    }

    const statusText = String(parsed.status || "").toLowerCase();
    const providerMessageId =
      parsed.id == null
        ? (parsed.message_id == null ? undefined : String(parsed.message_id))
        : String(parsed.id);
    const accepted = response.ok && (
      statusText === "success" ||
      statusText === "queued" ||
      parsed.success === true
    );

    const providerError = [
      parsed.error,
      parsed.message,
      parsed.description,
      parsed.errors,
    ].find((value) => value != null);
    const errorText = typeof providerError === "string"
      ? providerError
      : providerError != null
        ? JSON.stringify(providerError)
        : "";

    return {
      success: accepted,
      status: response.status,
      response: safeBody,
      providerMessageId,
      ...(!accepted
        ? {
            errorCode: "provider_rejected" as const,
            error: errorText || `TalkSasa did not accept the SMS (HTTP ${response.status}).`,
          }
        : {}),
    };
  } catch (error) {
    const timedOut = error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      success: false,
      errorCode: timedOut ? "timeout" : "network",
      error: timedOut
        ? "TalkSasa did not respond within 30 seconds. Check SMS history before retrying to avoid duplicates."
        : "Could not reach TalkSasa. No provider acceptance was received; check SMS history before retrying.",
    };
  }
}
