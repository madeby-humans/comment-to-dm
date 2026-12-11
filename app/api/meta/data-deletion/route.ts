import { NextRequest, NextResponse } from "next/server";
import {
  dataDeletionSecrets,
  deleteInstagramUserData,
  deletionStatusUrl,
  parseSignedRequest,
} from "@/lib/meta/data-deletion";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * MBH-344: Meta's data-deletion request callback. Register
 * `<NEXTAUTH_URL>/api/meta/data-deletion` in the Meta app under
 * App settings > Basic > Data deletion > Data deletion callback URL (and in
 * the Instagram product's "Data deletion request URL" for Instagram Login).
 */
export async function POST(request: NextRequest) {
  let signedRequest: string | null = null;
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const body = (await request.json()) as { signed_request?: unknown };
      signedRequest = typeof body.signed_request === "string" ? body.signed_request : null;
    } else {
      const form = await request.formData();
      const value = form.get("signed_request");
      signedRequest = typeof value === "string" ? value : null;
    }
  } catch {
    signedRequest = null;
  }

  if (!signedRequest) {
    return NextResponse.json({ error: "signed_request is required" }, { status: 400 });
  }

  const secrets = dataDeletionSecrets();
  if (secrets.length === 0) {
    console.error("[Data deletion] INSTAGRAM_APP_SECRET / FACEBOOK_APP_SECRET not set");
    return NextResponse.json({ error: "Not configured" }, { status: 500 });
  }

  const payload = parseSignedRequest(signedRequest, secrets);
  if (!payload) {
    return NextResponse.json({ error: "Invalid signed_request" }, { status: 400 });
  }

  const record = await deleteInstagramUserData(payload.user_id);
  console.log(
    `[Data deletion] ${record.confirmationCode}: removed ${record.dmLogsDeleted} DM logs, ${record.linkClicksDeleted} link clicks, ${record.accountsDeleted} accounts`
  );

  return NextResponse.json({
    url: deletionStatusUrl(record.confirmationCode),
    confirmation_code: record.confirmationCode,
  });
}
