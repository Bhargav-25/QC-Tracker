import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import StatusTag from "../components/StatusTag.jsx";
import { STATUS } from "../constants.js";
import { assignBlockReason, composeDispatchReport, formatReportDate, groupKey, listDispatchRows, todayIst } from "../domain/dispatchReport.js";
import { canAssignOrderMachine, canRepostDispatchReport } from "../utils/access.js";
import { assignMachineToOrder, unassignMachineFromOrder } from "../utils/ordersApi.js";
import { postDispatchReport } from "../utils/dispatchReportsApi.js";
import { computeStatus } from "../utils/status.js";

function formatPostedAt(value) {
  const date = value?.toDate ? value.toDate() : value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
  return `${formatted} IST`;
}

function isTicked(ticked, groupNumber) {
  const key = groupKey(groupNumber);
  return (ticked || []).some((item) => groupKey(item) === key);
}

export default function DispatchReport({
  orders,
  machines,
  reports = [],
  reportsError = null,
  role,
  currentUserEmail,
  initialDate = "",
  onAssign,
  onUnassign,
  onPost,
}) {
  const [date, setDate] = useState(() => initialDate || todayIst());
  const [custom, setCustom] = useState(null);
  const [linking, setLinking] = useState("");
  const [machineQuery, setMachineQuery] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [assigning, setAssigning] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [preview, setPreview] = useState(null);
  const [posting, setPosting] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    setCustom(null);
    setLinking("");
    setMachineQuery("");
    setSelectedId("");
    setErrorMsg("");
    setPreview(null);
    setNotice("");
  }, [date]);

  const rows = useMemo(() => listDispatchRows({ orders, machines, date }), [orders, machines, date]);
  const saved = useMemo(
    () => (reports || []).find((item) => (item.date === date || item.id === date) && item.posted === true) || null,
    [reports, date]
  );

  const form = useMemo(() => {
    if (custom) return custom;
    if (saved) {
      return {
        ticked: (saved.tickedGroups || []).filter((group) => rows.some((row) => groupKey(row.groupNumber) === groupKey(group))),
        extraGroups: (saved.extraGroups || []).join(" "),
        pending: saved.pending || "",
        extras: (saved.extras || []).join("\n"),
      };
    }
    return {
      ticked: rows.filter((row) => row.dispatchedOnDate).map((row) => row.groupNumber),
      extraGroups: "",
      pending: "",
      extras: "",
    };
  }, [custom, saved, rows]);

  const draft = useMemo(
    () =>
      composeDispatchReport({
        date,
        tickedGroups: form.ticked,
        extraGroups: form.extraGroups,
        pending: form.pending,
        extras: form.extras,
        orders,
        machines,
        reports,
      }),
    [date, form, orders, machines, reports]
  );

  const packedChoices = useMemo(() => {
    const query = machineQuery.trim().toLowerCase();
    return (machines || [])
      .filter((item) => computeStatus(item) === STATUS.PACKED && !item.groupNumber)
      .filter((item) => !query || item.machineNumber?.toLowerCase().includes(query))
      .slice()
      .sort((a, b) => (a.machineNumber || "").localeCompare(b.machineNumber || "", undefined, { numeric: true }));
  }, [machines, machineQuery]);

  function update(patch) {
    setCustom({ ...form, ...patch });
    setNotice("");
  }

  function toggle(groupNumber) {
    const next = isTicked(form.ticked, groupNumber)
      ? form.ticked.filter((item) => groupKey(item) !== groupKey(groupNumber))
      : [...form.ticked, groupNumber];
    update({ ticked: next });
  }

  async function handleAssign(order) {
    const machine = packedChoices.find((item) => item.id === selectedId);
    if (!machine || !order) return;
    const reason = assignBlockReason({ order, machine });
    if (reason) {
      setErrorMsg(reason);
      return;
    }
    setErrorMsg("");
    setAssigning(true);
    try {
      if (onAssign) await onAssign({ order, machine });
      else await assignMachineToOrder({ order, machine, userEmail: currentUserEmail });
      setLinking("");
      setSelectedId("");
      setMachineQuery("");
    } catch (err) {
      setErrorMsg(err.message || "Could not assign that machine.");
    } finally {
      setAssigning(false);
    }
  }

  async function handleUnassign(order, machine) {
    if (!order) return;
    const label = machine?.machineNumber || order.machineNumber || "the machine";
    if (!window.confirm(`Unassign ${label} from ${order.groupNumber}?`)) return;
    setErrorMsg("");
    setAssigning(true);
    try {
      if (onUnassign) await onUnassign({ order, machine });
      else await unassignMachineFromOrder({ order, machine, userEmail: currentUserEmail });
      setLinking("");
    } catch (err) {
      setErrorMsg(err.message || "Could not unassign the machine.");
    } finally {
      setAssigning(false);
    }
  }

  function openPreview() {
    if (!draft.ok) {
      setErrorMsg(draft.error);
      return;
    }
    if (saved && !canRepostDispatchReport(role)) {
      setErrorMsg("This date was already posted. An admin can repost it.");
      return;
    }
    setErrorMsg("");
    setPreview(draft);
  }

  async function confirmPost() {
    if (!preview?.ok || posting) return;
    setPosting(true);
    setErrorMsg("");
    const payload = {
      date,
      tickedGroups: preview.tickedGroups,
      extraGroups: preview.extraGroups,
      pending: preview.report.pending,
      extras: preview.report.extras,
      repost: Boolean(saved),
    };
    try {
      const sent = onPost ? await onPost(payload) : await postDispatchReport(payload);
      setPreview(null);
      setCustom(null);
      setNotice(sent?.repost ? "Reposted to Slack." : "Posted to Slack.");
    } catch (err) {
      setErrorMsg(err?.message || "Could not post the report.");
    } finally {
      setPosting(false);
    }
  }

  const canAssign = canAssignOrderMachine(role);
  const alreadyPosted = Boolean(saved);
  const canPost = !alreadyPosted || canRepostDispatchReport(role);
  const deviceCount = draft.ok ? draft.report.count : form.ticked.length;
  const mtd = draft.ok ? draft.report.mtd : "—";

  return (
    <div className="orders-wrap">
      <div className="page-header">
        <div>
          <div className="eyebrow">Fulfilment</div>
          <h1>Daily dispatch report</h1>
        </div>
      </div>
      <p className="section-sub">
        Tick the orders that actually went out. Pending orders are listed for the next day and are not counted.
      </p>

      <label className="field">
        <span className="kv-label">Date (IST)</span>
        <input
          type="date"
          value={date}
          onChange={(event) => {
            if (event.target.value) setDate(event.target.value);
          }}
        />
      </label>

      {reportsError && (
        <div className="panel dispatch-banner" style={{ borderColor: "var(--rust)" }}>
          <div className="section-title">Saved reports are not available</div>
          <div className="section-sub" style={{ marginBottom: 0 }}>
            {reportsError.code === "permission-denied"
              ? "Publish the Firestore rules (they add the dispatchReports collection), then reload."
              : reportsError.message}
          </div>
        </div>
      )}

      {saved && (
        <div className="panel dispatch-banner">
          <div className="section-title">Already posted</div>
          <div className="section-sub" style={{ marginBottom: 8 }}>
            {saved.confirmedBy || "Someone"} confirmed {formatReportDate(date)}
            {formatPostedAt(saved.postedAt) ? ` · ${formatPostedAt(saved.postedAt)}` : ""}.
            {canRepostDispatchReport(role)
              ? " Reposting sends another Slack message and replaces the saved report."
              : " Only an admin can post this date again."}
          </div>
          {saved.text && (
            <details>
              <summary>Show posted report</summary>
              <pre className="report-preview">{saved.text}</pre>
            </details>
          )}
        </div>
      )}

      {rows.length === 0 ? (
        <div className="empty-state">No orders for this date. Add a group number below if one went out anyway.</div>
      ) : (
        <div className="dispatch-list">
          {rows.map((row) => {
            const checked = isTicked(form.ticked, row.groupNumber);
            const open = linking === row.groupNumber;
            return (
              <article key={row.groupNumber} className={"dispatch-row" + (checked ? " is-ticked" : "")}>
                <label className="dispatch-check">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(row.groupNumber)}
                    aria-label={`Went out: ${row.groupNumber}`}
                  />
                </label>
                <div className="dispatch-main">
                  <div className="dispatch-top">
                    <span className="order-gn">{row.groupNumber}</span>
                    {row.machine ? (
                      <StatusTag status={row.machineStatus} />
                    ) : row.machineNumber ? (
                      <span className="helper-text dispatch-unlinked">not in QC Track</span>
                    ) : null}
                  </div>
                  <div className="order-customer">{row.customer || "—"}</div>
                  <div className="dispatch-meta">
                    <span>{row.city || "—"}</span>
                    <span className="order-machine">{row.machineNumber || "not linked"}</span>
                  </div>
                  {canAssign && row.order && (
                    <div className="dispatch-actions">
                      {row.linked ? (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={assigning}
                          onClick={() => handleUnassign(row.order, row.machine)}
                        >
                          Unassign {row.machineNumber || "machine"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() => {
                            setLinking(open ? "" : row.groupNumber);
                            setSelectedId("");
                            setErrorMsg("");
                          }}
                        >
                          {open ? "Close" : "Link machine"}
                        </button>
                      )}
                      {row.order.groupNumber && (
                        <Link className="link" to={`/orders/${encodeURIComponent(row.groupNumber)}`}>
                          Open order
                        </Link>
                      )}
                    </div>
                  )}
                  {open && !row.linked && (
                    <div className="dispatch-linker">
                      <input
                        type="search"
                        value={machineQuery}
                        onChange={(event) => setMachineQuery(event.target.value)}
                        placeholder="Search machine no..."
                        aria-label={`Search packed machines for ${row.groupNumber}`}
                      />
                      {packedChoices.length === 0 ? (
                        <div className="empty-state">No unassigned Packed machines.</div>
                      ) : (
                        <div className="machine-picker">
                          {packedChoices.map((item) => (
                            <label key={item.id} className={"picker-row" + (selectedId === item.id ? " selected" : "")}>
                              <input
                                type="radio"
                                name={`assign-${row.groupNumber}`}
                                checked={selectedId === item.id}
                                onChange={() => setSelectedId(item.id)}
                              />
                              <span className="order-gn">{item.machineNumber}</span>
                              <StatusTag status={STATUS.PACKED} />
                            </label>
                          ))}
                        </div>
                      )}
                      <p className="helper-text">Only unassigned Packed machines are listed. Unassign the current machine before replacing a link.</p>
                      <button
                        type="button"
                        className="btn btn-primary assign-btn"
                        disabled={!selectedId || assigning}
                        onClick={() => handleAssign(row.order)}
                      >
                        {assigning ? "Assigning…" : `Assign to ${row.groupNumber}`}
                      </button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      <section className="panel order-section">
        <div className="section-title">Add to the report</div>
        <label className="field">
          <span className="kv-label">Extra group numbers</span>
          <input
            value={form.extraGroups}
            onChange={(event) => update({ extraGroups: event.target.value })}
            placeholder="G1561 G1562"
            aria-label="Extra group numbers"
          />
          <span className="helper-text">Counted as dispatched. Use this when the order is not in the list above.</span>
        </label>
        <label className="field">
          <span className="kv-label">Pending orders</span>
          <textarea
            rows={3}
            value={form.pending}
            onChange={(event) => update({ pending: event.target.value })}
            placeholder="G1531 Arbaz Ahmed (Suntikoppa), G1536 Auramah Hotels (Shimla)"
            aria-label="Pending orders"
          />
          <span className="helper-text">Ships in the next day or so. Not counted in Devices Dispatched or MTD.</span>
        </label>
        <label className="field">
          <span className="kv-label">Extra lines</span>
          <textarea
            rows={2}
            value={form.extras}
            onChange={(event) => update({ extras: event.target.value })}
            placeholder={"Machine inventory : 1"}
            aria-label="Extra lines"
          />
          <span className="helper-text">Posted as written, after the pending line. Not counted.</span>
        </label>
      </section>

      <div className="stat-row dispatch-summary">
        <div className="stat-card">
          <div className="num">{deviceCount}</div>
          <div className="label">Devices today</div>
        </div>
        <div className="stat-card">
          <div className="num">{mtd}</div>
          <div className="label">MTD dispatches</div>
        </div>
      </div>
      <p className="helper-text">
        MTD is the month through {formatReportDate(date) || "this date"}, including the groups ticked here. A group already counted on an earlier day is not counted again.
      </p>

      {errorMsg && <div className="helper-text dispatch-error">{errorMsg}</div>}
      {notice && <div className="helper-text dispatch-notice">{notice}</div>}

      <button type="button" className="btn btn-primary assign-btn" disabled={!canPost || posting} onClick={openPreview}>
        {alreadyPosted ? "Repost report" : "Confirm & post report"}
      </button>
      {!canPost && <p className="helper-text">This date is already on Slack. Ask an admin if it needs to be sent again.</p>}

      {preview?.ok && (
        <div className="report-modal" role="dialog" aria-modal="true" aria-labelledby="dispatch-preview-title">
          <div className="panel report-modal-card">
            <div className="section-title" id="dispatch-preview-title">
              {saved ? "Repost this report?" : "Post this report?"}
            </div>
            <p className="section-sub">
              {saved
                ? "This sends a second message to Slack and replaces the saved report for this date."
                : "This posts to Slack and saves the report so this date cannot be posted twice."}
            </p>
            <pre className="report-preview">{preview.report.text}</pre>
            {errorMsg && <div className="helper-text dispatch-error">{errorMsg}</div>}
            <div className="dispatch-modal-actions">
              <button type="button" className="btn btn-ghost" disabled={posting} onClick={() => setPreview(null)}>
                Back
              </button>
              <button type="button" className="btn btn-primary" disabled={posting} onClick={confirmPost}>
                {posting ? "Posting…" : saved ? "Repost to Slack" : "Post to Slack"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
