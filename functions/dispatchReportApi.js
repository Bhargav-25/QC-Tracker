import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import {
  DEFAULT_MONTHLY_TARGET,
  DISPATCH_REPORTS,
  DISPATCH_SETTINGS_COLLECTION,
  DISPATCH_SETTINGS_DOC,
  assertSlackWebhook,
  composeDispatchReport,
  monthlyTargetFromDoc,
  parseReportRequest,
  planDispatchPost,
  timestampMillis,
} from "../src/domain/dispatchReport.js";

// Incoming webhook for #aroleap-fulfilment. Set with
// `firebase functions:secrets:set SLACK_DISPATCH_REPORT_WEBHOOK`.
// Leave it unset until that URL exists. The value is never returned to the app.
const slackDispatchReportWebhook = defineSecret("SLACK_DISPATCH_REPORT_WEBHOOK");

function stamp(data) {
  return {
    status: data?.status || "",
    claimedAtMs: timestampMillis(data?.claimedAt),
    confirmedBy: data?.confirmedBy || "",
  };
}

async function postToSlack(webhookUrl, message) {
  let response;
  try {
    response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: message.text, blocks: message.blocks }),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    console.error("dispatch report slack request failed", err?.name || "error");
    const error = new Error("unreachable");
    error.reason = "unreachable";
    throw error;
  }
  const body = await response.text();
  const detail = body.trim().slice(0, 80).replace(/https?:\/\/\S+/g, "[url]");
  if (!response.ok || (detail && detail !== "ok")) {
    console.error("dispatch report slack rejected", response.status);
    const error = new Error(detail || String(response.status));
    error.reason = "rejected";
    throw error;
  }
}

async function releaseClaim(db, ref, email) {
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const data = snap.data() || {};
    if (data.status === "posting" && data.claimedBy === email) tx.delete(ref);
  });
}

export const postDispatchReport = onCall(
  {
    secrets: [slackDispatchReportWebhook],
    cors: true,
    invoker: "public",
    timeoutSeconds: 30,
  },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Sign in to post the dispatch report.");
    }
    const parsed = parseReportRequest(request.data);
    if (parsed.error) throw new HttpsError("invalid-argument", parsed.error);

    let webhookUrl = "";
    try {
      const webhook = assertSlackWebhook(slackDispatchReportWebhook.value());
      if (webhook.error) throw new HttpsError("failed-precondition", webhook.error);
      webhookUrl = webhook.url;
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      throw new HttpsError(
        "failed-precondition",
        "SLACK_DISPATCH_REPORT_WEBHOOK is not set. Set that secret to a Slack incoming webhook, then try again."
      );
    }

    const db = getFirestore();
    const userSnap = await db.collection("users").doc(request.auth.uid).get();
    const role = userSnap.exists ? String(userSnap.data()?.role || "") : "";
    const email = String(request.auth.token?.email || "").trim() || request.auth.uid;

    const [machineSnap, orderSnap, settingsSnap] = await Promise.all([
      db.collection("machines").get(),
      db.collection("orders").get(),
      db.collection(DISPATCH_SETTINGS_COLLECTION).doc(DISPATCH_SETTINGS_DOC).get().catch((err) => {
        console.error("dispatch report target unavailable", err?.name || "error");
        return null;
      }),
    ]);
    const machines = machineSnap.docs.map((snap) => ({ id: snap.id, ...snap.data() }));
    const orders = orderSnap.docs.map((snap) => ({ id: snap.id, ...snap.data() }));
    const monthlyTarget = settingsSnap?.exists
      ? monthlyTargetFromDoc(settingsSnap.data())
      : DEFAULT_MONTHLY_TARGET;
    const report = composeDispatchReport({
      date: parsed.value.date,
      machines,
      orders,
      tickedGroups: parsed.value.groups,
      extraGroups: parsed.value.extraGroups,
      monthlyTarget,
    });

    const ref = db.collection(DISPATCH_REPORTS).doc(report.date);
    const existingSnap = await ref.get();
    const existing = existingSnap.exists ? stamp(existingSnap.data()) : null;
    const decision = planDispatchPost({
      role,
      repost: parsed.value.repost,
      existing,
      nowMs: Date.now(),
    });
    if (!decision.ok) throw new HttpsError(decision.code, decision.error);

    if (decision.mode === "create") {
      try {
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          const current = snap.exists ? stamp(snap.data()) : null;
          const again = planDispatchPost({
            role,
            repost: false,
            existing: current,
            nowMs: Date.now(),
          });
          if (!again.ok || again.mode !== "create") {
            throw new HttpsError(
              again.ok ? "aborted" : again.code,
              again.ok ? "A post for this date is already in progress." : again.error
            );
          }
          tx.set(ref, {
            status: "posting",
            date: report.date,
            claimedBy: email,
            claimedAt: FieldValue.serverTimestamp(),
          });
        });
      } catch (err) {
        if (err instanceof HttpsError) throw err;
        console.error("dispatch report claim failed");
        throw new HttpsError("internal", "Could not reserve this date. Try again.");
      }
    }

    try {
      await postToSlack(webhookUrl, report);
    } catch (err) {
      if (decision.mode === "create") {
        await releaseClaim(db, ref, email).catch(() => {});
      }
      const saved = decision.mode === "create" ? "Nothing was saved." : "The saved report was not changed.";
      const lead = err?.reason === "rejected"
        ? `Slack rejected the report (${err.message}).`
        : "Could not reach Slack.";
      throw new HttpsError("internal", `${lead} ${saved}`);
    }

    const previousConfirmedBy = decision.mode === "repost" && existingSnap.exists
      ? String(existingSnap.data()?.confirmedBy || "")
      : "";
    try {
      await ref.set({
        status: "posted",
        date: report.date,
        groups: report.groups,
        count: report.count,
        mtd: report.mtd,
        monthlyTarget: report.monthlyTarget,
        extras: report.extras,
        text: report.text,
        blocks: report.blocks,
        confirmedBy: email,
        postedAt: FieldValue.serverTimestamp(),
        reposted: decision.mode === "repost",
        previousConfirmedBy,
      });
    } catch (err) {
      console.error("dispatch report save failed", err?.name || "error");
      throw new HttpsError(
        "internal",
        "Slack accepted the report, but saving it failed. Wait two minutes before trying again so it is not sent twice."
      );
    }

    return {
      ok: true,
      date: report.date,
      count: report.count,
      mtd: report.mtd,
      groups: report.groups,
      text: report.text,
      reposted: decision.mode === "repost",
    };
  }
);
