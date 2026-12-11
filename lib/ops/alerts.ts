/**
 * Push alerts (MBH-343).
 *
 * OpenReply records problems in the dashboard, but nobody is told. This sends
 * them to a phone through ntfy.sh (install the ntfy app and subscribe to the
 * topic) and/or by email, at most once per alert kind per hour.
 *
 * Configuration (all optional; with none set, alerts are only logged):
 *   NTFY_TOPIC    topic name, e.g. "mbh-dm-alerts-3f9c1a". Pick something
 *                 unguessable: anyone who knows a public topic can read it.
 *   NTFY_SERVER   default https://ntfy.sh
 *   NTFY_TOKEN    access token, for a protected topic or a self-hosted server
 *   ALERT_EMAIL   address to email alerts to. Sent through EMAIL_SERVER (SMTP)
 *                 when set, otherwise through Resend (RESEND_API_KEY), from
 *                 EMAIL_FROM.
 */

import { getRedisConnection } from "@/lib/queue/client";

export type AlertKind =
  | "worker_down"
  | "token_refresh_failed"
  | "no_comment_events"
  | "send_failures"
  | "test";

export interface Alert {
  kind: AlertKind;
  title: string;
  message: string;
  /** ntfy priority: 3 default, 4 high, 5 urgent. */
  priority?: 3 | 4 | 5;
  /** Minimum gap between two alerts of this kind. Default one hour. */
  cooldownSeconds?: number;
}

export interface AlertResult {
  sent: boolean;
  /** Why nothing was sent, when sent is false. */
  reason?: "rate_limited" | "not_configured" | "delivery_failed";
  channels: string[];
}

export const ALERT_COOLDOWN_SECONDS = 60 * 60;

const cooldownKey = (kind: AlertKind) => `alerts:sent:${kind}`;

// The shared Redis client never gives up on a command while reconnecting
// (BullMQ needs maxRetriesPerRequest: null), so during a Redis outage a call
// would hang forever. Alerts must still go out then.
const REDIS_TIMEOUT_MS = 3000;

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function alertChannelsConfigured(env = process.env): string[] {
  const channels: string[] = [];
  if (env.NTFY_TOPIC) channels.push("ntfy");
  if (env.ALERT_EMAIL && (env.EMAIL_SERVER || env.RESEND_API_KEY)) {
    channels.push("email");
  }
  return channels;
}

async function sendNtfy(alert: Alert, env = process.env): Promise<void> {
  const server = (env.NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, "");
  const headers: Record<string, string> = {
    // Header values must be ASCII; the title is ours, so strip anything else.
    Title: alert.title.replace(/[^\x20-\x7e]/g, ""),
    Priority: String(alert.priority ?? 4),
    Tags: alert.kind === "test" ? "white_check_mark" : "warning",
  };
  if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${env.NTFY_TOKEN}`;

  const response = await fetch(
    `${server}/${encodeURIComponent(env.NTFY_TOPIC!)}`,
    { method: "POST", headers, body: alert.message }
  );
  if (!response.ok) {
    throw new Error(`ntfy responded ${response.status}`);
  }
}

async function sendEmail(alert: Alert, env = process.env): Promise<void> {
  const from = env.EMAIL_FROM ?? "OpenReply <alerts@example.com>";
  const subject = `[Comment-to-DM] ${alert.title}`;

  if (env.EMAIL_SERVER) {
    const nodemailer = await import("nodemailer");
    await nodemailer
      .createTransport(env.EMAIL_SERVER)
      .sendMail({ from, to: env.ALERT_EMAIL, subject, text: alert.message });
    return;
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [env.ALERT_EMAIL],
      subject,
      text: alert.message,
    }),
  });
  if (!response.ok) {
    throw new Error(`Resend responded ${response.status}`);
  }
}

/**
 * Send an alert on every configured channel, unless one of the same kind went
 * out within the last hour. Never throws: alerting must not break the code
 * path that noticed the problem.
 */
export async function sendAlert(alert: Alert): Promise<AlertResult> {
  const channels = alertChannelsConfigured();
  console.warn(`[Alert] ${alert.kind}: ${alert.title} — ${alert.message}`);

  if (channels.length === 0) {
    return { sent: false, reason: "not_configured", channels };
  }

  // Claim the hourly slot first, so concurrent callers send one alert, not two.
  let claimed: string | null;
  try {
    claimed = await withTimeout(
      getRedisConnection().set(
        cooldownKey(alert.kind),
        new Date().toISOString(),
        "EX",
        alert.cooldownSeconds ?? ALERT_COOLDOWN_SECONDS,
        "NX"
      ),
      REDIS_TIMEOUT_MS,
      "Alert cooldown"
    );
  } catch (error) {
    // Redis down is itself worth hearing about: send without the cooldown.
    console.error("[Alert] Cooldown check failed, sending anyway:", error);
    claimed = "OK";
  }
  if (claimed !== "OK") {
    return { sent: false, reason: "rate_limited", channels };
  }

  const delivered: string[] = [];
  const attempts: Array<[string, () => Promise<void>]> = [];
  if (channels.includes("ntfy")) attempts.push(["ntfy", () => sendNtfy(alert)]);
  if (channels.includes("email")) attempts.push(["email", () => sendEmail(alert)]);

  for (const [name, send] of attempts) {
    try {
      await send();
      delivered.push(name);
    } catch (error) {
      console.error(`[Alert] ${name} delivery failed:`, error);
    }
  }

  if (delivered.length === 0) {
    // Nothing went out, so free the slot and let the next check try again.
    await withTimeout(
      getRedisConnection().del(cooldownKey(alert.kind)),
      REDIS_TIMEOUT_MS,
      "Alert cooldown release"
    ).catch(() => undefined);
    return { sent: false, reason: "delivery_failed", channels };
  }
  return { sent: true, channels: delivered };
}
