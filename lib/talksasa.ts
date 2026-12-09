import "server-only";
import { createHash } from "node:crypto";

export type SmsProviderResult = {
  success: boolean;
  status?: number;
  response?: string;
  error?: string;
  errorCode?: "configuration" | "invalid_recipient" | "provider_rejected" | "timeout" | "network";
  providerMessageId?: string;
};

export function normalizeKenyanMsisdn(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.startsWith("00")) return digits.slice(2);
  if (digits.startsWith("254")) return digits;
  if (digits.startsWith("0")) return "254" + digits.slice(1);
  if (digits.length === 9) return "254" + digits;
  return digits;
}

/** AirTouch SMS gateway. The legacy export name is retained for existing call sites. */
export async function sendTalkSasaSms(msisdn: string, message: string): Promise<SmsProviderResult> {
  const baseUrl = (process.env.AIRTOUCH_API_URL || "").trim();
  const issn = (process.env.AIRTOUCH_ISSN || "SAUTI_TAMU").trim();
  const username = (process.env.AIRTOUCH_USERNAME || "").trim();
  const apiKey = (process.env.AIRTOUCH_API_KEY || "").trim();
  const missing = [
    !baseUrl && "AIRTOUCH_API_URL",
    !username && "AIRTOUCH_USERNAME",
    !apiKey && "AIRTOUCH_API_KEY",
  ].filter(Boolean) as string[];

  if (missing.length) {
    console.error("AirTouch runtime configuration missing:", missing);
    return {
      success: false,
      errorCode: "configuration",
      error: "AirTouch configuration is unavailable on this server instance (" + missing.join(", ") + "). No SMS was sent.",
    };
  }

  const recipient = normalizeKenyanMsisdn(msisdn);
  if (!/^254[17]\d{8}$/.test(recipient)) {
    return {
      success: false,
      errorCode: "invalid_recipient",
      error: "Invalid Kenyan mobile number. Use 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX / 2541XXXXXXXX.",
    };
  }

  const passwordHash = createHash("md5").update(apiKey, "utf8").digest("hex");
  try {
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        issn,
        msisdn: Number(recipient),
        text: message,
        username,
        password: passwordHash,
      }),
    });

    const rawBody = (await response.text()).slice(0, 1000);
    const safeBody = rawBody
      .replaceAll(username, "[redacted]")
      .replaceAll(apiKey, "[redacted]")
      .replaceAll(passwordHash, "[redacted]");

    let code: string | undefined;
    let description: string | undefined;
    let providerMessageId: string | undefined;
    try {
      const parsed = JSON.parse(rawBody) as {
        status_code?: string | number;
        status_desc?: string;
        message_id?: string | number | null;
      };
      code = parsed.status_code == null ? undefined : String(parsed.status_code);
      description = parsed.status_desc;
      providerMessageId = parsed.message_id == null ? undefined : String(parsed.message_id);
    } catch {
      // Keep the redacted response for diagnostics when it is not JSON.
    }

    const accepted = response.ok && code === "1000";
    if (!accepted) {
      const detail = code
        ? "AirTouch rejected the SMS (code " + code + (description ? ": " + description : "") + ")."
        : "AirTouch returned an unexpected response (HTTP " + response.status + ").";
      return {
        success: false,
        status: response.status,
        response: safeBody,
        providerMessageId,
        errorCode: "provider_rejected",
        error: detail,
      };
    }

    return {
      success: true,
      status: response.status,
      response: safeBody,
      providerMessageId,
    };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      success: false,
      errorCode: timedOut ? "timeout" : "network",
      error: timedOut
        ? "AirTouch did not respond within 15 seconds. Delivery is unknown; check SMS history before retrying to avoid duplicates."
        : "Could not reach AirTouch. No provider acceptance was received; check connectivity and SMS history before retrying.",
    };
  }
}
