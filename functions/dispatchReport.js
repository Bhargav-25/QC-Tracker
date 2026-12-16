import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { DISPATCH_REPORTS, prepareDispatchPost } from "../src/domain/dispatchReport.js";

// Incoming webhook for #aroleap-fulfilment. Set with
// `firebase functions:secrets:set SLACK_DISPATCH_REPORT_WEBHOOK`.
// The value stays on the server. The browser never reads it.
const slackDispatchReportWebhook = defineSecret("SLACK_DISPATCH_REPORT_WEBHOOK");

const REJECT_CODES = new Set(["already-exists", "permission-denied", "aborted", "invalid-argument", "failed-precondition"]);

function reject(result) {
  const code = REJECT_CODES.has(result.code) ? result.code : "invalid-argument";
  return new HttpsError(code, result.error || "Could not post the dispatch report.");
}

function webhookUrl() {
  let raw = "";
  try {
    raw = String(slackDispatchReportWebhook.value() || "").trim();
  } catch {
    raw = "";
  }
  if (!raw) {
    throw new HttpsError(
      "failed-precondition",
      "SLACK_DISPATCH_REPORT_WEBHOOK is not set. Set that secret to the Slack incoming webhook URL, then deploy postDispatchReport."
    );
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpsError("failed-precondition", "SLACK_DISPATCH_REPORT_WEBHOOK must be an https URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new HttpsError("failed-precondition", "SLACK_DISPATCH_REPORT_WEBHOOK must be an https URL.");
  }
  return parsed.toString();
}

async function postToSlack(text) {
  const url = webhookUrl();
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    console.error("Slack dispatch report request failed.");
    throw new HttpsError("internal", "Could not reach Slack.");
  }
  if (!response.ok) {
    console.error("Slack dispatch report was rejected.");
    throw new HttpsError("internal", "Slack did not accept the report.");
  }
}

async function releaseLock(ref, repost) {
  try {
    if (repost) {
      await ref.set({ posting: false }, { merge: true });
    } else {
      await ref.delete();
    }
  } catch {
    console.error("Could not release the dispatch report lock.");
  }
}

export const postDispatchReport = onCall(
  { secrets: [slackDispatchReportWebhook], invoker: "public", timeoutSeconds: 30 },
  async (request) => {
    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Sign in to post the dispatch report.");
    }

    const db = getFirestore();
    const uid = request.auth.uid;
    const email = String(request.auth.token?.email || uid);
    const body = request.data && typeof request.data === "object" ? request.data : {};
    const date = String(body.date || "").trim();

    const [userSnap, machineSnap, orderSnap, reportSnap] = await Promise.all([
      db.collection("users").doc(uid).get(),
      db.collection("machines").get(),
      db.collection("orders").get(),
      db.collection(DISPATCH_REPORTS).get(),
    ]);
    const role = userSnap.exists ? userSnap.data()?.role : "";
    const machines = machineSnap.docs.map((snap) => ({ id: snap.id, ...snap.data() }));
    const orders = orderSnap.docs.map((snap) => ({ id: snap.id, ...snap.data() }));
    const reports = reportSnap.docs.map((snap) => ({ id: snap.id, ...snap.data() }));
    const existing = reports.find((item) => item.id === date || item.date === date) || null;

    const prepared = prepareDispatchPost({
      date,
      tickedGroups: body.tickedGroups,
      extraGroups: body.extraGroups,
      pending: body.pending,
      extras: body.extras,
      orders,
      machines,
      reports,
      role,
      repost: Boolean(body.repost),
      existing,
    });
    if (!prepared.ok) throw reject(prepared);

    const ref = db.collection(DISPATCH_REPORTS).doc(prepared.report.date);
    let reservedRepost = false;
    try {
      const reservation = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const current = snap.exists ? { id: snap.id, ...snap.data() } : null;
        const decision = prepareDispatchPost({
          date: prepared.report.date,
          tickedGroups: prepared.tickedGroups,
          extraGroups: prepared.extraGroups,
          pending: prepared.report.pending,
          extras: prepared.report.extras,
          orders,
          machines,
          reports,
          role,
          repost: Boolean(body.repost),
          existing: current,
        });
        if (!decision.ok) {
          const err = new Error(decision.error);
          err.code = decision.code;
          throw err;
        }
        tx.set(
          ref,
          {
            date: prepared.report.date,
            posting: true,
            posted: current?.posted === true,
            reservedAt: FieldValue.serverTimestamp(),
            postingBy: email,
          },
          { merge: true }
        );
        return { repost: decision.repost };
      });
      reservedRepost = reservation.repost;
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      if (err?.code && REJECT_CODES.has(err.code)) throw new HttpsError(err.code, err.message);
      console.error("Dispatch report reservation failed.");
      throw new HttpsError("internal", "Could not reserve the dispatch report.");
    }

    const payload = {
      date: prepared.report.date,
      groups: prepared.report.groups,
      tickedGroups: prepared.tickedGroups,
      extraGroups: prepared.extraGroups,
      count: prepared.report.count,
      mtd: prepared.report.mtd,
      pending: prepared.report.pending,
      extras: prepared.report.extras,
      text: prepared.report.text,
      confirmedBy: email,
      confirmedByUid: uid,
      posted: true,
      posting: false,
      slackSent: true,
      repostCount: reservedRepost ? (Number(existing?.repostCount) || 0) + 1 : 0,
      postedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };

    let slackOk = false;
    try {
      const held = await ref.get();
      const heldData = held.exists ? held.data() : null;
      const alreadySent =
        heldData?.posted !== true &&
        heldData?.slackSent === true &&
        heldData?.pendingText === prepared.report.text;
      if (!alreadySent) {
        await postToSlack(prepared.report.text);
        slackOk = true;
        await ref.set({ slackSent: true, pendingText: prepared.report.text }, { merge: true });
      } else {
        slackOk = true;
      }
      await ref.set(payload, { merge: true });
    } catch (err) {
      if (!slackOk) await releaseLock(ref, reservedRepost);
      if (err instanceof HttpsError) throw err;
      console.error("Dispatch report save failed after Slack accepted it.");
      throw new HttpsError(
        "internal",
        "Slack accepted the report, but saving it failed. Wait a couple of minutes and post this date again."
      );
    }

    return {
      ok: true,
      date: prepared.report.date,
      count: prepared.report.count,
      mtd: prepared.report.mtd,
      groups: prepared.report.groups,
      text: prepared.report.text,
      repost: reservedRepost,
    };
  }
);
