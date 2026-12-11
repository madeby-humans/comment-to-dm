/**
 * Meta data-deletion callback (MBH-344).
 *
 * When someone removes the app and asks for their data to be deleted, Meta
 * POSTs `signed_request=<sig>.<payload>` (form encoded). Both halves are
 * base64url; sig is HMAC-SHA256 of the *encoded* payload with the app secret,
 * and the payload JSON carries `user_id` and `algorithm: "HMAC-SHA256"`.
 * We answer with `{ url, confirmation_code }`, where url is a page the person
 * can open to see the request's status.
 * https://developers.facebook.com/docs/development/create-an-app/app-dashboard/data-deletion-callback
 */

import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import { hashRecipientId } from "@/lib/tracking/server";

export interface SignedRequestPayload {
  user_id: string;
  algorithm: string;
  issued_at?: number;
  [key: string]: unknown;
}

function base64UrlDecode(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

/** Secrets the signed request may be signed with: Instagram or Facebook app. */
export function dataDeletionSecrets(env = process.env): string[] {
  return [env.INSTAGRAM_APP_SECRET, env.FACEBOOK_APP_SECRET].filter(
    (secret): secret is string => Boolean(secret)
  );
}

/**
 * Verify and decode a signed_request. Returns null when it is malformed, not
 * HMAC-SHA256, or not signed by one of `secrets`.
 */
export function parseSignedRequest(
  signedRequest: string,
  secrets: string[]
): SignedRequestPayload | null {
  const parts = signedRequest.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [encodedSig, encodedPayload] = parts;

  const signature = base64UrlDecode(encodedSig);
  const valid = secrets.some((secret) => {
    const expected = createHmac("sha256", secret).update(encodedPayload).digest();
    return (
      expected.length === signature.length && timingSafeEqual(expected, signature)
    );
  });
  if (!valid) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(base64UrlDecode(encodedPayload).toString("utf8"));
  } catch {
    return null;
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    (payload as SignedRequestPayload).algorithm?.toUpperCase() !== "HMAC-SHA256"
  ) {
    return null;
  }
  const userId = (payload as SignedRequestPayload).user_id;
  if (typeof userId !== "string" && typeof userId !== "number") return null;
  return { ...(payload as SignedRequestPayload), user_id: String(userId) };
}

export function newConfirmationCode(): string {
  return randomBytes(9).toString("base64url");
}

export function deletionStatusUrl(code: string): string {
  return `${getBaseUrl().replace(/\/+$/, "")}/data-deletion/status?code=${encodeURIComponent(code)}`;
}

/**
 * Delete everything stored about one Instagram user.
 *
 * Meta sends these callbacks for people who authorised the app, i.e. account
 * owners, and `user_id` is their app-scoped id. Commenters never authorise the
 * app, and the commenter id stored on DmLog is an Instagram-scoped id (IGSID)
 * that cannot be mapped to it, so the DmLog / LinkClick deletes are a best
 * effort that only matches if the ids happen to coincide. Requests from
 * commenters by other channels are handled manually (see /data-deletion).
 * What is deleted:
 *  - as a commenter/DM recipient: their DM log rows and their link clicks
 *  - as an account owner who connected Instagram: the connected account, which
 *    cascades to its campaigns, logs, links and follower history
 * and record the request so the status page can confirm it.
 */
export async function deleteInstagramUserData(userId: string) {
  const confirmationCode = newConfirmationCode();

  const record = await prisma.$transaction(async (tx) => {
    const dmLogs = await tx.dmLog.deleteMany({ where: { commenterId: userId } });
    const linkClicks = await tx.linkClick.deleteMany({
      where: { recipientHash: hashRecipientId(userId) },
    });
    const accounts = await tx.instagramAccount.deleteMany({
      where: { instagramId: userId },
    });
    return tx.dataDeletionRequest.create({
      data: {
        confirmationCode,
        userId,
        dmLogsDeleted: dmLogs.count,
        linkClicksDeleted: linkClicks.count,
        accountsDeleted: accounts.count,
      },
    });
  });

  return record;
}
