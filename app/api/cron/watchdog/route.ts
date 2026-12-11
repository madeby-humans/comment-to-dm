import { NextRequest, NextResponse } from "next/server";
import { runWatchdog } from "@/lib/ops/watchdog";
import { sendAlert } from "@/lib/ops/alerts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * MBH-343 watchdog. Call every few minutes with `Authorization: Bearer
 * $CRON_SECRET`. `?test=1` sends a test alert so you can confirm the phone
 * receives it (rate limited like any other kind).
 */
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET || process.env.NEXTAUTH_SECRET;
  if (!cronSecret || request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  if (request.nextUrl.searchParams.get("test") === "1") {
    const alert = await sendAlert({
      kind: "test",
      title: "Test alert",
      message: "Alerts from the comment-to-DM tool reach this device.",
      priority: 3,
    });
    return NextResponse.json({ success: true, data: { test: alert } });
  }

  const checks = await runWatchdog();
  return NextResponse.json({
    success: true,
    data: { healthy: checks.every((check) => check.ok), checks },
  });
}
