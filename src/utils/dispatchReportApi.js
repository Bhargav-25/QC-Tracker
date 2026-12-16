import { doc, onSnapshot } from "firebase/firestore";
import { getFunctions, httpsCallable } from "firebase/functions";
import app, { db } from "../firebase";
import {
  DISPATCH_REPORTS,
  DISPATCH_SETTINGS_COLLECTION,
  DISPATCH_SETTINGS_DOC,
  monthlyTargetFromDoc,
} from "../domain/dispatchReport.js";

export function subscribeToDispatchReport(date, callback, onError) {
  const ref = doc(db, DISPATCH_REPORTS, date);
  return onSnapshot(
    ref,
    (snap) => {
      callback(snap.exists() ? { id: snap.id, ...snap.data() } : null);
    },
    onError
  );
}

export function subscribeToMonthlyTarget(callback, onError) {
  const ref = doc(db, DISPATCH_SETTINGS_COLLECTION, DISPATCH_SETTINGS_DOC);
  return onSnapshot(
    ref,
    (snap) => {
      callback(monthlyTargetFromDoc(snap.exists() ? snap.data() : null));
    },
    onError
  );
}

export async function postDispatchReport(payload) {
  const call = httpsCallable(getFunctions(app), "postDispatchReport");
  const result = await call(payload);
  return result.data;
}
