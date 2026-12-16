import { STATUS } from "../constants.js";
import { canonicalOrderStatus, machineForOrder, normalizeGroupNumber } from "./orderModel.js";
import { computeStatus } from "../utils/status.js";

// Ground-team daily dispatch report. The screen and the Cloud Function both
// use this module, so the preview and the Slack message are the same text.
// Pending orders are listed for the next day or so and are never counted.

export const DISPATCH_REPORTS = "dispatchReports";
export const POSTING_LOCK_MS = 2 * 60 * 1000;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const GROUP_TOKEN = /^G[A-Za-z0-9][A-Za-z0-9./_-]{0,40}$/;
const MAX_PENDING = 2000;
const MAX_EXTRA_LINES = 8;
const MAX_EXTRA_LINE = 300;
const MAX_GROUPS = 80;

export function todayIst(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function parseReportDate(value) {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return "";
  const year = Number(text.slice(0, 4));
  const month = Number(text.slice(5, 7));
  const day = Number(text.slice(8, 10));
  if (year < 2020 || year > 2100) return "";
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return "";
  }
  return text;
}

export function formatReportDate(iso) {
  const date = parseReportDate(iso);
  if (!date) return "";
  const day = Number(date.slice(8, 10));
  const month = MONTHS[Number(date.slice(5, 7)) - 1];
  return `${day} ${month} ${date.slice(0, 4)}`;
}

export function groupKey(value) {
  return normalizeGroupNumber(value).toUpperCase();
}

function dispatchedDate(machine) {
  if (!machine?.dispatch?.dispatched) return "";
  return String(machine.dispatch.date || "").slice(0, 10);
}

function isCancelled(order) {
  return (
    canonicalOrderStatus(order?.status) === "Cancelled" ||
    canonicalOrderStatus(order?.sheetStatus) === "Cancelled"
  );
}

// On the list for this date: a Please Ship order that has not already left
// on a different day (packed, still in the factory, or not linked yet), plus
// any order whose machine was dispatched on this date.
export function orderOnDispatchDate(order, machine, date) {
  if (!order || !parseReportDate(date) || isCancelled(order)) return false;
  const sent = dispatchedDate(machine);
  if (sent && sent === date) return true;
  if (canonicalOrderStatus(order.status) !== "Please Ship") return false;
  if (sent && sent !== date) return false;
  return true;
}

export function listDispatchRows({ orders, machines, date }) {
  const rows = [];
  const seen = new Set();
  for (const order of orders || []) {
    const groupNumber = normalizeGroupNumber(order?.groupNumber);
    if (!groupNumber || seen.has(groupKey(groupNumber))) continue;
    const machine = machineForOrder(order, machines);
    if (!orderOnDispatchDate(order, machine, date)) continue;
    seen.add(groupKey(groupNumber));
    const machineNumber = machine?.machineNumber || order.machineNumber || "";
    rows.push({
      groupNumber,
      customer: String(order.customer || "").trim(),
      city: String(order.city || "").trim(),
      machineNumber,
      linked: Boolean(machine || machineNumber),
      machineStatus: machine ? computeStatus(machine) : "",
      dispatchedOnDate: dispatchedDate(machine) === date,
      order,
      machine,
    });
  }
  rows.sort((a, b) => a.groupNumber.localeCompare(b.groupNumber, undefined, { numeric: true }));
  return rows;
}

export function parseGroupList(text) {
  const tokens = String(text || "")
    .split(/[\s,]+/)
    .map((part) => normalizeGroupNumber(part))
    .filter(Boolean);
  const groups = [];
  const errors = [];
  const seen = new Set();
  for (const token of tokens) {
    if (!GROUP_TOKEN.test(token)) {
      errors.push(token);
      continue;
    }
    const key = groupKey(token);
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push(token);
  }
  return { groups, errors };
}

export function parseExtraLines(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > MAX_EXTRA_LINES) {
    return { lines: [], error: `Keep extra lines to ${MAX_EXTRA_LINES} or fewer.` };
  }
  if (lines.some((line) => line.length > MAX_EXTRA_LINE)) {
    return { lines: [], error: `Each extra line must be ${MAX_EXTRA_LINE} characters or fewer.` };
  }
  return { lines, error: "" };
}

export function normalizePending(text) {
  return String(text || "")
    .trim()
    .replace(/\s*\n+\s*/g, ", ")
    .replace(/\s{2,}/g, " ");
}

function pendingLine(text) {
  const pending = normalizePending(text);
  if (!pending) return "";
  if (pending.startsWith(":hourglass_flowing_sand:")) return pending;
  return `:hourglass_flowing_sand: Pending orders: ${pending}`;
}

function groupForMachine(machine, orders) {
  const direct = normalizeGroupNumber(machine?.groupNumber);
  if (direct) return direct;
  const order = (orders || []).find((item) => machineForOrder(item, [machine]));
  return normalizeGroupNumber(order?.groupNumber);
}

function addGroupKey(keys, value) {
  const key = groupKey(value);
  if (key) keys.add(`g:${key}`);
}

// Dispatches from the 1st of the month through `date`. Today's figure is the
// groups the team ticked (plus extra group numbers), not machines they left
// unticked. A group already counted on an earlier day is not counted again.
export function monthToDateCount({ machines, orders, reports, date, groups }) {
  const parsed = parseReportDate(date);
  if (!parsed) return 0;
  const month = parsed.slice(0, 7);
  const keys = new Set();
  for (const machine of machines || []) {
    const sent = dispatchedDate(machine);
    if (!sent || sent.slice(0, 7) !== month || sent >= parsed) continue;
    const group = groupForMachine(machine, orders);
    if (group) addGroupKey(keys, group);
    else if (machine?.id) keys.add(`m:${machine.id}`);
  }
  for (const report of reports || []) {
    if (report?.posted !== true) continue;
    const reportDate = parseReportDate(report.date);
    if (!reportDate || reportDate.slice(0, 7) !== month || reportDate >= parsed) continue;
    for (const group of report.groups || []) addGroupKey(keys, group);
  }
  for (const group of groups || []) addGroupKey(keys, group);
  return keys.size;
}

export function buildDispatchReport({ date, groups, mtd, pending, extras }) {
  const listed = Array.isArray(groups) ? groups.filter(Boolean) : [];
  const extraLines = Array.isArray(extras) ? extras.map((line) => String(line || "").trim()).filter(Boolean) : [];
  const pendingText = normalizePending(pending);
  const lines = [
    "Daily dispatch Report",
    "",
    `:date: Date: ${formatReportDate(date)}`,
    `:package: Devices Dispatched: ${listed.length}`,
    `:1234: Dispatch Group numbers: ${listed.length ? listed.join(" ") : "None"}`,
    `:bar_chart: MTD Dispatches: ${mtd}`,
  ];
  const pendingRow = pendingLine(pendingText);
  if (pendingRow) lines.push(pendingRow);
  lines.push(...extraLines);
  return {
    date,
    groups: listed,
    count: listed.length,
    mtd,
    pending: pendingText,
    extras: extraLines,
    text: lines.join("\n"),
  };
}

export function reservedAtMillis(value) {
  if (!value) return 0;
  if (typeof value.toDate === "function") {
    const date = value.toDate();
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date.getTime() : 0;
  }
  if (typeof value === "object" && typeof value.seconds === "number") {
    return value.seconds * 1000;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

export function decideReportWrite({ existing, role, repost, now = Date.now() }) {
  if (role !== "Admin" && role !== "Production") {
    return { ok: false, code: "permission-denied", error: "You don't have access to post the dispatch report." };
  }
  const posted = existing?.posted === true;
  if (existing?.posting === true) {
    const reserved = reservedAtMillis(existing.reservedAt);
    if (reserved && now - reserved < POSTING_LOCK_MS) {
      return { ok: false, code: "aborted", error: "A post for this date is already in progress." };
    }
  }
  if (posted && !repost) {
    return { ok: false, code: "already-exists", error: "This date was already posted. An admin can repost it." };
  }
  if (posted && repost && role !== "Admin") {
    return { ok: false, code: "permission-denied", error: "Only an admin can repost a dispatch report." };
  }
  return { ok: true, repost: Boolean(posted && repost) };
}

function cleanGroup(value) {
  const group = normalizeGroupNumber(value);
  if (!group || !GROUP_TOKEN.test(group)) return "";
  return group;
}

export function composeDispatchReport({
  date,
  tickedGroups,
  extraGroups,
  pending,
  extras,
  orders,
  machines,
  reports,
}) {
  const parsed = parseReportDate(date);
  if (!parsed) return { ok: false, code: "invalid-argument", error: "date must be YYYY-MM-DD." };

  const rows = listDispatchRows({ orders, machines, date: parsed });
  const allowed = new Map(rows.map((row) => [groupKey(row.groupNumber), row.groupNumber]));
  const ticked = [];
  const seen = new Set();
  for (const raw of tickedGroups || []) {
    const group = cleanGroup(raw);
    if (!group) {
      return { ok: false, code: "invalid-argument", error: "One of the ticked rows is not a group number." };
    }
    const key = groupKey(group);
    if (!allowed.has(key)) {
      return { ok: false, code: "invalid-argument", error: `${group} is not on the list for ${parsed}.` };
    }
    if (seen.has(key)) continue;
    seen.add(key);
    ticked.push(allowed.get(key));
  }
  ticked.sort(
    (a, b) =>
      rows.findIndex((row) => groupKey(row.groupNumber) === groupKey(a)) -
      rows.findIndex((row) => groupKey(row.groupNumber) === groupKey(b))
  );

  const parsedExtras = Array.isArray(extraGroups) ? { groups: extraGroups.map(cleanGroup).filter(Boolean), errors: extraGroups.filter((item) => !cleanGroup(item) && normalizeGroupNumber(item)) } : parseGroupList(extraGroups);
  if (parsedExtras.errors?.length) {
    return { ok: false, code: "invalid-argument", error: `Not a group number: ${parsedExtras.errors[0]}.` };
  }
  const extra = [];
  for (const group of parsedExtras.groups || []) {
    if (!group) {
      return { ok: false, code: "invalid-argument", error: "Extra group numbers have to look like G1558." };
    }
    const key = groupKey(group);
    if (seen.has(key)) continue;
    seen.add(key);
    extra.push(group);
  }

  const groups = [...ticked, ...extra];
  if (groups.length > MAX_GROUPS) {
    return { ok: false, code: "invalid-argument", error: `Keep the report to ${MAX_GROUPS} groups or fewer.` };
  }

  const pendingText = normalizePending(pending);
  if (pendingText.length > MAX_PENDING) {
    return { ok: false, code: "invalid-argument", error: "Pending orders text is too long." };
  }
  const extraLines = typeof extras === "string" || extras == null ? parseExtraLines(extras) : parseExtraLines((extras || []).join("\n"));
  if (extraLines.error) return { ok: false, code: "invalid-argument", error: extraLines.error };

  const mtd = monthToDateCount({ machines, orders, reports, date: parsed, groups });
  const report = buildDispatchReport({
    date: parsed,
    groups,
    mtd,
    pending: pendingText,
    extras: extraLines.lines,
  });
  return {
    ok: true,
    tickedGroups: ticked,
    extraGroups: extra,
    report,
  };
}

export function prepareDispatchPost({
  date,
  tickedGroups,
  extraGroups,
  pending,
  extras,
  orders,
  machines,
  reports,
  role,
  repost = false,
  existing = null,
  now,
}) {
  const access = decideReportWrite({ existing, role, repost: Boolean(repost), now });
  if (!access.ok) return access;
  const composed = composeDispatchReport({
    date,
    tickedGroups,
    extraGroups,
    pending,
    extras,
    orders,
    machines,
    reports,
  });
  if (!composed.ok) return composed;
  return { ...composed, repost: access.repost };
}

export function publicDispatchReport(data) {
  if (!data || data.posted !== true) return null;
  const groups = Array.isArray(data.groups) ? data.groups : [];
  return {
    date: data.date || "",
    groups,
    count: Number.isFinite(data.count) ? data.count : groups.length,
    mtd: Number.isFinite(data.mtd) ? data.mtd : null,
    pending: data.pending || "",
    extras: Array.isArray(data.extras) ? data.extras : [],
    extraGroups: Array.isArray(data.extraGroups) ? data.extraGroups : [],
    confirmedBy: data.confirmedBy || "",
    postedAt: typeof data.postedAt === "string" ? data.postedAt : null,
    text: data.text || "",
  };
}

export function assignBlockReason({ order, machine }) {
  if (!order) return "That order no longer exists.";
  if (!machine) return "That machine no longer exists.";
  if (order.machineId && order.machineId !== machine.id) {
    return `This order already has machine ${order.machineNumber || order.machineId}. Unassign it first.`;
  }
  if (machine.groupNumber && machine.groupNumber !== order.groupNumber) {
    return `${machine.machineNumber} is already assigned to ${machine.groupNumber}.`;
  }
  if (computeStatus(machine) !== STATUS.PACKED) {
    return "Only a Packed machine can be assigned to an order.";
  }
  return "";
}
