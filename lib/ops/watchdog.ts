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
import { sendAlert, withTimeout, type AlertResult } from "@/lib/ops/alerts";

const HOUR_MS = 60 * 60 * 1000;
// Long enough for a slow Neon cold start, short enough to answer well inside
// a serverless function's time limit.
const CHECK_TIMEOUT_MS = 15_000;

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

type CheckName = "worker" | "send_failures" | "comment_events";

export interface WatchdogCheck {
  name: CheckName;
  ok: boolean;
  detail: string;
  alert?: AlertResult;
}

function workerDownAlert(detail: string) {
  return sendAlert({
    kind: "worker_down",
    title: "DM worker is down",
    message: `The DM worker stopped reporting: ${detail}. No DMs go out until it is back.`,
    priority: 5,
  });
}

export async function checkWorker(): Promise<WatchdogCheck> {
  let health;
  try {
    // The heartbeat lives in Redis; a Redis outage stops every send, so it
    // counts as the worker being down rather than as a crashed check.
    health = await withTimeout(getWorkerHealth(), 5000, "Worker heartbeat read");
  } catch (error) {
    const detail = `heartbeat unreadable (${error instanceof Error ? error.message : String(error)}); Redis may be down`;
    return { name: "worker", ok: false, detail, alert: await workerDownAlert(detail) };
  }
  if (health.healthy) {
    return { name: "worker", ok: true, detail: "heartbeat fresh" };
  }
  const detail = health.heartbeat
    ? `last heartbeat ${Math.round((health.ageMs ?? 0) / 1000)}s ago from ${health.heartbeat.hostname ?? "unknown host"}`
    : "no heartbeat in Redis (worker stopped, or never started)";
  return { name: "worker", ok: false, detail, alert: await workerDownAlert(detail) };
}

/**
 * Repeated send failures: comments whose DM ended FAILED in the last hour, one
 * per comment however many retries it took. ALERT_SEND_FAILURE_THRESHOLD
 * (default 5) sets how many count as "repeated"; 0 turns the check off.
 */
export async function checkSendFailures(now = new Date()): Promise<WatchdogCheck> {
  const threshold = numberEnv("ALERT_SEND_FAILURE_THRESHOLD", 5);
  if (threshold === 0) {
    return { name: "send_failures", ok: true, detail: "check disabled" };
  }
  const since = new Date(now.getTime() - HOUR_MS);

  const failedDms = await prisma.dmLog.count({
    where: { status: "FAILED", updatedAt: { gte: since } },
  });
  const detail = `${failedDms} DMs failed in the last hour`;
  if (failedDms < threshold) {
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
 * has an active campaign at least that old: no webhook reached its workspace
 * and no comment reached a campaign. Usually means webhooks stopped
 * (subscription dropped, app back in Development mode, "Allow access to
 * messages" turned off). A genuinely quiet account looks the same, so this
 * alert repeats at most once a day. ALERT_NO_EVENTS_HOURS=0 turns it off.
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
  const workspaceIds = [...new Set([...accounts.values()].map((a) => a.workspaceId))];

  // One grouped query each instead of two per account.
  const [logsByAccount, webhooksByWorkspace] = await Promise.all([
    prisma.dmLog.groupBy({
      by: ["instagramAccountId"],
      where: { instagramAccountId: { in: [...accounts.keys()] }, createdAt: { gte: since } },
      _count: { _all: true },
    }),
    prisma.webhookEvent.groupBy({
      by: ["workspaceId"],
      where: { workspaceId: { in: workspaceIds }, createdAt: { gte: since } },
      _count: { _all: true },
    }),
  ]);
  const accountsWithLogs = new Set(logsByAccount.map((row) => row.instagramAccountId));
  const workspacesWithWebhooks = new Set(webhooksByWorkspace.map((row) => row.workspaceId));

  const silent = [...accounts]
    .filter(
      ([id, account]) =>
        !accountsWithLogs.has(id) && !workspacesWithWebhooks.has(account.workspaceId)
    )
    .map(([, account]) => `@${account.username}`);

  if (silent.length === 0) {
    return { name: "comment_events", ok: true, detail: `events seen for ${accounts.size} account(s)` };
  }

  const detail = `no comment events in ${hours}h for ${silent.join(", ")}`;
  const alert = await sendAlert({
    kind: "no_comment_events",
    title: "No comment events",
    message: `${detail} despite active campaigns. Check the Meta webhook subscription, that the app is Live, and "Allow access to messages" in Instagram. If the post is just quiet, pause its campaign to silence this.`,
    priority: 3,
    cooldownSeconds: 24 * 60 * 60,
  });
  return { name: "comment_events", ok: false, detail, alert };
}

const CHECKS: Array<[CheckName, () => Promise<WatchdogCheck>]> = [
  ["worker", () => checkWorker()],
  ["send_failures", () => checkSendFailures()],
  ["comment_events", () => checkCommentEvents()],
];

export async function runWatchdog(): Promise<WatchdogCheck[]> {
  return Promise.all(
    CHECKS.map(async ([name, check]) => {
      try {
        return await withTimeout(check(), CHECK_TIMEOUT_MS, `${name} check`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { name, ok: false, detail: `check crashed: ${message}` };
      }
    })
  );
}
