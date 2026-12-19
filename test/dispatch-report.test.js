import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ROLES, STATUS } from "../src/constants.js";
import {
  POSTING_STALE_MS,
  assertSlackWebhook,
  cleanGroupToken,
  composeDispatchReport,
  dispatchMachineLines,
  formatScoreLine,
  formatScoreboardHeader,
  ordersForDispatchDay,
  parseReportRequest,
  planDispatchPost,
  priorMonthDispatches,
  readyStockCount,
  scoreboardBlocks,
  scoreboardProgress,
  todayIst,
  tomorrowShipments,
} from "../src/domain/dispatchReport.js";
import { handleOpsHttp, todayIst as opsTodayIst } from "../src/domain/opsHttp.js";

const OPS_KEY = "ops-write-key";
const TODAY = "2026-12-16";
const NOW = new Date("2026-12-16T08:30:00.000Z"); // 14:00 IST

function headers(key = OPS_KEY) {
  return { "x-api-key": key };
}

function packed(overrides = {}) {
  return {
    id: "m1",
    machineNumber: "X35M35",
    groupNumber: "",
    finalPacking: {
      machineBolted: { url: "y" },
      fastnersBox: { url: "y" },
      frontCover: { url: "y" },
      finalPacked: { url: "y" },
    },
    dispatch: { dispatched: false, date: "" },
    delivery: { delivered: false },
    installation: { installed: false },
    ...overrides,
  };
}

function order(overrides = {}) {
  return {
    id: "G1558",
    groupNumber: "G1558",
    status: "Please Ship",
    customer: "Meera",
    city: "Pune",
    machineId: "",
    machineNumber: "",
    ...overrides,
  };
}

describe("dispatch report dates", () => {
  it("uses the same IST calendar date as the ops API", () => {
    const evening = new Date("2026-10-26T18:29:00.000Z");
    const midnight = new Date("2026-10-26T18:30:00.000Z");
    assert.equal(todayIst(evening), opsTodayIst(evening));
    assert.equal(todayIst(midnight), "2026-10-27");
    assert.equal(todayIst(NOW), TODAY);
  });
});

describe("orders going out on a date", () => {
  const machines = [
    packed({
      id: "m1558",
      machineNumber: "X35M35",
      groupNumber: "G1558",
      dispatch: { dispatched: true, date: TODAY },
    }),
    packed({ id: "m1549", machineNumber: "X35M49", groupNumber: "" }),
    packed({
      id: "m1502",
      machineNumber: "X35M02",
      groupNumber: "G1502",
      dispatch: { dispatched: true, date: "2026-12-04" },
    }),
    packed({
      id: "m-oct",
      machineNumber: "X33M048",
      groupNumber: "G1440",
      dispatch: { dispatched: true, date: "2026-10-20" },
    }),
  ];
  const orders = [
    order({ id: "G1558", groupNumber: "G1558", customer: "Asha", city: "Jaipur", machineId: "m1558", machineNumber: "X35M35" }),
    order({ id: "G1549", groupNumber: "G1549", customer: "Ravi", city: "Surat" }),
    order({ id: "G1502", groupNumber: "G1502", customer: "Neil", city: "Goa", machineId: "m1502", machineNumber: "X35M02" }),
    order({ id: "G1459", groupNumber: "G1459", status: "Pause Shipment", customer: "Gurminder", city: "Delhi" }),
    order({ id: "G1433", groupNumber: "G1433", status: "Cancelled", customer: "Suresh", city: "Madurai" }),
    order({
      id: "G1434",
      groupNumber: "G1434",
      customer: "Chetan",
      city: "Bangalore",
      machineNumber: "X33M043",
      fulfillmentStatus: "Installed",
    }),
    order({
      id: "G1600",
      groupNumber: "G1600",
      customer: "Later",
      city: "Kochi",
      shippingDate: "2026-12-20",
    }),
    order({ id: "G1440", groupNumber: "G1440", customer: "Vaibhav", city: "Mumbai", machineId: "m-oct", machineNumber: "X33M048" }),
  ];

  it("lists today's ready orders and machines dispatched that date", () => {
    const rows = ordersForDispatchDay({ orders, machines, date: TODAY, today: TODAY });
    const groups = rows.map((row) => row.groupNumber);
    assert.deepEqual(groups, ["G1558", "G1549", "G1600"]);
    const dispatched = rows.find((row) => row.groupNumber === "G1558");
    assert.equal(dispatched.dispatchedOnDate, true);
    assert.equal(dispatched.machineNumber, "X35M35");
    assert.equal(dispatched.machineStatus, STATUS.DISPATCHED);
    assert.equal(dispatched.customer, "Asha");
    assert.equal(dispatched.city, "Jaipur");
    const unlinked = rows.find((row) => row.groupNumber === "G1549");
    assert.equal(unlinked.linked, false);
    assert.equal(unlinked.machineStatus, "");
    assert.equal(unlinked.dispatchedOnDate, false);
  });

  it("on another day shows that day's dispatches and orders scheduled then", () => {
    const past = ordersForDispatchDay({ orders, machines, date: "2026-12-04", today: TODAY });
    assert.deepEqual(past.map((row) => row.groupNumber), ["G1502"]);
    const future = ordersForDispatchDay({ orders, machines, date: "2026-12-20", today: TODAY });
    assert.deepEqual(future.map((row) => row.groupNumber), ["G1600"]);
  });
});

describe("report text and month-to-date count", () => {
  it("builds the 16 Dec scoreboard with a 20-block bar", () => {
    assert.equal(formatScoreboardHeader("2026-12-16"), "📦🚚 Dispatch Report · Wed 16 Dec 🗓️");
    assert.equal(formatScoreLine(6, 23, 60), "Today: 6     MTD: 23     Target: 60");
    const progress = scoreboardProgress(23, 60);
    assert.equal(progress.percent, 38);
    assert.equal(progress.filled, 8);
    assert.equal(progress.barLine, `${"▓".repeat(8)}${"░".repeat(12)}  38%`);
    const over = scoreboardProgress(90, 60);
    assert.equal(over.percent, 150);
    assert.equal(over.filled, 20);
    assert.equal(over.barLine.startsWith("▓".repeat(20)), true);
    assert.match(over.barLine, /  150%$/);
  });

  it("counts ticked and extra groups, and leaves pending lines out of both totals", () => {
    const machines = [
      packed({ id: "early", machineNumber: "X35M01", groupNumber: "G1501", dispatch: { dispatched: true, date: "2026-12-01" } }),
      packed({ id: "mid", machineNumber: "X35M02", groupNumber: "G1502", dispatch: { dispatched: true, date: "2026-12-04" } }),
      packed({ id: "today", machineNumber: "X35M35", groupNumber: "G1558", dispatch: { dispatched: true, date: TODAY } }),
      packed({ id: "oct", machineNumber: "X33M01", groupNumber: "G1400", dispatch: { dispatched: true, date: "2026-10-02" } }),
    ];
    const orders = [
      order({ groupNumber: "G1558", machineId: "today", machineNumber: "X35M35" }),
      order({ groupNumber: "G1501", machineId: "early", machineNumber: "X35M01" }),
    ];
    const prior = priorMonthDispatches(machines, TODAY);
    assert.equal(prior.count, 2);

    const report = composeDispatchReport({
      date: TODAY,
      machines,
      orders,
      tickedGroups: ["G1558", "G1549"],
      extraGroups: ["G1501", "g1560", "G1549"],
      pendingLines: ["G1602 ships tomorrow", ""],
    });
    assert.deepEqual(report.groups, ["G1558", "G1549", "G1501", "G1560"]);
    assert.equal(report.count, 4);
    // G1501 was already dispatched on 1 Dec, so it is not added again.
    assert.equal(report.mtd, 5);
    assert.deepEqual(report.extras, {
      groups: ["G1501", "G1560"],
      pending: [],
    });
    assert.match(report.text, /Today: 4     MTD: 5     Target: 60/);
    assert.match(report.text, /✅ G1558 · 👤 Meera · 📍 Pune/);
    assert.equal(report.text.includes("X35M35"), false);
    assert.equal(report.text.includes("G1602"), false);
    assert.equal(report.text.includes("hourglass"), false);
    assert.equal(report.blocks[0].text.text, "📦🚚 Dispatch Report · Wed 16 Dec 🗓️");
    assert.equal(report.blocks.some((block) => block.type === "divider"), true);
  });

  it("lists linked machines, tomorrow's linked orders, ready stock above 3, and a target hit", () => {
    const packedMachines = [1, 2, 3, 4].map((n) => packed({ id: `free-${n}`, machineNumber: `X35F0${n}`, groupNumber: "" }));
    const machines = [
      packed({
        id: "m35",
        machineNumber: "X35M35",
        groupNumber: "G1558",
        dispatch: { dispatched: true, date: TODAY },
      }),
      packed({ id: "m-next", machineNumber: "X35M80", groupNumber: "G1600" }),
      packed({ id: "m-wait", machineNumber: "", groupNumber: "" }),
      ...packedMachines,
    ];
    const orders = [
      order({
        id: "G1558",
        groupNumber: "G1558",
        customer: "Akhil Verma",
        city: "Noida",
        machineId: "m35",
        machineNumber: "X35M35",
      }),
      order({
        id: "G1600",
        groupNumber: "G1600",
        customer: "Later Clinic",
        city: "Kochi",
        shippingDate: "2026-12-17",
        machineId: "m-next",
        machineNumber: "X35M80",
      }),
      order({
        id: "G1601",
        groupNumber: "G1601",
        customer: "No Machine",
        city: "Pune",
        shippingDate: "2026-12-17",
        machineId: "",
        machineNumber: "",
      }),
    ];
    assert.equal(readyStockCount(machines, orders), 5);
    assert.deepEqual(
      tomorrowShipments({ date: TODAY, orders, machines, excludeGroups: ["G1558"] }).map((row) => row.group),
      ["G1600"]
    );
    const report = composeDispatchReport({
      date: TODAY,
      machines,
      orders,
      tickedGroups: ["G1558"],
      extraGroups: [],
      monthlyTarget: 1,
    });
    assert.equal(
      report.text,
      [
        "📦🚚 Dispatch Report · Wed 16 Dec 🗓️",
        "",
        "Today: 1     MTD: 1     Target: 1",
        `${"▓".repeat(20)}  100%`,
        "",
        "✅ G1558 · 👤 Akhil Verma · 📍 Noida",
        "",
        "⏳ Tomorrow: G1600 Later Clinic",
        "🏭 Ready stock: 5 packed machines",
        "🎉 Target hit!",
      ].join("\n")
    );
    assert.equal(report.text.includes("G1601"), false);
    assert.equal(report.text.includes("No Machine"), false);
    const blocks = scoreboardBlocks({
      header: formatScoreboardHeader(TODAY),
      scoreLine: formatScoreLine(1, 1, 1),
      barLine: report.blocks.find((block) => block.type === "section").text.text.split("\n")[1],
      machineLines: dispatchMachineLines(["G1558"], orders),
      footerLines: report.footerLines,
    });
    assert.equal(blocks[0].type, "header");
    assert.equal(blocks[1].type, "divider");
    assert.equal(blocks[2].type, "section");
    assert.match(blocks[2].text.text, /^Today: 1     MTD: 1     Target: 1\n/);
    assert.equal(blocks.at(-1).text.text.includes("⏳ Tomorrow:"), true);
  });
});

describe("posting rules", () => {
  it("cleans a typed group number", () => {
    assert.equal(cleanGroupToken(" g1558 "), "G1558");
    assert.equal(cleanGroupToken("1555"), "G1555");
    assert.equal(cleanGroupToken(" 1555 "), "G1555");
    assert.equal(cleanGroupToken("G338/9"), "G338/9");
    assert.equal(cleanGroupToken("1555A"), "1555A");
  });

  it("looks up a bare extra number and prints the group on each line", () => {
    const orders = [
      order({
        id: "G1555",
        groupNumber: "G1555",
        customer: "Sehat Matters",
        city: "New Delhi",
      }),
      order({
        id: "G1541",
        groupNumber: "G1541",
        customer: "Aniket Singh",
        city: "Lucknow",
        machineId: "m1541",
        machineNumber: "X35M48",
      }),
    ];
    const machines = [
      packed({ id: "m1541", machineNumber: "X35M48", groupNumber: "G1541" }),
    ];
    const parsed = parseReportRequest({
      date: TODAY,
      groups: ["G1541"],
      extraGroups: ["1555", "G1555"],
    });
    assert.deepEqual(parsed.value.extraGroups, ["G1555"]);
    const report = composeDispatchReport({
      date: TODAY,
      machines,
      orders,
      tickedGroups: parsed.value.groups,
      extraGroups: parsed.value.extraGroups,
      monthlyTarget: 60,
    });
    assert.deepEqual(report.groups, ["G1541", "G1555"]);
    assert.deepEqual(report.machineLines, [
      "✅ G1541 · 👤 Aniket Singh · 📍 Lucknow",
      "✅ G1555 · 👤 Sehat Matters · 📍 New Delhi",
    ]);
    assert.equal(report.text.includes("X35M48"), false);
    assert.equal(report.text.includes("✅ 1555"), false);
  });

  it("counts only free packed machines as ready stock", () => {
    const machines = [
      packed({ id: "free-1", machineNumber: "X35F01", groupNumber: "" }),
      packed({ id: "free-2", machineNumber: "X35F02", groupNumber: "" }),
      packed({ id: "linked", machineNumber: "X35M48", groupNumber: "G1541" }),
      packed({ id: "by-number", machineNumber: "X35M49", groupNumber: "" }),
      packed({ id: "today", machineNumber: "X35M50", groupNumber: "" }),
      packed({
        id: "shipped",
        machineNumber: "X35M51",
        groupNumber: "",
        dispatch: { dispatched: true, date: TODAY },
      }),
    ];
    const orders = [
      order({
        id: "G1541",
        groupNumber: "G1541",
        machineId: "linked",
        machineNumber: "X35M48",
      }),
      order({
        id: "G1549",
        groupNumber: "G1549",
        machineId: "",
        machineNumber: "X35M49",
      }),
      order({
        id: "G1550",
        groupNumber: "G1550",
        machineId: "today",
        machineNumber: "X35M50",
      }),
    ];
    assert.equal(readyStockCount(machines, orders), 2);
    assert.equal(readyStockCount(machines, orders, ["G1550"]), 2);
    const loose = [
      packed({ id: "free-1", machineNumber: "X35F01", groupNumber: "" }),
      packed({ id: "today", machineNumber: "X35M50", groupNumber: "" }),
    ];
    assert.equal(readyStockCount(loose, [], ["G1550"]), 2);
    const held = [
      packed({ id: "free-1", machineNumber: "X35F01", groupNumber: "" }),
      packed({ id: "today", machineNumber: "X35M50", groupNumber: "" }),
    ];
    assert.equal(
      readyStockCount(held, [order({ id: "G1550", groupNumber: "G1550", machineId: "today", machineNumber: "X35M50" })], ["G1550"]),
      1
    );
  });

  it("rejects a bad payload and a second post from production", () => {
    assert.equal(parseReportRequest(null).error, "Send the report as an object.");
    assert.match(parseReportRequest({ date: "16-12-2026", groups: [] }).error, /YYYY-MM-DD/);
    const parsed = parseReportRequest({
      date: TODAY,
      groups: ["G1558", "G1558"],
      extraGroups: ["G1560"],
      pendingLines: ["tomorrow"],
      repost: false,
      text: "ignore me",
      mtd: 999,
    });
    assert.deepEqual(parsed.value.groups, ["G1558"]);
    assert.equal(parsed.value.repost, false);

    const posted = { status: "posted", claimedAtMs: 0 };
    assert.equal(planDispatchPost({ role: ROLES.SALES, repost: false, existing: null }).ok, false);
    assert.equal(planDispatchPost({ role: ROLES.PRODUCTION, repost: false, existing: null }).mode, "create");
    const blocked = planDispatchPost({ role: ROLES.PRODUCTION, repost: false, existing: posted });
    assert.equal(blocked.code, "already-exists");
    const repostBlocked = planDispatchPost({ role: ROLES.PRODUCTION, repost: true, existing: posted });
    assert.equal(repostBlocked.code, "permission-denied");
    assert.equal(planDispatchPost({ role: ROLES.ADMIN, repost: true, existing: posted }).mode, "repost");
  });

  it("blocks a claim that is still fresh and allows one that was abandoned", () => {
    const nowMs = 1_000_000;
    const fresh = planDispatchPost({
      role: ROLES.PRODUCTION,
      repost: false,
      existing: { status: "posting", claimedAtMs: nowMs - 1000 },
      nowMs,
    });
    assert.equal(fresh.code, "aborted");
    const stale = planDispatchPost({
      role: ROLES.PRODUCTION,
      repost: false,
      existing: { status: "posting", claimedAtMs: nowMs - POSTING_STALE_MS - 1 },
      nowMs,
    });
    assert.equal(stale.mode, "create");
  });

  it("accepts only a Slack incoming webhook URL", () => {
    assert.match(assertSlackWebhook("").error, /not set/);
    assert.match(assertSlackWebhook("http://hooks.slack.com/services/T/B/x").error, /https:\/\/hooks\.slack\.com/);
    assert.match(assertSlackWebhook("https://example.com/hook").error, /hooks\.slack\.com/);
    assert.equal(
      assertSlackWebhook("https://hooks.slack.com/services/T000/B000/secret").url,
      "https://hooks.slack.com/services/T000/B000/secret"
    );
  });
});

describe("ops api read of a posted report", () => {
  const saved = {
    status: "posted",
    date: TODAY,
    groups: ["G1558", "G1549"],
    count: 2,
    mtd: 23,
    extras: { groups: ["G1560"], pending: ["tomorrow"] },
    confirmedBy: "production@example.com",
    postedAt: "2026-12-16T12:00:00.000Z",
    text: "Daily dispatch Report",
    reposted: false,
  };

  function read(query, report, key = OPS_KEY) {
    return handleOpsHttp({
      method: "GET",
      urlPath: "/v1/dispatch-reports",
      headers: headers(key),
      query,
      body: null,
      expectedKey: OPS_KEY,
      machines: [],
      orders: [],
      dispatchReport: report,
      now: NOW,
    });
  }

  it("says when the day is not confirmed", () => {
    const result = read({ date: TODAY }, null);
    assert.equal(result.status, 200);
    assert.equal(result.body.confirmed, false);
    assert.equal(result.body.report, null);
    assert.equal(result.body.date, TODAY);
  });

  it("returns the saved report and ignores a claim that has not posted", () => {
    const result = read({ date: TODAY }, saved);
    assert.equal(result.body.confirmed, true);
    assert.deepEqual(result.body.report.groups, ["G1558", "G1549"]);
    assert.equal(result.body.report.count, 2);
    assert.equal(result.body.report.mtd, 23);
    assert.equal(result.body.report.confirmedBy, "production@example.com");
    assert.deepEqual(result.body.report.extras.pending, ["tomorrow"]);
    const posting = read({ date: TODAY }, { ...saved, status: "posting" });
    assert.equal(posting.body.confirmed, false);
  });

  it("defaults a missing date to today in IST and rejects a bad date", () => {
    const result = read({}, saved);
    assert.equal(result.body.date, TODAY);
    assert.equal(result.body.confirmed, true);
    const bad = read({ date: "16 December 2026" }, saved);
    assert.equal(bad.status, 400);
  });

  it("uses the ops key only, and does not accept POST", () => {
    const ordersKey = read({ date: TODAY }, saved, "orders-write-key");
    assert.equal(ordersKey.status, 401);
    const posted = handleOpsHttp({
      method: "POST",
      urlPath: "/v1/dispatch-reports",
      headers: headers(),
      query: { date: TODAY },
      body: {},
      expectedKey: OPS_KEY,
      machines: [],
      orders: [],
      dispatchReport: saved,
      now: NOW,
    });
    assert.equal(posted.status, 405);
    assert.equal(posted.allow, "GET");
  });
});

describe("dispatch report wiring", () => {
  it("posts through the Slack secret and reads the saved doc on the ops API", () => {
    const index = readFileSync(new URL("../functions/index.js", import.meta.url), "utf8");
    const poster = readFileSync(new URL("../functions/dispatchReportApi.js", import.meta.url), "utf8");
    const ops = readFileSync(new URL("../functions/opsApi.js", import.meta.url), "utf8");
    assert.match(index, /export \{ postDispatchReport \} from "\.\/dispatchReportApi\.js"/);
    assert.match(poster, /defineSecret\("SLACK_DISPATCH_REPORT_WEBHOOK"\)/);
    assert.match(poster, /secrets:\s*\[slackDispatchReportWebhook\]/);
    assert.match(poster, /composeDispatchReport/);
    assert.match(poster, /planDispatchPost/);
    assert.match(poster, /status: "posting"/);
    assert.match(poster, /redirect: "error"/);
    assert.equal(poster.includes("hooks.slack.com/services/T"), false);
    assert.match(ops, /DISPATCH_REPORTS/);
    assert.match(ops, /dispatchReport/);
  });
});
