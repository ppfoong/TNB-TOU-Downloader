/* TNB Smart Sync front end. Talks to app.py via window.pywebview.api.* (each returns a Promise). */
"use strict";

const $ = (id) => document.getElementById(id);
const COLORS = { peak: "#f2726f", off: "#4aa8ff", accent: "#22c3a6", grid: "rgba(139,152,168,.12)", text: "#8b98a8" };
const charts = {};
let state = null;
let range = "30";

/* ── Events pushed from Python ─────────────────────────────────────── */
window.tnb = {
  on(kind, payload) {
    if (kind === "log") addLog(payload);
    if (kind === "progress") setProgress(payload);
    if (kind === "status") setJobStatus(payload);
    if (kind === "batch") loadDashboard();
  },
};

function addLog({ time, text }) {
  for (const list of [$("log"), $("loginLog")]) {
    const li = document.createElement("li");
    const t = document.createElement("time");
    t.textContent = time;
    li.append(t, document.createTextNode(text));
    list.append(li);
    list.scrollTop = list.scrollHeight;
  }
  $("logLast").textContent = text;
}

function setProgress(value) {
  const bar = $("progress");
  if (value === null) { bar.classList.add("hidden"); return; }
  bar.classList.remove("hidden");
  bar.classList.toggle("indeterminate", value < 0);
  $("progressBar").style.width = value < 0 ? "" : `${Math.round(value * 100)}%`;
}

function setJobStatus(text) {
  $("jobStatus").textContent = text || "";
  $("jobStatus").classList.toggle("hidden", !text);
}

/* Matches sync.py: 180-day batches, ~2 min each, 3 min pause between them. */
const BATCH_DAYS = 180, BATCH_MIN = 2, PAUSE_MIN = 3;

function estimateText(fromIso) {
  const days = Math.max(0, Math.round((Date.now() - new Date(fromIso)) / 86400000));
  const batches = Math.max(1, Math.ceil(days / BATCH_DAYS));
  if (batches === 1) return `About ${days} days: one batch, a few minutes.`;
  const minutes = batches * BATCH_MIN + (batches - 1) * PAUSE_MIN;
  const time = minutes >= 90 ? `${(minutes / 60).toFixed(1)} hours` : `${minutes} minutes`;
  return `About ${days} days: ${batches} batches, roughly ${time} in the background.`;
}

function localIso(d) {
  return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function toast(text, kind = "") {
  const el = $("toast");
  el.textContent = text;
  el.className = `toast ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add("hidden"), kind === "err" ? 9000 : 5000);
}

async function call(name, ...args) {
  try {
    return await window.pywebview.api[name](...args);
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function setBusy(busy) {
  for (const id of ["syncBtn", "syncAllBtn", "refreshAccountsBtn", "fillGapsBtn", "loginBtn", "accountSelect"]) $(id).disabled = busy;
  $("stopBtn").classList.toggle("hidden", !busy);
  $("stopBtn").disabled = false;
  if (!busy) setJobStatus("");
  setProgress(busy ? -1 : null);
}

/* ── Views ─────────────────────────────────────────────────────────── */
/* Amount due card, from what the last sync read for the selected account. */
function showBill(bill) {
  let amount = "–", due = "Press Sync now to read it from myTNB", overdue = false;
  if (bill && bill.error) due = "Could not read it. Please check on myTNB.";
  else if (bill) {
    amount = `RM ${fmt(Math.abs(bill.amount), 2)}`;
    if (bill.amount < 0) due = "In credit: nothing to pay";
    else if (bill.amount === 0) {
      const sum = bill.last_paid_amount == null ? "" : `RM ${fmt(bill.last_paid_amount, 2)} on `;
      due = bill.last_paid ? `Last payment: ${sum}${bill.last_paid}` : "Nothing to pay";
    }
    else {
      // Both dates are read as UTC midnight, so the difference is a whole number of days.
      const days = Math.round((new Date(bill.due) - new Date(localIso(new Date()))) / 86400000);
      const count = `${Math.abs(days)} day${Math.abs(days) === 1 ? "" : "s"}`;
      overdue = days < 0;
      due = `Due ${bill.due} · ${overdue ? `overdue by ${count}` : days ? `${count} left` : "today"}`;
    }
  }
  $("kBill").textContent = amount;
  $("kBillDue").textContent = due;
  $("kBillChecked").textContent = bill ? `Checked ${bill.checked}` : "";
  $("billCard").classList.toggle("overdue", overdue);
}

function render(newState) {
  state = newState;
  showBill(state.bill);
  const signedIn = state.signed_in && state.accounts.length > 0;
  const needsSetup = signedIn && !state.setup_done;
  $("loginView").classList.toggle("hidden", signedIn);
  $("setupView").classList.toggle("hidden", !needsSetup);
  $("mainView").classList.toggle("hidden", !signedIn || needsSetup);
  if (!signedIn) {
    $("email").value = $("email").value || state.email || "";
    ($("email").value ? $("password") : $("email")).focus();
    return;
  }
  if (needsSetup) {
    $("setupFolder").value = state.excel_folder;
    $("setupStart").value = $("setupStart").value || state.bootstrap_start;
    $("setupStart").max = localIso(new Date());
    $("setupEstimate").textContent = estimateText($("setupStart").value);
    return;
  }
  $("syncAllBtn").classList.toggle("hidden", state.accounts.length < 2);
  const select = $("accountSelect");
  select.replaceChildren(...state.accounts.map((a) => {
    const opt = document.createElement("option");
    opt.value = a.ca_no;
    opt.textContent = `${a.name} — ${a.ca_no}`;
    return opt;
  }));
  select.value = state.selected_account;
  $("signedInAs").textContent = state.email;
}

/* Day chosen in the "Full day" card; it applies to one account. Empty date = latest full day. */
let pickedDay = { account: "", date: "" };

/* Previous / next are greyed out at the first saved reading and at today. */
function setDayButtons(day) {
  const input = $("dayInput");
  $("prevDayBtn").disabled = day <= input.min;
  $("nextDayBtn").disabled = day >= input.max;
}

function stepDay(offset) {
  const input = $("dayInput");
  const current = new Date(pickedDay.date || input.dataset.shown);  // YYYY-MM-DD is read as UTC
  current.setUTCDate(current.getUTCDate() + offset);
  const day = current.toISOString().slice(0, 10);
  if (day < input.min || day > localIso(new Date())) return;
  pickedDay = { account: state.selected_account, date: day };
  input.value = day;
  setDayButtons(day);
  loadDashboard();
}

let latestLoad = 0;  // quick clicks start several loads; only the newest may draw

/* `range` is a preset key, or "from:to" after double-clicking a month. Such dates belong to one account. */
let presetRange = "30", rangeAccount = "", shownData = null;

function showActiveRange() {
  for (const b of $("rangeSeg").children) b.classList.toggle("active", b.dataset.range === range);
}

/* Index of the bar under the mouse, or null when the click missed every bar. */
function barAt(id, event) {
  const hit = charts[id] && charts[id].getElementsAtEventForMode(event, "nearest", { intersect: true }, false)[0];
  return hit ? hit.index : null;
}

async function showDayFromBar(event) {
  const i = barAt("dailyChart", event);
  if (i === null) return;
  const day = shownData.daily.labels[i];
  pickedDay = { account: state.selected_account, date: day };
  if (await loadDashboard()) toast(`Full Day graph updated to ${day} (${WEEKDAYS[new Date(day).getUTCDay()]}).`, "good");
}

async function showPeriodFromBar(event) {
  const i = barAt("monthlyChart", event);
  if (i === null) return;
  let from, to;
  if (state.monthly_basis === "billing") {
    [from, to] = shownData.monthly_billing.periods[i].split(" to ");
  } else {
    const [year, month] = shownData.monthly.labels[i].split("-").map(Number);
    from = `${shownData.monthly.labels[i]}-01`;
    to = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);  // day 0 = last day of this month
  }
  range = `${from}:${to}`;
  rangeAccount = state.selected_account;
  pickedDay = { account: state.selected_account, date: "" };
  showActiveRange();
  if (await loadDashboard()) toast(`Daily Usage graph updated: ${from} to ${to}.`, "good");
}


async function loadDashboard() {
  if (!state || !state.selected_account || !state.setup_done) return;
  if (pickedDay.account !== state.selected_account) pickedDay = { account: state.selected_account, date: "" };
  if (range.includes(":") && rangeAccount !== state.selected_account) { range = presetRange; showActiveRange(); }
  const load = ++latestLoad;
  const data = await call("usage", state.selected_account, range, pickedDay.date);
  if (load !== latestLoad) return;
  if (!data.ok) { toast(data.error, "err"); return; }
  const empty = data.empty;
  $("emptyState").classList.toggle("hidden", !empty);
  $("dashboard").classList.toggle("hidden", empty);
  const gaps = data.gaps || [];
  $("gapBadge").classList.toggle("hidden", !gaps.length);
  $("fillGapsBtn").classList.toggle("hidden", !gaps.length);
  $("gapBadge").textContent = `${gaps.length} incomplete day${gaps.length === 1 ? "" : "s"}`;
  $("gapBadge").title = gaps.slice(0, 40).join(", ") + (gaps.length > 40 ? " …" : "");
  if (empty) { $("statusLatest").textContent = "No data saved yet"; return; }

  const k = data.kpi;
  $("statusLatest").textContent = `Data up to ${k.latest}  ·  ${k.rows.toLocaleString()} readings since ${k.first.slice(0, 10)}`;
  $("kTotal").textContent = `${fmt(k.total_kwh)} kWh`;
  const dayCount = `${k.days} day${k.days === 1 ? "" : "s"}`;
  if (!k.since) $("kDays").textContent = dayCount;
  else if (k.until) $("kDays").textContent = `${k.days ? dayCount : "No readings"}, ${k.since} to ${k.until}`;
  else $("kDays").textContent = k.days ? `${dayCount} since ${k.since}` : `No readings yet since ${k.since}`;
  $("kAvg").textContent = k.avg_daily_kwh == null ? "–" : `${fmt(k.avg_daily_kwh, 1)} kWh`;
  $("kMin").textContent = k.min_day ? `Lowest: ${fmt(k.min_day_kwh, 1)} kWh on ${k.min_day}` : "";
  $("kMax").textContent = k.max_day ? `Highest: ${fmt(k.max_day_kwh, 1)} kWh on ${k.max_day}` : "";
  $("kPeak").textContent = `${k.peak_pct}%`;
  $("kPeakKwh").textContent = `${fmt(k.peak_kwh)} kWh in peak hours`;
  $("kOff").textContent = `${fmt(k.offpeak_kwh)} kWh`;
  $("kEst").textContent = k.estimated_pct > 0
    ? `${k.estimated_pct}% of readings pre-TOU: split estimated by the TOU rule`
    : "Split from TNB's TOU categories";
  shownData = data;
  drawCharts(data);
  return true;
}

const fmt = (n, digits = 0) => Number(n).toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits });

/* ── Charts ────────────────────────────────────────────────────────── */
function baseOptions(stacked, unit = "kWh") {
  return {
    responsive: true, maintainAspectRatio: false, animation: { duration: 350 },
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { labels: { color: COLORS.text, boxWidth: 12, usePointStyle: true } },
      tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${c.parsed.y == null ? "–" : c.parsed.y.toFixed(2)} ${unit}` } },
    },
    scales: {
      x: { stacked, ticks: { color: COLORS.text, maxRotation: 0, autoSkipPadding: 14 }, grid: { display: false } },
      y: { stacked, ticks: { color: COLORS.text }, grid: { color: COLORS.grid }, beginAtZero: true },
    },
  };
}

/* Stacked peak/off-peak bars: same options plus a Total line under the tooltip. */
function totalOptions() {
  const options = baseOptions(true);
  options.plugins.tooltip.callbacks.footer = (items) => {
    if (!items.length) return "";
    const i = items[0].dataIndex;
    // Sum from the data, not the tooltip items, so hiding a series in the legend keeps the true total.
    // Add the values as shown (2 decimals), so the lines in the tooltip always add up.
    const total = items[0].chart.data.datasets.reduce((sum, set) => sum + Number((set.data[i] || 0).toFixed(2)), 0);
    return `Total: ${total.toFixed(2)} kWh`;
  };
  return options;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/* Daily bars: the tooltip heading gets the day of the week, e.g. "12-11 (Fri)". */
function dailyOptions(dates) {
  const options = totalOptions();
  options.plugins.tooltip.callbacks.title = (items) => {
    if (!items.length) return "";
    const iso = dates[items[0].dataIndex];  // YYYY-MM-DD, read as UTC, so ask for the UTC weekday
    return `${items[0].label} (${WEEKDAYS[new Date(iso).getUTCDay()]})`;
  };
  return options;
}

/* Monthly bars by billing cycle: the tooltip heading shows the cycle's first and last day. */
function monthlyOptions(periods) {
  const options = totalOptions();
  if (periods) options.plugins.tooltip.callbacks.title = (items) => (items.length ? periods[items[0].dataIndex] : "");
  return options;
}

function upsert(id, config) {
  if (typeof Chart === "undefined") return;
  if (charts[id]) charts[id].destroy();
  charts[id] = new Chart($(id), config);
}

function drawCharts(d) {
  if (typeof Chart === "undefined") { toast("Charts could not load: ui/chart.umd.min.js is missing.", "err"); return; }
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  const bar = (label, data, color) => ({ label, data, backgroundColor: color, borderRadius: 3, maxBarThickness: 28 });

  upsert("dailyChart", { type: "bar", data: { labels: d.daily.labels.map((s) => s.slice(5)), 
    datasets: [bar("Peak", d.daily.peak, COLORS.peak), bar("Off-peak", d.daily.offpeak, COLORS.off)] },
    options: dailyOptions(d.daily.labels) });

  const basis = state.monthly_basis;
  for (const b of $("monthlySeg").children) b.classList.toggle("active", b.dataset.basis === basis);
  const month = basis === "billing" ? d.monthly_billing : d.monthly;
  upsert("monthlyChart", { type: "bar", data: { labels: month.labels,
    datasets: [bar("Peak", month.peak, COLORS.peak), bar("Off-peak", month.offpeak, COLORS.off)] },
    options: monthlyOptions(month.periods) });

  upsert("splitChart", { type: "doughnut", data: { labels: ["Peak", "Off-peak"],
    datasets: [{ data: [d.kpi.peak_kwh, d.kpi.offpeak_kwh], backgroundColor: [COLORS.peak, COLORS.off], borderWidth: 0 }] },
    options: { responsive: true, maintainAspectRatio: false, cutout: "68%",
      plugins: { legend: { position: "bottom", labels: { color: COLORS.text, usePointStyle: true } },
        tooltip: { callbacks: { label: (c) => {
          // Same percentage as the Peak share card; off-peak is the rest, so the two add up to 100.
          const pct = !d.kpi.total_kwh ? 0 : c.dataIndex === 0 ? d.kpi.peak_pct : 100 - d.kpi.peak_pct;
          return `${c.label}: ${c.parsed.toFixed(2)} kWh (${pct.toFixed(1)}%)`;
        } } } } } });

  const line = (label, data, color) => ({ label, data, borderColor: color, backgroundColor: color + "22", fill: true, tension: 0.35, pointRadius: 0, borderWidth: 2 });
  upsert("profileChart", { type: "line", data: { labels: d.profile.labels,
    datasets: [line("Weekday", d.profile.weekday, COLORS.accent), line("Weekend", d.profile.weekend, "#b48cff")] },
    options: baseOptions(false) });

  const input = $("dayInput");
  input.min = d.kpi.first.slice(0, 10);
  input.max = localIso(new Date());
  input.dataset.shown = d.day.date;
  // Leave the box alone while a date is half typed (e.g. year 0202), or the next key lands in the wrong part.
  const typing = document.activeElement === input && input.value && input.value < input.min;
  if (!typing && input.value !== d.day.date) input.value = d.day.date;
  setDayButtons(d.day.date);
  const readings = d.day.labels.length;
  const note = !readings ? "No readings" : readings < 48 ? `${readings} of 48 readings` : "";
  const weekday = WEEKDAYS[new Date(d.day.date).getUTCDay()];  // YYYY-MM-DD is read as UTC
  $("dayNote").textContent = note ? `${weekday} · ${note}` : weekday;
  upsert("dayChart", { type: "bar", data: { labels: d.day.labels,
    datasets: [{ label: "kWh", data: d.day.kwh, borderRadius: 2,
      backgroundColor: d.day.peak.map((p) => (p ? COLORS.peak : COLORS.off)) }] },
    options: { ...baseOptions(false), plugins: { legend: { display: false },
      tooltip: { callbacks: { label: (c) => (c.parsed.y == null ? "–" : `${c.parsed.y.toFixed(3)} kWh`) } } } } });
}

/* ── Actions ───────────────────────────────────────────────────────── */
async function doLogin(ev) {
  ev.preventDefault();
  $("loginError").classList.add("hidden");
  $("loginLog").replaceChildren();
  setBusy(true);
  $("loginBtn").textContent = "Signing in…";
  const res = await call("login", $("email").value, $("password").value);
  setBusy(false);
  $("loginBtn").textContent = "Sign in";
  if (!res.ok) {
    $("loginError").textContent = res.error;
    $("loginError").classList.remove("hidden");
    return;
  }
  $("password").value = "";
  render(res);
  loadDashboard();
}

async function doFinishSetup(ev) {
  ev.preventDefault();
  $("setupError").classList.add("hidden");
  const res = await call("finish_setup", { bootstrap_start: $("setupStart").value });
  if (!res.ok) {
    $("setupError").textContent = res.error;
    $("setupError").classList.remove("hidden");
    return;
  }
  render(res);
  toast("All set. Press Sync now to start the download.", "good");
  loadDashboard();
}

async function doSync(fillGaps = false) {
  setBusy(true);
  $("logPanel").classList.remove("collapsed");
  const res = await call("sync", state.selected_account, fillGaps);
  setBusy(false);
  if (!res.ok) {
    toast(res.error, "err");
    const fresh = await call("get_state");  // the Amount due card changes when a sync fails
    if (fresh.ok) render(fresh);
    if (/sign in again|enter your email/i.test(res.error)) render({ ...state, signed_in: false });
    return;
  }
  const r = res.result;
  render(res.state);
  let msg = `${r.rows_added.toLocaleString()} new reading(s). Data ${r.first ? `from ${r.first.slice(0, 10)} ` : ""}up to ${r.latest || "–"}.`;
  if (r.unavailable.length) msg += ` TNB had incomplete data for ${r.unavailable.length} day(s).`;
  if (r.stopped) msg += ` ${r.stopped}${r.more ? " Press Sync to continue." : ""}`;
  toast(msg, r.stopped && r.stopped !== "Stopped by you." ? "err" : "good");
  loadDashboard();
}

async function doSyncAll() {
  setBusy(true);
  $("logPanel").classList.remove("collapsed");
  const res = await call("sync_all");
  setBusy(false);
  if (res.ok) {
    render(res.state);
    toast(res.summary, res.complete ? "good" : "err");
  } else {
    toast(res.error, "err");
    const fresh = await call("get_state");  // the Amount due card changes when a sync fails
    if (fresh.ok) render(fresh);
    if (/sign in again|enter your email/i.test(res.error)) render({ ...state, signed_in: false });
  }
  loadDashboard();
}

async function doRefreshAccounts() {
  setBusy(true);
  const res = await call("refresh_accounts");
  setBusy(false);
  if (!res.ok) { toast(res.error, "err"); return; }
  render(res);
  toast(`${res.accounts.length} account(s) loaded.`, "good");
  loadDashboard();
}

function openSettings() {
  $("folderInput").value = state.excel_folder;
  $("browserInput").value = state.browser;
  $("startInput").value = state.bootstrap_start;
  $("billingDayInput").value = state.billing_start_day;
  const account = state.accounts.find((a) => a.ca_no === state.selected_account);
  $("billingAccount").textContent = account ? `${account.name} — ${account.ca_no}` : state.selected_account;
  $("settingsError").classList.add("hidden");
  $("settingsDlg").showModal();
}

async function saveSettings() {
  const res = await call("save_prefs", { browser: $("browserInput").value, bootstrap_start: $("startInput").value,
    billing_start_day: Number($("billingDayInput").value), ca_no: state.selected_account });
  if (!res.ok) {
    $("settingsError").textContent = res.error;
    $("settingsError").classList.remove("hidden");
    return;
  }
  render(res);
  $("settingsDlg").close();
  toast("Settings saved.", "good");
  loadDashboard();
}

async function openPath(which) {
  const res = await call("open_path", which, state.selected_account);
  if (!res.ok) toast(res.error, "err");
}

function wire() {
  $("billingDayInput").replaceChildren(...Array.from({ length: 31 }, (_, i) => new Option(i + 1, i + 1)));
  $("loginForm").addEventListener("submit", doLogin);
  $("setupForm").addEventListener("submit", doFinishSetup);
  $("setupQuick").addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const d = new Date();
    d.setMonth(d.getMonth() - Number(btn.dataset.months));
    $("setupStart").value = localIso(d);
    $("setupEstimate").textContent = estimateText($("setupStart").value);
  });
  $("setupStart").addEventListener("change", () => { $("setupEstimate").textContent = estimateText($("setupStart").value); });
  $("stopBtn").addEventListener("click", async () => {
    $("stopBtn").disabled = true;
    setJobStatus("Stopping after the current request...");
    await call("stop_sync");
  });
  $("setupPickFolder").addEventListener("click", async () => {
    const res = await call("choose_folder");
    if (res.ok) render(res);
  });
  $("syncBtn").addEventListener("click", () => doSync(false));
  $("syncAllBtn").addEventListener("click", doSyncAll);
  $("fillGapsBtn").addEventListener("click", () => doSync(true));
  $("refreshAccountsBtn").addEventListener("click", doRefreshAccounts);
  $("accountSelect").addEventListener("change", async (e) => {
    const res = await call("select_account", e.target.value);
    if (res.ok) { render(res); loadDashboard(); }
  });
  $("rangeSeg").addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    range = presetRange = btn.dataset.range;
    showActiveRange();
    loadDashboard();
  });
  $("dailyChart").addEventListener("dblclick", showDayFromBar);
  $("monthlyChart").addEventListener("dblclick", showPeriodFromBar);
  $("monthlySeg").addEventListener("click", async (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const res = await call("set_monthly_basis", btn.dataset.basis);
    if (!res.ok) { toast(res.error, "err"); return; }
    render(res);
    loadDashboard();
  });
  $("dayInput").addEventListener("change", (e) => {
    let day = e.target.value;
    if (!day || day < e.target.min) return;  // cleared or still being typed; leaving the box restores it
    if (day > e.target.max) { toast("That date is in the future.", "err"); day = ""; e.target.value = ""; }
    pickedDay = { account: state.selected_account, date: day };
    loadDashboard();
  });
  $("dayInput").addEventListener("blur", (e) => { e.target.value = e.target.dataset.shown || ""; });
  $("prevDayBtn").addEventListener("click", () => stepDay(-1));
  $("nextDayBtn").addEventListener("click", () => stepDay(1));
  $("settingsBtn").addEventListener("click", openSettings);
  $("saveSettingsBtn").addEventListener("click", saveSettings);
  $("pickFolderBtn").addEventListener("click", async () => {
    const res = await call("choose_folder");
    if (res.ok) { render(res); $("folderInput").value = res.excel_folder; loadDashboard(); }
  });
  $("signOutBtn").addEventListener("click", async () => {
    const res = await call("sign_out");
    $("settingsDlg").close();
    render(res);
  });
  $("logBtn").addEventListener("click", () => openPath("log"));
  $("openFile").addEventListener("click", (e) => { e.preventDefault(); openPath("file"); });
  $("openFolder").addEventListener("click", (e) => { e.preventDefault(); openPath("folder"); });
  $("logToggle").addEventListener("click", () => $("logPanel").classList.toggle("collapsed"));
}

window.addEventListener("pywebviewready", async () => {
  wire();
  $("logPanel").classList.add("collapsed");
  render(await call("get_state"));
  setBusy(true);
  const res = await call("startup");  // one-off move of the old Excel file; can take a while on Drive
  setBusy(false);
  if (!res.ok) toast(res.error, "err");
  else render(res);
  loadDashboard();
});
