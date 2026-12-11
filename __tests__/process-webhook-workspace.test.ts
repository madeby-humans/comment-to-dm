import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, mockQueue } = vi.hoisted(() => ({
  mockPrisma: {
    instagramAccount: { findMany: vi.fn() },
    webhookEvent: { create: vi.fn(), update: vi.fn() },
  },
  mockQueue: { add: vi.fn(), addBulk: vi.fn() },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => mockQueue,
  MESSAGE_JOB_NAME: "message",
  POSTBACK_JOB_NAME: "postback",
}));

import { processInstagramWebhook } from "../lib/queue/process-webhook";

const entry = (id: string) => ({ id, time: 1, changes: [] });

describe("Meta webhook events record their workspace (MBH-343)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.webhookEvent.create.mockResolvedValue({ id: "evt_1" });
    mockPrisma.webhookEvent.update.mockResolvedValue({});
  });

  it("tags the event with the workspace when all entries share one", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([
      { id: "a1", instagramId: "ig_1", workspaceId: "w1" },
    ]);
    await processInstagramWebhook({
      payload: { object: "instagram", entry: [entry("ig_1")] } as never,
      provider: "META",
    });
    expect(mockPrisma.webhookEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ workspaceId: "w1" }),
    });
  });

  it("leaves it unset when entries span workspaces", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([
      { id: "a1", instagramId: "ig_1", workspaceId: "w1" },
      { id: "a2", instagramId: "ig_2", workspaceId: "w2" },
    ]);
    await processInstagramWebhook({
      payload: { object: "instagram", entry: [entry("ig_1"), entry("ig_2")] } as never,
      provider: "META",
    });
    expect(mockPrisma.webhookEvent.create.mock.calls[0][0].data).not.toHaveProperty("workspaceId");
  });
});
