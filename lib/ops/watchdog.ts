/**
 * Watchdog checks behind push alerts (MBH-343).
 *
 * The worker cannot report its own death, so something outside it has to
 * notice. /api/cron/watchdog runs these checks; schedule it every few minutes
 * (the repo ships a GitHub Actions workflow, see docs/mbh-operations.md).
 * Token refresh failures alert straight from the refresh cron instead.
 */

import { prisma } from "@/lib/db/client";
import { getWorkerHealth } from "@/lib/ops/worker-health";
import { sendAlert, type AlertResult } from "@/lib/ops/alerts";

const HOUR_MS = 60 * 60 * 1000;

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export interface WatchdogCheck {
  name: "worker" | "send_failures" | "comment_events";
  ok: boolean;
  detail: string;
  alert?: AlertResult;
}

export async function checkWorker(): Promise<WatchdogCheck> {
  const health = await getWorkerHealth();
  if (health.healthy) {
    return { name: "worker", ok: true, detail: "heartbeat fresh" };
  }
  const detail = health.heartbeat
    ? `last heartbeat ${Math.round((health.ageMs ?? 0) / 1000)}s ago from ${health.heartbeat.hostname ?? "unknown host"}`
    : "no heartbeat in Redis (worker stopped, or never started)";
  const alert = await sendAlert({
    kind: "worker_down",
    title: "DM worker is down",
    message: `The DM worker stopped reporting: ${detail}. No DMs go out until it is back.`,
    priority: 5,
  });
  return { name: "worker", ok: false, detail, alert };
}

/**
 * Repeated send failures: DMs that ended FAILED, plus worker job errors, in the
 * last hour. ALERT_SEND_FAILURE_THRESHOLD (default 5) sets how many count as
 * "repeated".
 */
export async function checkSendFailures(now = new Date()): Promise<WatchdogCheck> {
  const threshold = numberEnv("ALERT_SEND_FAILURE_THRESHOLD", 5);
  const since = new Date(now.getTime() - HOUR_MS);

  const [failedDms, workerErrors] = await Promise.all([
    prisma.dmLog.count({
      where: { status: "FAILED", updatedAt: { gte: since } },
    }),
    prisma.operationalEvent.count({
      where: { source: "WORKER", level: "ERROR", createdAt: { gte: since } },
    }),
  ]);
  const total = failedDms + workerErrors;
  const detail = `${failedDms} failed DMs and ${workerErrors} worker errors in the last hour`;

  if (threshold === 0 || total < threshold) {
    return { name: "send_failures", ok: true, detail };
  }

  const latest = await prisma.dmLog.findFirst({
    where: { status: "FAILED", updatedAt: { gte: since } },
    orderBy: { updatedAt: "desc" },
    select: { errorMessage: true },
  });
  const alert = await sendAlert({
    kind: "send_failures",
    title: "DMs are failing",
    message: `${detail}.${latest?.errorMessage ? ` Latest error: ${latest.errorMessage}` : ""} Check the DM log.`,
    priority: 4,
  });
  return { name: "send_failures", ok: false, detail, alert };
}

/**
 * No comment events for ALERT_NO_EVENTS_HOURS (default 24) on an account that
 * has an active campaign at least that old. Usually means webhooks stopped
 * (subscription dropped, app back in Development mode, "Allow access to
 * messages" turned off), though a genuinely quiet post looks the same.
 * Set ALERT_NO_EVENTS_HOURS=0 to turn this check off.
 */
export async function checkCommentEvents(now = new Date()): Promise<WatchdogCheck> {
  const hours = numberEnv("ALERT_NO_EVENTS_HOURS", 24);
  if (hours === 0) {
    return { name: "comment_events", ok: true, detail: "check disabled" };
  }
  const since = new Date(now.getTime() - hours * HOUR_MS);

  const active = await prisma.automation.findMany({
    where: { isActive: true, createdAt: { lte: since } },
    select: {
      workspaceId: true,
      instagramAccountId: true,
      instagramAccount: { select: { username: true } },
    },
  });
  if (active.length === 0) {
    return { name: "comment_events", ok: true, detail: "no active campaigns old enough to judge" };
  }

  const accounts = new Map<string, { workspaceId: string; username: string }>();
  for (const automation of active) {
    accounts.set(automation.instagramAccountId, {
      workspaceId: automation.workspaceId,
      username: automation.instagramAccount.username,
    });
  }

  const silent: string[] = [];
  for (const [instagramAccountId, account] of accounts) {
    // Any comment that reached a campaign (webhook or polling) leaves a DmLog
    // row; any webhook delivery leaves a WebhookEvent. Either proves events flow.
    const [logs, webhooks] = await Promise.all([
      prisma.dmLog.count({
        where: { instagramAccountId, createdAt: { gte: since } },
      }),
      prisma.webhookEvent.count({
        where: { workspaceId: account.workspaceId, createdAt: { gte: since } },
      }),
    ]);
    if (logs === 0 && webhooks === 0) silent.push(`@${account.username}`);
  }

  if (silent.length === 0) {
    return { name: "comment_events", ok: true, detail: `events seen for ${accounts.size} account(s)` };
  }

  const detail = `no comment events in ${hours}h for ${silent.join(", ")}`;
  const alert = await sendAlert({
    kind: "no_comment_events",
    title: "No comment events",
    message: `${detail} despite active campaigns. Check the Meta webhook subscription, that the app is Live, and "Allow access to messages" in Instagram.`,
    priority: 3,
  });
  return { name: "comment_events", ok: false, detail, alert };
}

export async function runWatchdog(): Promise<WatchdogCheck[]> {
  const checks = [checkWorker, checkSendFailures, checkCommentEvents];
  const results: WatchdogCheck[] = [];
  for (const check of checks) {
    try {
      results.push(await check());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({
        name: check === checkWorker ? "worker" : check === checkSendFailures ? "send_failures" : "comment_events",
        ok: false,
        detail: `check crashed: ${message}`,
      });
    }
  }
  return results;
}
