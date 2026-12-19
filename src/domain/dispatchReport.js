import { ROLES, STATUS } from "../constants.js";
import {
  ORDER_STATUSES,
  canonicalOrderStatus,
  isSafeGroupId,
  machineForOrder,
  normalizeGroupNumber,
} from "./orderModel.js";
import { computeStatus } from "../utils/status.js";

// One document per calendar day. The id is the YYYY-MM-DD report date so a
// second post for that day has to go through the admin repost path.
export const DISPATCH_REPORTS = "dispatchReports";

// Monthly target lives at settings/dispatchReport.monthlyTarget. Missing or
// invalid values use this default so a post still goes out.
export const DISPATCH_SETTINGS_COLLECTION = "settings";
export const DISPATCH_SETTINGS_DOC = "dispatchReport";
export const DEFAULT_MONTHLY_TARGET = 60;
export const SCOREBOARD_BAR_WIDTH = 20;

export const MAX_GROUPS = 80;
export const MAX_PENDING_LINES = 8;
export const MAX_PENDING_LENGTH = 300;
// A crashed post leaves a "posting" claim. After this, another try can proceed.
export const POSTING_STALE_MS = 2 * 60 * 1000;

const SHIPPED = new Set([STATUS.DISPATCHED, STATUS.DELIVERED, STATUS.INSTALLED]);

// en-CA is not used: en-US parts with Asia/Kolkata are YYYY-MM-DD.
// UTC midnight is the previous evening in India, so the report date is IST.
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

export function parseIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 2020 || year > 2100) return null;
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return value;
}

export function formatReportDate(iso) {
  const parsed = parseIsoDate(iso);
  if (!parsed) return "";
  const year = Number(parsed.slice(0, 4));
  const month = Number(parsed.slice(5, 7));
  const day = Number(parsed.slice(8, 10));
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

export function timestampMillis(value) {
  if (value == null || value === "") return 0;
  if (typeof value === "number" && Number.isFinite(value)) return value;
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

export function machineDispatchDate(machine) {
  if (!machine?.dispatch?.dispatched) return "";
  return parseIsoDate(String(machine.dispatch.date || "").trim().slice(0, 10)) || "";
}

function salesStatus(order) {
  const canonical = canonicalOrderStatus(order?.status);
  if (canonical) return canonical;
  return ORDER_STATUSES.includes(order?.status) ? order.status : "";
}

function isCancelled(order) {
  return salesStatus(order) === "Cancelled" || canonicalOrderStatus(order?.sheetStatus) === "Cancelled";
}

function shippingDay(order) {
  return parseIsoDate(String(order?.shippingDate || "").trim().slice(0, 10)) || "";
}

// Still waiting to leave. A machine already dispatched, delivered, or installed
// is not "ready", even when sales status is still Please Ship.
function isOpenPleaseShip(order, machine, dispatchedOn) {
  if (!order || isCancelled(order)) return false;
  if (salesStatus(order) !== "Please Ship") return false;
  if (dispatchedOn) return false;
  if (machine && SHIPPED.has(computeStatus(machine))) return false;
  if (
    !machine &&
    (order.machineId || order.machineNumber) &&
    SHIPPED.has(order.fulfillmentStatus)
  ) {
    return false;
  }
  return true;
}

// Orders going out on `date`:
// - a linked machine dispatched on that date, and
// - Please Ship / ready orders. The ready queue is shown for today (IST).
//   On another date it is shown only when shippingDate is that date.
//   Ready orders already shipped on a different day are left off.
export function ordersForDispatchDay({ orders, machines, date, today }) {
  if (!parseIsoDate(date)) return [];
  const rows = [];
  const seen = new Set();
  for (const order of orders || []) {
    const groupNumber = cleanGroupToken(String(order?.groupNumber || ""));
    if (!groupNumber || seen.has(groupNumber)) continue;
    const machine = machineForOrder(order, machines);
    const dispatchedOn = machineDispatchDate(machine);
    const onThisDate = dispatchedOn === date;
    const ready = isOpenPleaseShip(order, machine, dispatchedOn);
    const showReady = ready && (date === today || shippingDay(order) === date);
    if (!onThisDate && !showReady) continue;
    seen.add(groupNumber);
    const machineNumber = machine?.machineNumber || order.machineNumber || "";
    const linked = Boolean(machine || order.machineId || order.machineNumber);
    rows.push({
      groupNumber,
      customer: String(order.customer || "").trim(),
      city: String(order.city || "").trim(),
      machineNumber,
      linked,
      machineStatus: machine ? computeStatus(machine) : linked ? String(order.fulfillmentStatus || "") : "",
      dispatchedOnDate: onThisDate,
      order,
      machine,
    });
  }
  rows.sort((a, b) => {
    if (a.dispatchedOnDate !== b.dispatchedOnDate) return a.dispatchedOnDate ? -1 : 1;
    return a.groupNumber.localeCompare(b.groupNumber, undefined, { numeric: true });
  });
  return rows;
}

// Devices already marked dispatched on other days of this calendar month.
// The report date itself is counted from the ticked groups, not from these.
export function priorMonthDispatches(machines, reportDate) {
  const ids = new Set();
  const groups = new Set();
  let count = 0;
  if (!parseIsoDate(reportDate)) return { count, ids, groups };
  const month = reportDate.slice(0, 7);
  for (const machine of machines || []) {
    const day = machineDispatchDate(machine);
    if (!day || day === reportDate || day.slice(0, 7) !== month) continue;
    const id = machine?.id || `${machine?.machineNumber || "machine"}:${day}`;
    if (ids.has(id)) continue;
    ids.add(id);
    count += 1;
    const group = cleanGroupToken(String(machine?.groupNumber || ""));
    if (group) groups.add(group);
  }
  return { count, ids, groups };
}

function dedupeGroups(values) {
  const out = [];
  const seen = new Set();
  for (const value of values || []) {
    const group = cleanGroupToken(typeof value === "string" ? value : "");
    if (!group || seen.has(group)) continue;
    seen.add(group);
    out.push(group);
  }
  return out;
}

function overlapCount(groups, prior, orders, machines) {
  let overlap = 0;
  for (const group of groups) {
    if (prior.groups.has(group)) {
      overlap += 1;
      continue;
    }
    const order = (orders || []).find((item) => cleanGroupToken(String(item?.groupNumber || "")) === group);
    const machine = order ? machineForOrder(order, machines) : null;
    if (machine?.id && prior.ids.has(machine.id)) overlap += 1;
  }
  return overlap;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function normalizeMonthlyTarget(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 10000) return DEFAULT_MONTHLY_TARGET;
  return Math.round(number);
}

export function monthlyTargetFromDoc(data) {
  if (!data || data.monthlyTarget == null || data.monthlyTarget === "") return DEFAULT_MONTHLY_TARGET;
  return normalizeMonthlyTarget(data.monthlyTarget);
}

export function addIsoDays(iso, days) {
  const parsed = parseIsoDate(iso);
  if (!parsed) return "";
  const year = Number(parsed.slice(0, 4));
  const month = Number(parsed.slice(5, 7));
  const day = Number(parsed.slice(8, 10));
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  const y = utc.getUTCFullYear();
  const m = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const d = String(utc.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatScoreboardHeader(iso) {
  const parsed = parseIsoDate(iso);
  if (!parsed) return "📦🚚 Dispatch Report 🗓️";
  const month = Number(parsed.slice(5, 7));
  const day = Number(parsed.slice(8, 10));
  const utc = new Date(Date.UTC(Number(parsed.slice(0, 4)), month - 1, day));
  return `📦🚚 Dispatch Report · ${WEEKDAYS[utc.getUTCDay()]} ${day} ${MONTHS[month - 1]} 🗓️`;
}

// 20 blocks. Nearest block, percent rounded. The bar stops at full; the percent does not.
export function scoreboardProgress(mtd, target) {
  const goal = normalizeMonthlyTarget(target);
  const ratio = goal > 0 ? mtd / goal : 0;
  const percent = Math.round(ratio * 100);
  let filled = Math.round(ratio * SCOREBOARD_BAR_WIDTH);
  if (!Number.isFinite(filled) || filled < 0) filled = 0;
  if (filled > SCOREBOARD_BAR_WIDTH) filled = SCOREBOARD_BAR_WIDTH;
  const bar = `${"▓".repeat(filled)}${"░".repeat(SCOREBOARD_BAR_WIDTH - filled)}`;
  return {
    percent,
    filled,
    barLine: `${bar}  ${percent}%`,
  };
}

export function formatScoreLine(count, mtd, target) {
  return `Today: ${count}     MTD: ${mtd}     Target: ${target}`;
}

function findOrder(orders, group) {
  return (orders || []).find((item) => cleanGroupToken(String(item?.groupNumber || "")) === group) || null;
}

function machineForGroup(group, order, machines) {
  const linked = order ? machineForOrder(order, machines) : null;
  if (linked) return linked;
  return (machines || []).find((machine) => cleanGroupToken(String(machine?.groupNumber || "")) === group) || null;
}

function plainLabel(value) {
  const text = String(value || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  return text || "—";
}

export function dispatchMachineLines(groups, orders) {
  return (groups || []).map((group) => {
    const order = findOrder(orders, group);
    const customer = plainLabel(order?.customer);
    const city = plainLabel(order?.city);
    return `✅ ${plainLabel(group)} · 👤 ${customer} · 📍 ${city}`;
  });
}

function orderHasMachine(order, machine) {
  return Boolean(machine || String(order?.machineId || "").trim() || String(order?.machineNumber || "").trim());
}

// Linked orders whose shipping date is the next calendar day. Unlinked orders
// stay off this line, and so does anything already counted in today's report.
export function tomorrowShipments({ date, orders, machines, excludeGroups }) {
  const next = addIsoDays(date, 1);
  const skip = new Set(excludeGroups || []);
  const rows = [];
  const seen = new Set();
  if (!next) return rows;
  for (const order of orders || []) {
    const group = cleanGroupToken(String(order?.groupNumber || ""));
    if (!group || seen.has(group) || skip.has(group)) continue;
    if (isCancelled(order) || shippingDay(order) !== next) continue;
    const machine = machineForOrder(order, machines);
    if (!orderHasMachine(order, machine)) continue;
    const dispatchedOn = machineDispatchDate(machine);
    if (dispatchedOn) continue;
    if (machine && SHIPPED.has(computeStatus(machine))) continue;
    if (!machine && SHIPPED.has(order?.fulfillmentStatus)) continue;
    seen.add(group);
    rows.push({ group, customer: String(order.customer || "").replace(/\s+/g, " ").trim() });
  }
  rows.sort((a, b) => a.group.localeCompare(b.group, undefined, { numeric: true }));
  return rows;
}

export function formatTomorrowLine(rows) {
  if (!rows?.length) return "";
  const parts = rows.map((row) => (row.customer ? `${row.group} ${row.customer}` : row.group));
  return `⏳ Tomorrow: ${parts.join(", ")}`;
}

// Packed machines that are not on an order, have no group number, and are not
// the machine behind a group confirmed in today's report.
export function readyStockCount(machines, orders, dispatchedGroups = []) {
  const linkedIds = new Set();
  const linkedNumbers = new Set();
  for (const order of orders || []) {
    if (order?.machineId) linkedIds.add(order.machineId);
    const number = String(order?.machineNumber || "").trim();
    if (number) linkedNumbers.add(number);
  }
  for (const group of dispatchedGroups || []) {
    const order = findOrder(orders, cleanGroupToken(String(group || "")));
    const machine = machineForGroup(cleanGroupToken(String(group || "")), order, machines);
    if (machine?.id) linkedIds.add(machine.id);
    const number = String(machine?.machineNumber || order?.machineNumber || "").trim();
    if (number) linkedNumbers.add(number);
  }
  const seen = new Set();
  let count = 0;
  for (const machine of machines || []) {
    if (!machine?.id || seen.has(machine.id)) continue;
    seen.add(machine.id);
    if (computeStatus(machine) !== STATUS.PACKED) continue;
    if (cleanGroupToken(String(machine.groupNumber || ""))) continue;
    if (linkedIds.has(machine.id)) continue;
    const number = String(machine.machineNumber || "").trim();
    if (number && linkedNumbers.has(number)) continue;
    count += 1;
  }
  return count;
}

export function formatReadyStockLine(count) {
  if (!(count > 3)) return "";
  return `🏭 Ready stock: ${count} packed machines`;
}

export function formatTargetHitLine(mtd, target) {
  if (target > 0 && mtd >= target) return "🎉 Target hit!";
  return "";
}

function slackMrkdwn(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const SLACK_SECTION_LIMIT = 2900;

function chunkLines(lines) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const line of lines) {
    const next = size + line.length + (current.length ? 1 : 0);
    if (current.length && next > SLACK_SECTION_LIMIT) {
      chunks.push(current.join("\n"));
      current = [line];
      size = line.length;
    } else {
      current.push(line);
      size = next;
    }
  }
  if (current.length) chunks.push(current.join("\n"));
  return chunks;
}

export function scoreboardBlocks({ header, scoreLine, barLine, machineLines, footerLines }) {
  const blocks = [
    { type: "header", text: { type: "plain_text", text: header, emoji: true } },
    { type: "divider" },
    { type: "section", text: { type: "mrkdwn", text: slackMrkdwn(`${scoreLine}\n${barLine}`) } },
  ];
  if (machineLines.length) {
    blocks.push({ type: "divider" });
    for (const chunk of chunkLines(machineLines)) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text: slackMrkdwn(chunk) } });
    }
  }
  if (footerLines.length) {
    blocks.push({ type: "divider" });
    blocks.push({ type: "section", text: { type: "mrkdwn", text: slackMrkdwn(footerLines.join("\n")) } });
  }
  return blocks;
}

export function formatScoreboardText({ header, scoreLine, barLine, machineLines, footerLines }) {
  const parts = [header, "", scoreLine, barLine];
  if (machineLines.length) parts.push("", ...machineLines);
  if (footerLines.length) parts.push("", ...footerLines);
  return parts.join("\n");
}

// `groups` is everything counted today: ticked rows, then extra group numbers.
// Free-text pending lines are not part of the scoreboard.
export function composeDispatchReport({ date, machines, orders, tickedGroups, extraGroups, monthlyTarget }) {
  if (!parseIsoDate(date)) {
    throw new Error("composeDispatchReport requires a YYYY-MM-DD date.");
  }
  const ticked = dedupeGroups(tickedGroups);
  const extras = dedupeGroups(extraGroups).filter((group) => !ticked.includes(group));
  const groups = [...ticked, ...extras];
  const prior = priorMonthDispatches(machines, date);
  const overlap = overlapCount(groups, prior, orders, machines);
  const count = groups.length;
  const mtd = prior.count + count - overlap;
  const target = normalizeMonthlyTarget(monthlyTarget);
  const header = formatScoreboardHeader(date);
  const scoreLine = formatScoreLine(count, mtd, target);
  const { barLine, percent } = scoreboardProgress(mtd, target);
  const machineLines = dispatchMachineLines(groups, orders, machines);
  const tomorrow = tomorrowShipments({ date, orders, machines, excludeGroups: groups });
  const readyStock = readyStockCount(machines, orders, groups);
  const footerLines = [
    formatTomorrowLine(tomorrow),
    formatReadyStockLine(readyStock),
    formatTargetHitLine(mtd, target),
  ].filter(Boolean);
  const text = formatScoreboardText({ header, scoreLine, barLine, machineLines, footerLines });
  const blocks = scoreboardBlocks({ header, scoreLine, barLine, machineLines, footerLines });
  return {
    date,
    groups,
    count,
    mtd,
    monthlyTarget: target,
    percent,
    readyStock,
    tomorrow,
    extras: { groups: extras, pending: [] },
    machineLines,
    footerLines,
    text,
    blocks,
  };
}

export function cleanGroupToken(value) {
  if (typeof value !== "string") return "";
  let text = normalizeGroupNumber(value).replace(/\s+/g, "");
  if (!text) return "";
  if (/^\d+$/.test(text)) text = `G${text}`;
  else if (/^g/i.test(text)) text = `G${text.slice(1)}`;
  return text;
}

function parseGroupList(value, label) {
  if (value == null) return { value: [] };
  if (!Array.isArray(value)) return { error: `${label} must be a list of group numbers.` };
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string") return { error: `${label} must be text.` };
    const token = cleanGroupToken(item);
    if (!token) continue;
    if (!isSafeGroupId(token) || token.length > 80) {
      return { error: `${token.slice(0, 40)} is not a usable group number.` };
    }
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return { value: out };
}

function parsePending(value) {
  if (value == null) return { value: [] };
  if (!Array.isArray(value)) return { error: "pendingLines must be a list of text lines." };
  if (value.length > MAX_PENDING_LINES) {
    return { error: `At most ${MAX_PENDING_LINES} pending lines.` };
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") return { error: "Pending lines must be text." };
    const line = item.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
    if (!line) continue;
    if (line.length > MAX_PENDING_LENGTH) {
      return { error: `Pending lines must be ${MAX_PENDING_LENGTH} characters or fewer.` };
    }
    out.push(line);
  }
  return { value: out };
}

export function parseReportRequest(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { error: "Send the report as an object." };
  }
  const date = parseIsoDate(typeof data.date === "string" ? data.date.trim() : "");
  if (!date) return { error: "date must be YYYY-MM-DD." };
  const groups = parseGroupList(data.groups, "groups");
  if (groups.error) return groups;
  const extraGroups = parseGroupList(data.extraGroups, "extraGroups");
  if (extraGroups.error) return extraGroups;
  const pendingLines = parsePending(data.pendingLines);
  if (pendingLines.error) return pendingLines;
  if (groups.value.length + extraGroups.value.length > MAX_GROUPS) {
    return { error: `At most ${MAX_GROUPS} group numbers.` };
  }
  if (data.repost != null && typeof data.repost !== "boolean") {
    return { error: "repost must be true or false." };
  }
  return {
    value: {
      date,
      groups: groups.value,
      extraGroups: extraGroups.value,
      pendingLines: pendingLines.value,
      repost: data.repost === true,
    },
  };
}

// The webhook is a Firebase secret. Reject anything that is not a Slack
// incoming-webhook URL so a bad value cannot post the report elsewhere.
export function assertSlackWebhook(url) {
  const text = String(url || "").trim();
  if (!text) {
    return {
      error: "SLACK_DISPATCH_REPORT_WEBHOOK is not set. Set that secret to a Slack incoming webhook, then try again.",
    };
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { error: "SLACK_DISPATCH_REPORT_WEBHOOK is not a valid URL." };
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "hooks.slack.com") {
    return { error: "SLACK_DISPATCH_REPORT_WEBHOOK must be an https://hooks.slack.com/ incoming webhook." };
  }
  return { url: text };
}

export function planDispatchPost({ role, repost, existing, nowMs = Date.now() }) {
  if (role !== ROLES.ADMIN && role !== ROLES.PRODUCTION) {
    return {
      ok: false,
      code: "permission-denied",
      error: "Only production or an admin can post the dispatch report.",
    };
  }
  if (repost && role !== ROLES.ADMIN) {
    return {
      ok: false,
      code: "permission-denied",
      error: "Only an admin can repost a dispatch report.",
    };
  }
  const status = existing?.status || "";
  if (status === "posted" && !repost) {
    return {
      ok: false,
      code: "already-exists",
      error: "This date was already posted. An admin can repost it.",
    };
  }
  if (status === "posting" && !repost) {
    const age = nowMs - Number(existing?.claimedAtMs || 0);
    if (Number.isFinite(age) && age >= 0 && age < POSTING_STALE_MS) {
      return {
        ok: false,
        code: "aborted",
        error: "A post for this date is already in progress.",
      };
    }
  }
  return { ok: true, mode: status === "posted" && repost ? "repost" : "create" };
}

export function publicDispatchReport(report) {
  if (!report || report.status !== "posted") return null;
  const date = parseIsoDate(typeof report.date === "string" ? report.date : "");
  if (!date) return null;
  return {
    date,
    groups: Array.isArray(report.groups) ? report.groups : [],
    count: Number.isFinite(Number(report.count)) ? Number(report.count) : 0,
    mtd: Number.isFinite(Number(report.mtd)) ? Number(report.mtd) : 0,
    extras: {
      groups: Array.isArray(report.extras?.groups) ? report.extras.groups : [],
      pending: Array.isArray(report.extras?.pending) ? report.extras.pending : [],
    },
    confirmedBy: String(report.confirmedBy || ""),
    postedAt: report.postedAt || null,
    text: String(report.text || ""),
    reposted: report.reposted === true,
  };
}

export function requestedReportDate(query, now = new Date()) {
  const raw = query?.date;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value == null || String(value).trim() === "") return { date: todayIst(now) };
  const parsed = parseIsoDate(String(value).trim());
  if (!parsed) return { error: "date must be YYYY-MM-DD." };
  return { date: parsed };
}

export function readDispatchReport({ query, report, now }) {
  const clock = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const requested = requestedReportDate(query, clock);
  if (requested.error) return { status: 400, body: { ok: false, error: requested.error } };
  const published = publicDispatchReport(report);
  if (!published || published.date !== requested.date) {
    return {
      status: 200,
      body: { ok: true, date: requested.date, confirmed: false, report: null },
    };
  }
  return {
    status: 200,
    body: { ok: true, date: requested.date, confirmed: true, report: published },
  };
}
