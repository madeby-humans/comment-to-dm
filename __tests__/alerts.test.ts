import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { store, mockRedis } = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    mockRedis: {
      set: vi.fn(async (key: string, value: string) => {
        if (store.has(key)) return null;
        store.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    },
  };
});

vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => mockRedis }));

import { alertChannelsConfigured, sendAlert } from "../lib/ops/alerts";

const alert = { kind: "worker_down" as const, title: "DM worker is down", message: "gone" };

describe("push alerts (MBH-343)", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    store.clear();
    fetchMock.mockReset().mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("NTFY_TOPIC", "mbh-test-topic");
    vi.stubEnv("NTFY_SERVER", "");
    vi.stubEnv("NTFY_TOKEN", "");
    vi.stubEnv("ALERT_EMAIL", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("posts to the ntfy topic with title and priority", async () => {
    const result = await sendAlert({ ...alert, priority: 5 });
    expect(result).toEqual({ sent: true, channels: ["ntfy"] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://ntfy.sh/mbh-test-topic");
    expect(init.method).toBe("POST");
    expect(init.headers.Title).toBe("DM worker is down");
    expect(init.headers.Priority).toBe("5");
    expect(init.body).toBe("gone");
  });

  it("sends at most one alert per kind per hour", async () => {
    expect((await sendAlert(alert)).sent).toBe(true);
    expect(await sendAlert(alert)).toMatchObject({ sent: false, reason: "rate_limited" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockRedis.set).toHaveBeenCalledWith("alerts:sent:worker_down", expect.any(String), "EX", 3600, "NX");
    // A different kind has its own slot.
    expect((await sendAlert({ ...alert, kind: "send_failures" })).sent).toBe(true);
  });

  it("frees the slot when delivery fails so the next check retries", async () => {
    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 500 }));
    expect(await sendAlert(alert)).toMatchObject({ sent: false, reason: "delivery_failed" });
    expect(store.has("alerts:sent:worker_down")).toBe(false);
    expect((await sendAlert(alert)).sent).toBe(true);
  });

  it("emails through Resend when ALERT_EMAIL is set", async () => {
    vi.stubEnv("NTFY_TOPIC", "");
    vi.stubEnv("ALERT_EMAIL", "ops@example.com");
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("EMAIL_SERVER", "");
    const result = await sendAlert(alert);
    expect(result).toEqual({ sent: true, channels: ["email"] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(JSON.parse(init.body)).toMatchObject({ to: ["ops@example.com"], text: "gone" });
  });

  it("only logs when no channel is configured", async () => {
    vi.stubEnv("NTFY_TOPIC", "");
    expect(alertChannelsConfigured()).toEqual([]);
    expect(await sendAlert(alert)).toMatchObject({ sent: false, reason: "not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
