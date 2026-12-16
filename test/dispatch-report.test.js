import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { STATUS } from "../src/constants.js";
import {
  POSTING_LOCK_MS,
  assignBlockReason,
  buildDispatchReport,
  composeDispatchReport,
  decideReportWrite,
  formatReportDate,
  listDispatchRows,
  monthToDateCount,
  parseReportDate,
  prepareDispatchPost,
  todayIst,
} from "../src/domain/dispatchReport.js";
import { handleOpsHttp } from "../src/domain/opsHttp.js";

const OPS_KEY = "ops-write-key";

function packed(overrides = {}) {
  return {
    id: "m35",
    machineNumber: "X35M35",
    groupNumber: "",
    finalPacking: {
      machineBolted: { url: "x" },
      fastnersBox: { url: "x" },
      frontCover: { url: "x" },
      finalPacked: { url: "x" },
    },
    dispatch: { dispatched: false, date: "" },
    delivery: { delivered: false },
    installation: { installed: false },
    ...overrides,
  };
}

function order(overrides = {}) {
  return {
    groupNumber: "G1558",
    status: "Please Ship",
    customer: "Meera Iyer",
    city: "Bengaluru",
    machineId: "",
    machineNumber: "",
    ...overrides,
  };
}

describe("daily dispatch report", () => {
  const orders = [
    order(),
    order({ groupNumber: "G1549", customer: "Arbaz Ahmed", city: "Suntikoppa", status: "Please Ship" }),
    order({ groupNumber: "G1459", status: "Pause Shipment", customer: "Gurminder", city: "New Delhi" }),
    order({
      groupNumber: "G1443",
      customer: "Hemant",
      city: "Pune",
      machineId: "m47",
      machineNumber: "X33M047",
    }),
    order({
      groupNumber: "G1440",
      status: "Please Ship",
      customer: "Vaibhav",
      city: "Mumbai",
      machineId: "m48",
      machineNumber: "X33M048",
    }),
    order({ groupNumber: "G1433C", status: "Cancelled", customer: "Suresh", city: "Madurai" }),
    order({
      groupNumber: "G1490",
      status: "Pause Shipment",
      customer: "Nila",
      city: "Chennai",
      machineId: "m90",
      machineNumber: "X34M090",
    }),
  ];
  const machines = [
    packed({ id: "m35", machineNumber: "X35M35", groupNumber: "G1558" }),
    packed({
      id: "m47",
      machineNumber: "X33M047",
      groupNumber: "G1443",
      dispatch: { dispatched: true, date: "2026-12-16" },
    }),
    packed({
      id: "m48",
      machineNumber: "X33M048",
      groupNumber: "G1440",
      dispatch: { dispatched: true, date: "2026-12-15" },
    }),
    packed({
      id: "m90",
      machineNumber: "X34M090",
      groupNumber: "G1490",
      dispatch: { dispatched: true, date: "2026-12-16" },
    }),
    packed({ id: "m50", machineNumber: "X33M050" }),
  ];
  // G1558 is linked by machine.groupNumber, not by the order's machineId.
  orders[0].machineId = "";

  it("lists Please Ship orders and machines dispatched on that date", () => {
    const rows = listDispatchRows({ orders, machines, date: "2026-12-16" });
    const groups = rows.map((row) => row.groupNumber);
    assert.deepEqual(groups, ["G1443", "G1490", "G1549", "G1558"]);
    const linked = rows.find((row) => row.groupNumber === "G1558");
    assert.equal(linked.customer, "Meera Iyer");
    assert.equal(linked.city, "Bengaluru");
    assert.equal(linked.machineNumber, "X35M35");
    assert.equal(linked.machineStatus, STATUS.PACKED);
    assert.equal(linked.linked, true);
    const open = rows.find((row) => row.groupNumber === "G1549");
    assert.equal(open.machineNumber, "");
    assert.equal(open.linked, false);
    assert.equal(rows.find((row) => row.groupNumber === "G1443").dispatchedOnDate, true);
    assert.equal(rows.find((row) => row.groupNumber === "G1490").machineStatus, STATUS.DISPATCHED);
  });

  it("formats the Slack report and leaves pending orders out of the counts", () => {
    assert.equal(formatReportDate("2026-12-16"), "16 December 2026");
    assert.equal(formatReportDate("2026-12-07"), "7 December 2026");
    const report = buildDispatchReport({
      date: "2026-12-16",
      groups: ["G1558", "G1549", "G1554", "G1559", "G1540", "G1560"],
      mtd: 23,
      pending: "",
      extras: [],
    });
    assert.equal(
      report.text,
      [
        "Daily dispatch Report",
        "",
        ":date: Date: 16 December 2026",
        ":package: Devices Dispatched: 6",
        ":1234: Dispatch Group numbers: G1558 G1549 G1554 G1559 G1540 G1560",
        ":bar_chart: MTD Dispatches: 23",
      ].join("\n")
    );
    assert.equal(report.count, 6);

    const withPending = buildDispatchReport({
      date: "2026-12-03",
      groups: ["G1521", "G1522"],
      mtd: 8,
      pending: "G1531 Arbaz Ahmed (Suntikoppa), G1536 Auramah Hotels (Shimla)",
      extras: ["Machine inventory : 1"],
    });
    assert.equal(withPending.count, 2);
    assert.deepEqual(withPending.groups, ["G1521", "G1522"]);
    assert.match(
      withPending.text,
      /:hourglass_flowing_sand: Pending orders: G1531 Arbaz Ahmed \(Suntikoppa\), G1536 Auramah Hotels \(Shimla\)\nMachine inventory : 1$/
    );
  });

  it("counts the month through today once, including ticked groups that are not marked dispatched yet", () => {
    const count = monthToDateCount({
      machines: [
        { id: "m1", groupNumber: "G1", dispatch: { dispatched: true, date: "2026-12-02" } },
        { id: "m2", groupNumber: "G2", dispatch: { dispatched: true, date: "2026-12-16" } },
        { id: "m3", groupNumber: "G3", dispatch: { dispatched: true, date: "2026-11-30" } },
        { id: "m4", groupNumber: "", dispatch: { dispatched: true, date: "2026-12-04" } },
        { id: "m8", groupNumber: "G8", dispatch: { dispatched: true, date: "2026-12-16" } },
      ],
      orders: [],
      reports: [
        { date: "2026-12-02", posted: true, groups: ["G1", "G9"] },
        { date: "2026-12-16", posted: true, groups: ["IGNORE"] },
        { date: "2026-12-01", posted: false, groups: ["G7"] },
      ],
      date: "2026-12-16",
      groups: ["G2", "G5"],
    });
    assert.equal(count, 5);

    const composed = composeDispatchReport({
      date: "2026-12-16",
      tickedGroups: ["G1549", "G1558"],
      extraGroups: "G1561, G1558",
      pending: "G1570 leaves tomorrow",
      extras: "Machine inventory : 1",
      orders,
      machines,
      reports: [{ date: "2026-12-02", posted: true, groups: ["G1"] }],
    });
    assert.equal(composed.ok, true);
    assert.deepEqual(composed.report.groups, ["G1549", "G1558", "G1561"]);
    assert.equal(composed.report.count, 3);
    assert.equal(composed.report.pending, "G1570 leaves tomorrow");
    assert.ok(composed.report.mtd >= 3);
    assert.equal(composed.report.text.includes("G1570"), true);
    assert.equal(composed.report.groups.includes("G1570"), false);
  });

  it("rejects a second post unless an admin is reposting", () => {
    const posted = { posted: true, posting: false };
    assert.equal(decideReportWrite({ existing: null, role: "Production", repost: false }).ok, true);
    assert.equal(
      decideReportWrite({ existing: posted, role: "Production", repost: false }).code,
      "already-exists"
    );
    assert.equal(
      decideReportWrite({ existing: posted, role: "Production", repost: true }).code,
      "permission-denied"
    );
    assert.equal(decideReportWrite({ existing: posted, role: "Admin", repost: true }).ok, true);
    assert.equal(decideReportWrite({ existing: null, role: "Sales", repost: false }).code, "permission-denied");
    const now = Date.parse("2026-12-16T12:00:00.000Z");
    assert.equal(
      decideReportWrite({
        existing: { posting: true, posted: false, reservedAt: new Date(now - 1000).toISOString() },
        role: "Production",
        repost: false,
        now,
      }).code,
      "aborted"
    );
    assert.equal(
      decideReportWrite({
        existing: { posting: true, posted: false, reservedAt: new Date(now - POSTING_LOCK_MS - 1000).toISOString() },
        role: "Production",
        repost: false,
        now,
      }).ok,
      true
    );

    const blocked = prepareDispatchPost({
      date: "2026-12-16",
      tickedGroups: ["G1558"],
      extraGroups: [],
      pending: "",
      extras: "",
      orders,
      machines,
      reports: [],
      role: "Production",
      repost: false,
      existing: posted,
    });
    assert.equal(blocked.ok, false);
    const missing = composeDispatchReport({
      date: "2026-12-16",
      tickedGroups: ["G9999"],
      extraGroups: "",
      pending: "",
      extras: "",
      orders,
      machines,
      reports: [],
    });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /G9999/);
    const badExtra = composeDispatchReport({
      date: "2026-12-16",
      tickedGroups: ["G1558"],
      extraGroups: "not-a-group",
      pending: "",
      extras: "",
      orders,
      machines,
      reports: [],
    });
    assert.match(badExtra.error, /not-a-group/);
  });

  it("keeps the order-page assign checks", () => {
    const machine = packed({ id: "m50", machineNumber: "X33M050", groupNumber: "" });
    const target = order({ machineId: "", machineNumber: "" });
    assert.equal(assignBlockReason({ order: target, machine }), "");
    assert.match(
      assignBlockReason({ order: target, machine: { ...machine, groupNumber: "G1" } }),
      /already assigned to G1/
    );
    assert.match(
      assignBlockReason({
        order: { ...target, machineId: "other", machineNumber: "X33M099" },
        machine,
      }),
      /Unassign it first/
    );
    assert.match(
      assignBlockReason({
        order: target,
        machine: { ...machine, dispatch: { dispatched: true, date: "2026-12-16" } },
      }),
      /Only a Packed machine/
    );
  });

  it("uses today in IST", () => {
    assert.equal(todayIst(new Date("2026-10-26T18:29:00.000Z")), "2026-10-26");
    assert.equal(todayIst(new Date("2026-10-26T18:30:00.000Z")), "2026-10-27");
    assert.equal(parseReportDate("2026-02-31"), "");
    assert.equal(parseReportDate("16 December 2026"), "");
  });
});

describe("ops dispatch report read", () => {
  function call(overrides = {}) {
    return handleOpsHttp({
      method: "GET",
      urlPath: "/v1/dispatch-reports",
      headers: { "x-api-key": OPS_KEY },
      query: { date: "2026-12-16" },
      expectedKey: OPS_KEY,
      dispatchReport: null,
      ...overrides,
    });
  }

  it("returns the saved report and nothing else", () => {
    const saved = call({
      dispatchReport: {
        posted: true,
        date: "2026-12-16",
        groups: ["G1558", "G1549"],
        count: 2,
        mtd: 23,
        pending: "G1570 tomorrow",
        extras: ["Machine inventory : 1"],
        extraGroups: ["G1561"],
        confirmedBy: "ground@example.com",
        postedAt: "2026-12-16T14:30:00.000Z",
        text: "Daily dispatch Report\n\n:date: Date: 16 December 2026",
        secretWebhook: "https://hooks.slack.com/services/SECRET",
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.confirmed, true);
    assert.equal(saved.body.date, "2026-12-16");
    assert.deepEqual(saved.body.report.groups, ["G1558", "G1549"]);
    assert.equal(saved.body.report.mtd, 23);
    assert.equal(saved.body.report.confirmedBy, "ground@example.com");
    assert.equal(saved.body.report.secretWebhook, undefined);
    assert.equal(JSON.stringify(saved.body).includes("SECRET"), false);

    const missing = call();
    assert.equal(missing.body.confirmed, false);
    assert.equal(missing.body.report, null);

    const inProgress = call({ dispatchReport: { posted: false, posting: true, date: "2026-12-16" } });
    assert.equal(inProgress.body.confirmed, false);
  });

  it("requires the ops key, a date, and GET", () => {
    assert.equal(call({ headers: {} }).status, 401);
    assert.equal(call({ headers: { authorization: "Bearer orders-write-key" } }).status, 401);
    assert.equal(call({ query: {} }).status, 400);
    assert.equal(call({ query: { date: "16 December 2026" } }).status, 400);
    const posted = call({ method: "POST" });
    assert.equal(posted.status, 405);
    assert.equal(posted.allow, "GET");
  });
});

describe("dispatch report function source", () => {
  const fn = readFileSync(new URL("../functions/dispatchReport.js", import.meta.url), "utf8");
  const index = readFileSync(new URL("../functions/index.js", import.meta.url), "utf8");
  const ops = readFileSync(new URL("../functions/opsApi.js", import.meta.url), "utf8");
  const page = readFileSync(new URL("../src/pages/DispatchReport.jsx", import.meta.url), "utf8");
  const client = readFileSync(new URL("../src/utils/dispatchReportsApi.js", import.meta.url), "utf8");

  it("posts from the function with the webhook secret, not from the browser", () => {
    assert.match(fn, /defineSecret\("SLACK_DISPATCH_REPORT_WEBHOOK"\)/);
    assert.match(fn, /secrets:\s*\[slackDispatchReportWebhook\]/);
    assert.match(fn, /fetch\(url/);
    assert.match(fn, /collection\(DISPATCH_REPORTS\)/);
    assert.equal(fn.includes("hooks.slack.com"), false);
    assert.match(index, /export \{ postDispatchReport \} from "\.\/dispatchReport\.js"/);
    assert.match(ops, /collection\("dispatchReports"\)/);
    assert.equal(ops.includes("SLACK_DISPATCH_REPORT_WEBHOOK"), false);
    assert.equal(page.includes("hooks.slack.com"), false);
    assert.equal(page.includes("SLACK_"), false);
    assert.match(client, /httpsCallable\(functions, "postDispatchReport"\)/);
    assert.equal(client.includes("hooks.slack.com"), false);
  });
});
