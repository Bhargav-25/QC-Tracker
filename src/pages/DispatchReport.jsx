import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import StatusTag from "../components/StatusTag.jsx";
import { STATUS } from "../constants.js";
import {
  cleanGroupToken,
  composeDispatchReport,
  ordersForDispatchDay,
  parseIsoDate,
  todayIst,
} from "../domain/dispatchReport.js";
import { isSafeGroupId } from "../domain/orderModel.js";
import { canAssignOrderMachine, canRepostDispatchReport } from "../utils/access.js";
import { postDispatchReport, subscribeToDispatchReport } from "../utils/dispatchReportApi.js";
import { assignMachineToOrder, unassignMachineFromOrder } from "../utils/ordersApi.js";
import { computeStatus } from "../utils/status.js";

function postedWhen(value) {
  if (!value) return "";
  const date = typeof value.toDate === "function" ? value.toDate() : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function applyPreviewLinks(orders, machines, links) {
  if (!links || !Object.keys(links).length) return { orders, machines };
  const nextOrders = orders.map((order) => {
    if (!Object.prototype.hasOwnProperty.call(links, order.groupNumber)) return order;
    const machineId = links[order.groupNumber];
    if (!machineId) return { ...order, machineId: "", machineNumber: "", fulfillmentStatus: "" };
    const machine = machines.find((item) => item.id === machineId);
    return {
      ...order,
      machineId,
      machineNumber: machine?.machineNumber || "",
      fulfillmentStatus: STATUS.PACKED,
    };
  });
  const nextMachines = machines.map((machine) => {
    const assigned = Object.entries(links).find(([, id]) => id === machine.id);
    if (assigned) return { ...machine, groupNumber: assigned[0] };
    if (
      machine.groupNumber &&
      Object.prototype.hasOwnProperty.call(links, machine.groupNumber) &&
      links[machine.groupNumber] !== machine.id
    ) {
      return { ...machine, groupNumber: "" };
    }
    return machine;
  });
  return { orders: nextOrders, machines: nextMachines };
}

function callableMessage(err) {
  const text = String(err?.message || "").replace(/^FirebaseError:\s*/i, "").trim();
  return text || "Could not post the report.";
}

function assertCanAssign(order, machine, replacing) {
  if (computeStatus(machine) !== STATUS.PACKED) {
    throw new Error("Only a Packed machine can be assigned to an order.");
  }
  if (machine.groupNumber && machine.groupNumber !== order.groupNumber) {
    throw new Error(`${machine.machineNumber} is already assigned to ${machine.groupNumber}.`);
  }
  if (!replacing && order.machineId && order.machineId !== machine.id) {
    throw new Error(`This order already has machine ${order.machineNumber || order.machineId}. Unassign it first.`);
  }
}

export default function DispatchReport({
  orders = [],
  machines = [],
  role,
  currentUserEmail,
  ordersError = null,
  preview = false,
}) {
  const today = todayIst();
  const [date, setDate] = useState(today);
  const [ticked, setTicked] = useState({});
  const [extraGroups, setExtraGroups] = useState([]);
  const [pendingLines, setPendingLines] = useState([]);
  const [extraDraft, setExtraDraft] = useState("");
  const [pendingDraft, setPendingDraft] = useState("");
  const [search, setSearch] = useState("");
  const [linkGroup, setLinkGroup] = useState("");
  const [machineQuery, setMachineQuery] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [busyGroup, setBusyGroup] = useState("");
  const [pageError, setPageError] = useState("");
  const [remotePosted, setRemotePosted] = useState(null);
  const [reportReadError, setReportReadError] = useState("");
  const [previewPosted, setPreviewPosted] = useState({});
  const [links, setLinks] = useState({});
  const [confirming, setConfirming] = useState(false);
  const [posting, setPosting] = useState(false);
  const [notice, setNotice] = useState("");
  const edited = useRef(false);
  const confirmButtonRef = useRef(null);
  const canRepost = canRepostDispatchReport(role);
  const canAssign = canAssignOrderMachine(role);

  const view = useMemo(
    () => (preview ? applyPreviewLinks(orders, machines, links) : { orders, machines }),
    [preview, orders, machines, links]
  );

  const rows = useMemo(
    () => ordersForDispatchDay({
      orders: view.orders,
      machines: view.machines,
      date,
      today,
    }),
    [view, date, today]
  );

  const rowKey = rows.map((row) => `${row.groupNumber}:${row.dispatchedOnDate ? "1" : "0"}`).join("|");
  const posted = preview ? previewPosted[date] || null : remotePosted;

  useEffect(() => {
    edited.current = false;
    setLinkGroup("");
    setMachineQuery("");
    setSelectedId("");
    setPageError("");
    setNotice("");
    setConfirming(false);
  }, [date]);

  useEffect(() => {
    if (edited.current) return;
    const saved = posted?.status === "posted" && posted.date === date ? posted : null;
    if (saved) {
      const selected = new Set(saved.groups || []);
      const next = {};
      for (const row of rows) next[row.groupNumber] = selected.has(row.groupNumber);
      setTicked(next);
      setExtraGroups(Array.isArray(saved.extras?.groups) ? saved.extras.groups : []);
      setPendingLines(Array.isArray(saved.extras?.pending) ? saved.extras.pending : []);
      return;
    }
    const next = {};
    for (const row of rows) next[row.groupNumber] = row.dispatchedOnDate;
    setTicked(next);
    setExtraGroups([]);
    setPendingLines([]);
  }, [date, rowKey, posted, rows]);

  useEffect(() => {
    if (preview || !parseIsoDate(date)) {
      setRemotePosted(null);
      setReportReadError("");
      return undefined;
    }
    setRemotePosted(null);
    setReportReadError("");
    return subscribeToDispatchReport(
      date,
      (doc) => {
        setRemotePosted(doc);
        setReportReadError("");
      },
      (err) => {
        if (err?.code === "permission-denied") {
          setReportReadError("Saved reports aren't readable yet. Publish the Firestore rules for dispatchReports. You can still post.");
        } else {
          setReportReadError(err?.message || "Could not read the saved report.");
        }
      }
    );
  }, [date, preview]);

  useEffect(() => {
    if (!confirming) return undefined;
    confirmButtonRef.current?.focus();
    function onKey(event) {
      if (event.key === "Escape" && !posting) setConfirming(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirming, posting]);

  const packedChoices = useMemo(() => {
    const query = machineQuery.trim().toLowerCase();
    return view.machines
      .filter((item) => computeStatus(item) === STATUS.PACKED && !item.groupNumber)
      .filter((item) => !query || item.machineNumber?.toLowerCase().includes(query))
      .slice()
      .sort((a, b) => (a.machineNumber || "").localeCompare(b.machineNumber || "", undefined, { numeric: true }));
  }, [view.machines, machineQuery]);

  const report = useMemo(() => {
    if (!parseIsoDate(date)) return null;
    const tickedGroups = rows.filter((row) => ticked[row.groupNumber]).map((row) => row.groupNumber);
    return composeDispatchReport({
      date,
      machines: view.machines,
      orders: view.orders,
      tickedGroups,
      extraGroups,
      pendingLines,
    });
  }, [date, rows, ticked, extraGroups, pendingLines, view]);

  const query = search.trim().toLowerCase();
  const visibleRows = query
    ? rows.filter((row) => [row.groupNumber, row.customer, row.city, row.machineNumber].join(" ").toLowerCase().includes(query))
    : rows;

  const alreadyPosted = posted?.status === "posted";
  const postBlocked = alreadyPosted && !canRepost;

  function markEdited() {
    edited.current = true;
  }

  function toggle(groupNumber) {
    markEdited();
    setTicked((prev) => ({ ...prev, [groupNumber]: !prev[groupNumber] }));
  }

  function addExtra(event) {
    event.preventDefault();
    setPageError("");
    const tokens = extraDraft.split(/[\s,]+/).map(cleanGroupToken).filter(Boolean);
    if (!tokens.length) return;
    const known = new Set(rows.map((row) => row.groupNumber));
    const toTick = [];
    const toAdd = [];
    for (const token of tokens) {
      if (!isSafeGroupId(token) || token.length > 80) {
        setPageError(`${token.slice(0, 40)} is not a usable group number.`);
        return;
      }
      if (known.has(token)) toTick.push(token);
      else toAdd.push(token);
    }
    markEdited();
    if (toTick.length) {
      setTicked((prev) => {
        const next = { ...prev };
        for (const token of toTick) next[token] = true;
        return next;
      });
    }
    if (toAdd.length) {
      setExtraGroups((prev) => {
        const seen = new Set(prev);
        const next = [...prev];
        for (const token of toAdd) {
          if (!seen.has(token)) {
            seen.add(token);
            next.push(token);
          }
        }
        return next;
      });
    }
    setExtraDraft("");
  }

  function addPending(event) {
    event.preventDefault();
    const line = pendingDraft.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
    if (!line) return;
    if (pendingLines.length >= 8) {
      setPageError("At most 8 pending lines.");
      return;
    }
    if (line.length > 300) {
      setPageError("Pending lines must be 300 characters or fewer.");
      return;
    }
    markEdited();
    setPendingLines((prev) => [...prev, line]);
    setPendingDraft("");
    setPageError("");
  }

  async function handleAssign(order, machine) {
    setPageError("");
    const currentId = order.machineId || "";
    const replacing = currentId && currentId !== machine.id;
    if (replacing) {
      const label = order.machineNumber || "the current machine";
      if (!window.confirm(`Replace ${label} with ${machine.machineNumber} on ${order.groupNumber}?`)) return;
    }
    setBusyGroup(order.groupNumber);
    try {
      assertCanAssign(order, machine, replacing);
      if (preview) {
        setLinks((prev) => ({ ...prev, [order.groupNumber]: machine.id }));
      } else {
        if (replacing) {
          await unassignMachineFromOrder({
            order,
            machine: { id: order.machineId, machineNumber: order.machineNumber },
            userEmail: currentUserEmail,
          });
        }
        await assignMachineToOrder({ order, machine, userEmail: currentUserEmail });
      }
      setLinkGroup("");
      setSelectedId("");
      setMachineQuery("");
    } catch (err) {
      setPageError(err.message || "Could not assign that machine.");
    } finally {
      setBusyGroup("");
    }
  }

  async function handleUnassign(order) {
    const label = order.machineNumber || "the machine";
    if (!window.confirm(`Unassign ${label} from ${order.groupNumber}?`)) return;
    setPageError("");
    setBusyGroup(order.groupNumber);
    try {
      if (preview) {
        setLinks((prev) => ({ ...prev, [order.groupNumber]: "" }));
      } else {
        await unassignMachineFromOrder({
          order,
          machine: order.machineId ? { id: order.machineId, machineNumber: order.machineNumber } : null,
          userEmail: currentUserEmail,
        });
      }
      setLinkGroup("");
    } catch (err) {
      setPageError(err.message || "Could not unassign the machine.");
    } finally {
      setBusyGroup("");
    }
  }

  async function handlePost() {
    if (!report || posting || postBlocked) return;
    setPosting(true);
    setPageError("");
    try {
      const payload = {
        date,
        groups: rows.filter((row) => ticked[row.groupNumber]).map((row) => row.groupNumber),
        extraGroups,
        pendingLines,
        repost: alreadyPosted,
      };
      if (preview) {
        setPreviewPosted((prev) => ({
          ...prev,
          [date]: {
            status: "posted",
            date,
            groups: report.groups,
            count: report.count,
            mtd: report.mtd,
            extras: report.extras,
            text: report.text,
            confirmedBy: currentUserEmail,
            postedAt: new Date().toISOString(),
            reposted: alreadyPosted,
          },
        }));
        setNotice("Preview only. Nothing was posted to Slack.");
      } else {
        await postDispatchReport(payload);
        setNotice(alreadyPosted ? "Reposted to Slack." : "Posted to Slack.");
      }
      setConfirming(false);
    } catch (err) {
      setPageError(callableMessage(err));
    } finally {
      setPosting(false);
    }
  }

  const selected = packedChoices.find((item) => item.id === selectedId);

  return (
    <div className="orders-wrap dispatch-wrap">
      <div className="page-header">
        <div>
          <div className="eyebrow">Fulfilment</div>
          <h1>Daily dispatch report</h1>
        </div>
      </div>
      <p className="section-sub">
        Tick the orders that actually went out. Please Ship orders still waiting are listed for today,
        plus any machine dispatched on the date you pick. Pending notes are not counted.
      </p>

      <div className="field">
        <label htmlFor="dispatch-date">Report date (IST)</label>
        <input
          id="dispatch-date"
          type="date"
          value={parseIsoDate(date) ? date : ""}
          onChange={(event) => setDate(event.target.value)}
        />
      </div>

      {ordersError && (
        <div className="panel" style={{ marginBottom: 16, borderColor: "var(--rust)" }}>
          <div className="section-title">Orders are not available</div>
          <div className="section-sub" style={{ marginBottom: 0 }}>{ordersError.message}</div>
        </div>
      )}

      {reportReadError && <div className="helper-text" style={{ color: "var(--rust)", marginBottom: 12 }}>{reportReadError}</div>}
      {pageError && <div className="helper-text" style={{ color: "var(--rust)", marginBottom: 12 }}>{pageError}</div>}
      {notice && <div className="helper-text" style={{ color: "var(--teal)", marginBottom: 12 }}>{notice}</div>}

      {alreadyPosted && (
        <section className="panel dispatch-posted">
          <div className="section-title">{posted.reposted ? "Reposted" : "Posted"}</div>
          <div className="section-sub" style={{ marginBottom: 8 }}>
            {posted.confirmedBy || "Someone"} · {postedWhen(posted.postedAt) || "time pending"} IST
          </div>
          <pre className="report-preview">{posted.text}</pre>
          {!canRepost && (
            <p className="helper-text">This date is already posted. An admin can send it again.</p>
          )}
        </section>
      )}

      {posted?.status === "posting" && (
        <div className="panel" style={{ marginBottom: 14 }}>
          <div className="section-title">Post in progress</div>
          <div className="section-sub" style={{ marginBottom: 0 }}>
            Another post for this date is still finishing. Wait a moment, then try again.
          </div>
        </div>
      )}

      <div className="field">
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search group, customer, city, machine..."
          aria-label="Filter the dispatch list"
        />
      </div>
      {query && <p className="helper-text">Search only hides rows. Ticked orders still count.</p>}

      {visibleRows.length === 0 ? (
        <div className="empty-state">
          {rows.length === 0 ? "Nothing to dispatch on this date." : "No rows match that search."}
        </div>
      ) : (
        <div className="order-list">
          {visibleRows.map((row) => {
            const checked = Boolean(ticked[row.groupNumber]);
            const open = linkGroup === row.groupNumber;
            return (
              <article key={row.groupNumber} className={"dispatch-card" + (checked ? " ticked" : "")}>
                <div className="dispatch-card-top">
                  <label className="dispatch-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggle(row.groupNumber)}
                    />
                    <span>Went out</span>
                  </label>
                  <span className="order-gn">{row.groupNumber}</span>
                  {row.machineStatus ? <StatusTag status={row.machineStatus} /> : null}
                </div>
                <div className="order-customer">{row.customer || "No customer name"}</div>
                <div className="dispatch-meta">
                  <span>{row.city || "—"}</span>
                  <span className={"order-machine" + (row.linked ? " linked" : "")}>
                    {row.linked ? row.machineNumber || "Linked" : "not linked"}
                  </span>
                </div>
                <div className="helper-text">
                  {row.dispatchedOnDate ? "Machine dispatched this date" : "Please Ship"}
                  {" · "}
                  <Link to={`/orders/${encodeURIComponent(row.groupNumber)}`} className="link">Open order</Link>
                </div>
                {canAssign && (
                  <button
                    type="button"
                    className="btn btn-ghost dispatch-link-btn"
                    onClick={() => {
                      setLinkGroup(open ? "" : row.groupNumber);
                      setSelectedId("");
                      setPageError("");
                    }}
                  >
                    {row.linked ? "Change link" : "Link a machine"}
                  </button>
                )}
                {open && canAssign && (
                  <div className="dispatch-picker">
                    <p className="helper-text">Only unassigned Packed machines. The order page's assign checks still apply.</p>
                    {row.linked && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busyGroup === row.groupNumber}
                        onClick={() => handleUnassign(row.order)}
                      >
                        {busyGroup === row.groupNumber ? "Updating…" : "Unassign machine"}
                      </button>
                    )}
                    <div className="field">
                      <input
                        type="search"
                        value={machineQuery}
                        onChange={(event) => setMachineQuery(event.target.value)}
                        placeholder="Search machine no..."
                        aria-label="Search packed machines"
                      />
                    </div>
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
                    <button
                      type="button"
                      className="btn btn-primary assign-btn"
                      disabled={!selected || busyGroup === row.groupNumber}
                      onClick={() => handleAssign(row.order, selected)}
                    >
                      {busyGroup === row.groupNumber
                        ? "Assigning…"
                        : `Assign ${selected?.machineNumber || "machine"} to ${row.groupNumber}`}
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      <section className="panel dispatch-extra">
        <div className="section-title">Extra group numbers</div>
        <div className="section-sub">Counted today and in the month. Use this when the group is not in the list.</div>
        <form className="dispatch-add" onSubmit={addExtra}>
          <input
            value={extraDraft}
            onChange={(event) => setExtraDraft(event.target.value)}
            placeholder="G1561"
            aria-label="Extra group number"
          />
          <button type="submit" className="btn">Add</button>
        </form>
        {extraGroups.length > 0 && (
          <div className="dispatch-chips">
            {extraGroups.map((group) => (
              <button
                key={group}
                type="button"
                className="chip"
                onClick={() => {
                  markEdited();
                  setExtraGroups((prev) => prev.filter((item) => item !== group));
                }}
              >
                {group} ×
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="panel dispatch-extra">
        <div className="section-title">Pending orders</div>
        <div className="section-sub">Ships in the next day or so. Added under the report. Not counted.</div>
        <form className="dispatch-add" onSubmit={addPending}>
          <input
            value={pendingDraft}
            onChange={(event) => setPendingDraft(event.target.value)}
            placeholder="G1602 tomorrow morning"
            aria-label="Pending note"
          />
          <button type="submit" className="btn">Add</button>
        </form>
        {pendingLines.length > 0 && (
          <ul className="dispatch-notes">
            {pendingLines.map((line, index) => (
              <li key={`${line}-${index}`}>
                <span>{line}</span>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    markEdited();
                    setPendingLines((prev) => prev.filter((_, item) => item !== index));
                  }}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="report-bar">
        <div>
          <div className="report-bar-count">{report ? report.count : "—"} today</div>
          <div className="helper-text">MTD {report ? report.mtd : "—"} · earlier dispatches this month, plus today's ticks</div>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!report || posting || postBlocked || posted?.status === "posting"}
          onClick={() => {
            setPageError("");
            setConfirming(true);
          }}
        >
          {postBlocked ? "Already posted" : alreadyPosted ? "Repost report" : "Confirm & post report"}
        </button>
      </div>

      {confirming && report && (
        <div className="modal-backdrop" role="presentation">
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="dispatch-preview-title"
          >
            <div className="eyebrow">Slack · #aroleap-fulfilment</div>
            <h2 id="dispatch-preview-title">{alreadyPosted ? "Repost this report?" : "Post this report?"}</h2>
            {alreadyPosted && (
              <p className="section-sub">
                This date was already posted. Sending it again posts a new message to Slack and replaces the saved report.
              </p>
            )}
            <pre className="report-preview">{report.text}</pre>
            <div className="modal-actions">
              <button type="button" className="btn" disabled={posting} onClick={() => setConfirming(false)}>
                Cancel
              </button>
              <button
                ref={confirmButtonRef}
                type="button"
                className="btn btn-primary"
                disabled={posting}
                onClick={handlePost}
              >
                {posting ? "Posting…" : alreadyPosted ? "Repost to Slack" : "Post to Slack"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
