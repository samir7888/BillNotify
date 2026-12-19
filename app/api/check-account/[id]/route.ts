import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { prisma } from "@/lib/prisma";
import { checkNEABill, parseNEAHtml } from "@/lib/providers/nea";
import { sendBillReadyEmail } from "@/lib/email";
import { shouldNotify } from "@/lib/utils";

// NEA can be slow from a cold start; allow enough time for two attempts.
export const maxDuration = 60;

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;

  // When Vercel cannot reach NEA, the browser fetches the page through the
  // Cloudflare Worker and posts the HTML back here for parsing/saving.
  let clientHtml: string | undefined;
  const rawBody = await req.text().catch(() => "");
  if (rawBody) {
    try {
      const body = JSON.parse(rawBody);
      if (typeof body?.html === "string") clientHtml = body.html;
    } catch {
      // Ignore malformed bodies; a plain "Check now" POST sends none.
    }
  }

  // Get the account and verify ownership. These reads used to sit outside the
  // try block, so a DB failure produced an unlogged generic 500 in prod.
  let profile;
  try {
    profile = await prisma.userProfile.findUnique({
      where: { clerkId: userId },
    });
  } catch (err) {
    console.error("[CheckAccount] Profile lookup failed:", err);
    return NextResponse.json(
      { success: false, error: "Database error" },
      { status: 500 },
    );
  }
  if (!profile) {
    return NextResponse.json({ error: "Profile not found" }, { status: 404 });
  }

  let account;
  try {
    account = await prisma.utilityAccount.findFirst({
      where: { id, userId: profile.id },
    });
  } catch (err) {
    console.error("[CheckAccount] Account lookup failed:", err);
    return NextResponse.json(
      { success: false, error: "Database error" },
      { status: 500 },
    );
  }

  if (!account) {
    return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }

  if (account.utilityType !== "ELECTRICITY") {
    return NextResponse.json({
      success: false,
      error: "Water billing checks are coming soon.",
    });
  }

  try {
    let result;
    if (clientHtml !== undefined) {
      if (clientHtml.length > 2_000_000 || !/<table/i.test(clientHtml)) {
        return NextResponse.json(
          { success: false, error: "Invalid NEA response" },
          { status: 400 },
        );
      }
      result = parseNEAHtml(clientHtml);
    } else {
      result = await checkNEABill({
        neaLocationCode: account.neaLocationCode,
        scNo: account.scNo,
        consumerId: account.consumerId,
      });

      // NEA is unreachable from Vercel's egress. Hand the fetch to the
      // browser via the Cloudflare Worker before persisting an error status.
      if (
        !result.success &&
        /fetch failed|ETIMEDOUT|timed? ?out|ECONNRESET/i.test(result.error ?? "")
      ) {
        return NextResponse.json({
          success: false,
          mode: "client-fetch",
          error: result.error,
          params: {
            neaLocationCode: account.neaLocationCode,
            scNo: account.scNo,
            consumerId: account.consumerId,
          },
        });
      }
    }

    const updateData: Record<string, unknown> = {
      lastCheckedAt: new Date(),
    };

    if (result.success) {
      updateData.lastStatus = result.status ?? "Checked";
      updateData.lastAmount = result.payableAmount ?? null;
      updateData.lastBillMonth = result.dueBillOf ?? null;
      if (result.customerName) updateData.customerName = result.customerName;
    } else {
      updateData.lastStatus = `Error: ${result.error}`;
    }

    const updated = await prisma.utilityAccount.update({
      where: { id: account.id },
      data: updateData,
    });

    // Send notification if warranted
    let notified = false;
    if (
      result.success &&
      result.payableAmount &&
      result.payableAmount > 0 &&
      profile.emailEnabled
    ) {
      const newBillMonth = result.dueBillOf ?? "Unknown";
      const needsNotification = shouldNotify(
        account.lastAmount,
        account.lastBillMonth,
        result.payableAmount,
        newBillMonth,
        account.lastNotifiedAt,
      );

      if (needsNotification) {
        const emailTo = account.emailOverride ?? profile.email;

        try {
          await sendBillReadyEmail({
            to: emailTo,
            customerName:
              result.customerName ?? account.customerName ?? "Customer",
            consumerId: account.consumerId,
            amount: result.payableAmount,
            billMonth: newBillMonth,
            status: result.status ?? "Ready to Pay",
            providerName: account.providerName,
            utilityType: account.utilityType,
          });

          await prisma.notificationLog.create({
            data: {
              userId: profile.id,
              accountId: account.id,
              email: emailTo,
              amount: result.payableAmount,
              billMonth: newBillMonth,
              status: result.status ?? "Ready to Pay",
            },
          });

          await prisma.utilityAccount.update({
            where: { id: account.id },
            data: {
              lastNotifiedAt: new Date(),
              lastAmount: result.payableAmount,
              lastBillMonth: newBillMonth,
            },
          });

          notified = true;
        } catch (emailErr) {
          console.error("[CheckAccount] Email failed:", emailErr);
        }
      }
    }

    // Keep a provider failure as a 200 with success:false so Cloudflare never
    // turns it into its own 502 page. The client already checks data.success.
    if (!result.success) {
      console.error("[CheckAccount] NEA check failed:", result.error);
    }
    return NextResponse.json({
      success: result.success,
      error: result.success ? undefined : result.error,
      result,
      account: updated,
      notified,
    });
  } catch (err) {
    console.error("[CheckAccount] Failed:", err);
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 },
    );
  }
}
