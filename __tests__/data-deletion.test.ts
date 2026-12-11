import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockTx, mockPrisma } = vi.hoisted(() => {
  const mockTx = {
    dmLog: { deleteMany: vi.fn() },
    linkClick: { deleteMany: vi.fn() },
    instagramAccount: { deleteMany: vi.fn() },
    dataDeletionRequest: { create: vi.fn() },
  };
  return {
    mockTx,
    mockPrisma: { $transaction: vi.fn(async (fn: (tx: typeof mockTx) => unknown) => fn(mockTx)) },
  };
});

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import { parseSignedRequest } from "../lib/meta/data-deletion";
import { POST } from "../app/api/meta/data-deletion/route";
import { NextRequest } from "next/server";

const SECRET = "test_app_secret";

function b64url(input: Buffer | string) {
  return Buffer.from(input).toString("base64url");
}

function signedRequest(payload: object, secret = SECRET) {
  const encodedPayload = b64url(JSON.stringify(payload));
  const sig = b64url(createHmac("sha256", secret).update(encodedPayload).digest());
  return `${sig}.${encodedPayload}`;
}

describe("Meta signed_request (MBH-344)", () => {
  it("accepts a request signed with the app secret", () => {
    const parsed = parseSignedRequest(
      signedRequest({ algorithm: "HMAC-SHA256", user_id: "1784", issued_at: 1 }),
      ["other", SECRET]
    );
    expect(parsed?.user_id).toBe("1784");
  });

  it("rejects a wrong signature, a tampered payload and junk", () => {
    const good = signedRequest({ algorithm: "HMAC-SHA256", user_id: "1" });
    expect(parseSignedRequest(signedRequest({ algorithm: "HMAC-SHA256", user_id: "1" }, "nope"), [SECRET])).toBeNull();
    const [sig] = good.split(".");
    expect(parseSignedRequest(`${sig}.${b64url(JSON.stringify({ algorithm: "HMAC-SHA256", user_id: "2" }))}`, [SECRET])).toBeNull();
    expect(parseSignedRequest("not-a-request", [SECRET])).toBeNull();
    expect(parseSignedRequest(signedRequest({ algorithm: "plain", user_id: "1" }), [SECRET])).toBeNull();
  });
});

describe("POST /api/meta/data-deletion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("INSTAGRAM_APP_SECRET", SECRET);
    vi.stubEnv("NEXTAUTH_URL", "https://dm.example.com");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    mockTx.dmLog.deleteMany.mockResolvedValue({ count: 3 });
    mockTx.linkClick.deleteMany.mockResolvedValue({ count: 1 });
    mockTx.instagramAccount.deleteMany.mockResolvedValue({ count: 0 });
    mockTx.dataDeletionRequest.create.mockImplementation(async ({ data }: { data: object }) => ({ ...data }));
  });

  function post(body: string) {
    return POST(
      new NextRequest("https://dm.example.com/api/meta/data-deletion", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      })
    );
  }

  it("deletes the person's data and returns a status URL and code", async () => {
    const sr = signedRequest({ algorithm: "HMAC-SHA256", user_id: "1784" });
    const response = await post(`signed_request=${encodeURIComponent(sr)}`);
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.confirmation_code).toMatch(/^[\w-]{8,}$/);
    expect(json.url).toBe(`https://dm.example.com/data-deletion/status?code=${json.confirmation_code}`);
    expect(mockTx.dmLog.deleteMany).toHaveBeenCalledWith({ where: { commenterId: "1784" } });
    expect(mockTx.instagramAccount.deleteMany).toHaveBeenCalledWith({ where: { instagramId: "1784" } });
    expect(mockTx.dataDeletionRequest.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: "1784", dmLogsDeleted: 3, linkClicksDeleted: 1 }),
    });
  });

  it("rejects a forged request without deleting anything", async () => {
    const sr = signedRequest({ algorithm: "HMAC-SHA256", user_id: "1784" }, "forged");
    const response = await post(`signed_request=${encodeURIComponent(sr)}`);
    expect(response.status).toBe(400);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a request with no signed_request", async () => {
    expect((await post("")).status).toBe(400);
  });
});
