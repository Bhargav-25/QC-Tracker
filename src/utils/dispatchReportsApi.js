import { collection, onSnapshot } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { db, functions } from "../firebase";
import { DISPATCH_REPORTS } from "../domain/dispatchReport.js";

export function subscribeToDispatchReports(callback, onError) {
  return onSnapshot(
    collection(db, DISPATCH_REPORTS),
    (snapshot) => {
      callback(snapshot.docs.map((item) => ({ id: item.id, ...item.data() })));
    },
    onError
  );
}

export async function postDispatchReport(payload) {
  const callable = httpsCallable(functions, "postDispatchReport");
  const result = await callable(payload);
  return result.data;
}
