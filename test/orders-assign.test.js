import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { initializeApp } from "firebase/app";
import { getFirestore, runTransaction } from "firebase/firestore";

// Firebase 12 runTransaction(firestore, updateFunction). The browser bundle
// minifies the Firestore class name, so a missing first argument shows up as
// "Expected type 'ww', but it was: a function".
describe("assign transaction signature", () => {
  it("rejects a callback where the Firestore instance belongs", async () => {
    const app = initializeApp(
      {
        apiKey: "demo",
        authDomain: "demo.firebaseapp.com",
        projectId: "demo-qc-track",
      },
      "assign-signature"
    );
    const db = getFirestore(app);
    assert.throws(
      () => runTransaction(async () => {}),
      (err) => {
        assert.match(err.message, /Expected type '.+', but it was: a function/);
        return true;
      }
    );
    await assert.rejects(
      runTransaction(db, async () => {
        throw new Error("callback-ran");
      }),
      /callback-ran/
    );
  });

  it("passes the Firestore instance into both order link transactions", () => {
    const source = readFileSync(new URL("../src/utils/ordersApi.js", import.meta.url), "utf8");
    const calls = source.match(/runTransaction\([^)]*async/g) || [];
    assert.deepEqual(calls, [
      "runTransaction(db, async",
      "runTransaction(db, async",
    ]);
  });

  it("uses a Firestore instance for the dispatch report reads and the callable", () => {
    const source = readFileSync(new URL("../src/utils/dispatchReportApi.js", import.meta.url), "utf8");
    assert.match(source, /doc\(db, DISPATCH_REPORTS, date\)/);
    assert.match(source, /doc\(db, DISPATCH_SETTINGS_COLLECTION, DISPATCH_SETTINGS_DOC\)/);
    assert.match(source, /httpsCallable\(getFunctions\(app\), "postDispatchReport"\)/);
    assert.equal(source.includes("runTransaction("), false);
  });
});
