import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, mockHealth, mockSendAlert } = vi.hoisted(() => ({
  mockPrisma: {
    dmLog: { count: vi.fn(), findFirst: vi.fn() },
    operationalEvent: { count: vi.fn() },
    automation: { findMany: vi.fn() },
    webhookEvent: { count: vi.fn() },
  },
  mockHealth: vi.fn(),
  mockSendAlert: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/ops/worker-health", () => ({ getWorkerHealth: mockHealth }));
vi.mock("@/lib/ops/alerts", () => ({ sendAlert: mockSendAlert }));

import { checkCommentEvents, checkSendFailures, checkWorker } from "../lib/ops/watchdog";

describe("watchdog (MBH-343)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    mockSendAlert.mockResolvedValue({ sent: true, channels: ["ntfy"] });
  });

  it("alerts when the worker heartbeat is gone", async () => {
    mockHealth.mockResolvedValue({ healthy: false, heartbeat: null, ageMs: null });
    const result = await checkWorker();
    expect(result.ok).toBe(false);
    expect(mockSendAlert).toHaveBeenCalledWith(expect.objectContaining({ kind: "worker_down", priority: 5 }));
  });

  it("stays quiet while the worker is healthy", async () => {
    mockHealth.mockResolvedValue({ healthy: true, heartbeat: {}, ageMs: 1000 });
    expect((await checkWorker()).ok).toBe(true);
    expect(mockSendAlert).not.toHaveBeenCalled();
  });

  it("alerts on repeated send failures in the last hour", async () => {
    mockPrisma.dmLog.count.mockResolvedValue(4);
    mockPrisma.operationalEvent.count.mockResolvedValue(2);
    mockPrisma.dmLog.findFirst.mockResolvedValue({ errorMessage: "(#10) not allowed" });
    const result = await checkSendFailures();
    expect(result.ok).toBe(false);
    expect(mockSendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "send_failures", message: expect.stringContaining("(#10) not allowed") })
    );
  });

  it("ignores a couple of failures below the threshold", async () => {
    mockPrisma.dmLog.count.mockResolvedValue(2);
    mockPrisma.operationalEvent.count.mockResolvedValue(0);
    expect((await checkSendFailures()).ok).toBe(true);
    expect(mockSendAlert).not.toHaveBeenCalled();
  });

  it("alerts when an account with an active campaign saw no events for 24h", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { workspaceId: "w1", instagramAccountId: "a1", instagramAccount: { username: "quiet" } },
      { workspaceId: "w1", instagramAccountId: "a2", instagramAccount: { username: "busy" } },
    ]);
    mockPrisma.dmLog.count.mockImplementation(async ({ where }: { where: { instagramAccountId: string } }) =>
      where.instagramAccountId === "a2" ? 3 : 0
    );
    mockPrisma.webhookEvent.count.mockResolvedValue(0);
    const result = await checkCommentEvents();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("@quiet");
    expect(result.detail).not.toContain("@busy");
    expect(mockSendAlert).toHaveBeenCalledWith(expect.objectContaining({ kind: "no_comment_events" }));
  });

  it("can turn the no-events check off", async () => {
    vi.stubEnv("ALERT_NO_EVENTS_HOURS", "0");
    expect((await checkCommentEvents()).ok).toBe(true);
    expect(mockPrisma.automation.findMany).not.toHaveBeenCalled();
  });
});
