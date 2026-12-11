import type { Metadata } from "next";
import LegalShell from "@/components/legal-shell";
import { prisma } from "@/lib/db/client";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Data Deletion Status",
  robots: { index: false },
};

export default async function DataDeletionStatusPage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string | string[] }>;
}) {
  const { code } = await searchParams;
  const confirmationCode = typeof code === "string" ? code.slice(0, 64) : "";
  const record = confirmationCode
    ? await prisma.dataDeletionRequest.findUnique({
        where: { confirmationCode },
        select: { confirmationCode: true, createdAt: true },
      })
    : null;

  return (
    <LegalShell
      title="Data Deletion Status"
      description="Status of a data deletion request sent through Instagram."
      updatedAt="December 11, 2026"
    >
      <section>
        {record ? (
          <>
            <h2 className="text-xl font-bold text-white">Completed</h2>
            <p className="mt-3">
              Request <code>{record.confirmationCode}</code> was completed on{" "}
              {record.createdAt.toISOString().slice(0, 10)}. All messages,
              link clicks and connected-account data stored for this Instagram
              user were deleted.
            </p>
          </>
        ) : (
          <>
            <h2 className="text-xl font-bold text-white">Not found</h2>
            <p className="mt-3">
              No deletion request matches this confirmation code. Check the link
              Instagram gave you.
            </p>
          </>
        )}
      </section>
    </LegalShell>
  );
}
