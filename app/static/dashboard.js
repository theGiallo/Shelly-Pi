"use strict";
(() => {
  const { $, el, api, toast, fmt, store, initChrome, stream } = SM;

  const RANGES = [
    { id: "1h", label: "1 h", seconds: 3600 },
    { id: "6h", label: "6 h", seconds: 6 * 3600 },
    { id: "24h", label: "24 h", seconds: 86400 },
    { id: "7d", label: "7 d", seconds: 7 * 86400 },
    { id: "30d", label: "30 d", seconds: 30 * 86400 },
  ];
  // Two more ranges on top of the "last N hours": "custom" (any two days, kept in this browser) and
  // "bill" (the saved bill period, kept on the Pi so every device shows the same one).
  const EXTRA = [{ id: "bill", label: "Bill" }, { id: "custom", label: "Custom" }];
  const isDay = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
  const isSpan = (v) => v && isDay(v.start) && isDay(v.end) && v.start <= v.end;
  let rangeId = store.get("range", "24h");
  if (!RANGES.some((r) => r.id === rangeId) && !EXTRA.some((r) => r.id === rangeId)) rangeId = "24h";
  let custom = store.get("custom", null);
  if (!isSpan(custom)) custom = null;
  let selEdit = null; // "from" or "to" while that date in the selection panel is being typed
  let sel = null;  // span dragged on a chart: { from, to } in epoch seconds; goes away with the range
  let bill = null; // the saved bill period from /api/state: { start, end } or null

  const MODES = [
    { id: "power", label: "Power" },
    { id: "energy", label: "Energy" },
    { id: "cost", label: "Cost" },
  ];
  let modeId = store.get("mode", "power");
  if (!MODES.some((m) => m.id === modeId)) modeId = "power";
  let cum = store.get("cum", false) === true;   // running total instead of each moment
  let stacked = store.get("stacked", true) !== false; // all-plugs chart: stacked, or each plug from zero
  let tariff = null; // from /api/state; { enabled: false } until the first answer

  // One colour per plug, by its place in the list, so a plug keeps its colour when others come and go.
  const PALETTE = {
    light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"],
    dark: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300", "#9085e9", "#e66767"],
  };
  const darkMode = () => matchMedia("(prefers-color-scheme: dark)").matches;
  const cumulative = () => cum && modeId !== "power"; // power has no running total; energy is that

  const devices = new Map(); // id -> device (with .live)
  const rows = new Map(); // id -> { root, refs, chart, span }
  let editing = null;

  const midnight = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return Math.floor(d / 1000); };
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  // ---- range buttons -----------------------------------------------------------

  // ---- days: the bill period and the custom range are calendar days, "2026-10-01" style ----

  const pad2 = (n) => String(n).padStart(2, "0");
  const dateToDay = (dt) => `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  const dayToDate = (d) => { const [y, m, dd] = d.split("-").map(Number); return new Date(y, m - 1, dd); }; // local midnight
  const addDays = (d, n) => { const dt = dayToDate(d); dt.setDate(dt.getDate() + n); return dateToDay(dt); };
  const daysBetween = (a, b) => Math.round((dayToDate(b) - dayToDate(a)) / 86400000); // rounding absorbs the clock change
  const fmtDay = (d) => dayToDate(d).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  const today = () => dateToDay(new Date());

  /**
   * The span before or after this one. A span of whole months (1 Oct to 30 Nov) moves by that many
   * months, and so does one that starts on any day up to the 28th and ends the day before the same
   * day of a later month (15 Oct to 14 Dec). Anything else moves by its own length in days.
   */
  function stepSpan(sp, dir) {
    const a = dayToDate(sp.start), next = dayToDate(addDays(sp.end, 1));
    const months = (next.getFullYear() - a.getFullYear()) * 12 + next.getMonth() - a.getMonth();
    if (a.getDate() <= 28 && next.getDate() === a.getDate() && months >= 1) {
      const ns = new Date(a.getFullYear(), a.getMonth() + dir * months, a.getDate());
      const ne = new Date(ns.getFullYear(), ns.getMonth() + months, ns.getDate() - 1);
      return { start: dateToDay(ns), end: dateToDay(ne) };
    }
    const len = daysBetween(sp.start, sp.end) + 1;
    return { start: addDays(sp.start, dir * len), end: addDays(sp.end, dir * len) };
  }

  /** The chosen calendar span, or null when the range is "the last N hours". */
  const activeSpan = () => (rangeId === "bill" ? bill : rangeId === "custom" ? custom : null);

  // The "last N hours" range in use; while "bill" or "custom" has no dates yet, show a day.
  const relative = () => RANGES.find((r) => r.id === rangeId) || RANGES.find((r) => r.id === "24h");

  /** Start and end of the chart in epoch seconds. A span that is still running ends now. */
  function chartWindow() {
    const now = Math.floor(Date.now() / 1000);
    const sp = activeSpan();
    if (!sp) return { from: now - relative().seconds, to: now };
    const from = Math.floor(dayToDate(sp.start) / 1000);
    const end = Math.floor(dayToDate(addDays(sp.end, 1)) / 1000);
    return { from, to: Math.max(Math.min(end, now), from + 3600) };
  }

  function rangeLabel() {
    const sp = activeSpan();
    return sp ? `${fmtDay(sp.start)} \u2013 ${fmtDay(sp.end)}` : `Last ${relative().label}`;
  }

  // ---- range buttons -----------------------------------------------------------

  // Built once and updated in place, so keyboard focus stays on the button just pressed.
  function renderRanges() {
    const box = $("#ranges");
    box.replaceChildren(...[...RANGES, ...EXTRA].map((r) => el("button", {
      type: "button", "data-range": r.id, "aria-pressed": String(r.id === rangeId), text: r.label,
      onclick: () => pickRange(r.id),
    })));
    syncRanges();
  }

  function syncRanges() {
    for (const b of $("#ranges").children) {
      b.setAttribute("aria-pressed", String(b.dataset.range === rangeId));
      if (b.dataset.range === "bill") {
        b.hidden = !bill;
        b.title = bill ? `${fmtDay(bill.start)} \u2013 ${fmtDay(bill.end)}` : "";
      }
    }
    renderPanel();
  }

  function pickRange(id) {
    rangeId = id;
    if (id === "custom" && !custom) custom = { start: addDays(today(), -29), end: today() };
    sel = null;
    store.set("range", rangeId);
    syncRanges();
    loadCharts();
  }

  function setCustom(sp) {
    custom = sp;
    sel = null;
    store.set("custom", sp);
    rangeId = "custom";
    store.set("range", rangeId);
    syncRanges();
    loadCharts();
  }

  // The panel under the buttons: two dates, step buttons, and saving the span as the bill period.
  const rp = { from: $("#rp-from"), to: $("#rp-to"), note: $("#rp-note"), save: $("#rp-save") };

  function renderPanel() {
    const sp = activeSpan();
    $("#range-panel").hidden = !sp;
    if (!sp) return;
    if (document.activeElement !== rp.from) rp.from.value = sp.start;
    if (document.activeElement !== rp.to) rp.to.value = sp.end;
    rp.save.hidden = rangeId === "bill";
    rp.save.textContent = bill ? "Save as new bill period" : "Save as bill period";
    rp.note.replaceChildren();
    if (rangeId === "bill" && sp.end < today()) {
      rp.note.append("This bill period has ended.", el("button", { type: "button", text: "Start the next one", onclick: nextBill }));
    }
  }

  async function saveBill(sp) {
    try {
      const r = await api("/api/bill-period", { method: "PUT", body: { start: sp.start, end: sp.end } });
      bill = r.bill;
      rangeId = "bill";
      store.set("range", rangeId);
      syncRanges();
      loadCharts();
      toast("Saved as your bill period.");
    } catch (e) { toast(e.message); }
  }

  const nextBill = () => saveBill(stepSpan(bill, 1));

  function dateEdited() {
    const sp = { start: rp.from.value, end: rp.to.value };
    if (!isSpan(sp)) return; // half-typed or the wrong way round: wait for a usable pair
    setCustom(sp);
  }
  rp.from.addEventListener("change", dateEdited);
  rp.to.addEventListener("change", dateEdited);
  $("#rp-prev").addEventListener("click", () => setCustom(stepSpan(activeSpan(), -1)));
  $("#rp-next").addEventListener("click", () => setCustom(stepSpan(activeSpan(), 1)));
  rp.save.addEventListener("click", () => saveBill(custom));

  function renderModes() {
    const box = $("#modes");
    if (!box.children.length) {
      box.replaceChildren(...MODES.map((m) => el("button", {
        type: "button", "data-mode": m.id, text: m.label,
        onclick: () => setMode(m.id),
      })), el("a", { class: "setup", href: "/settings#cost", "data-setup": "cost", hidden: true,
        title: "Give energy a price to see what each plug costs", text: "Set up cost" }));
    }
    const hasCost = !!(tariff && tariff.enabled);
    if (tariff && modeId === "cost" && !hasCost) { modeId = "power"; resetCharts(); }
    for (const b of box.children) {
      if (b.dataset.mode) b.setAttribute("aria-pressed", String(b.dataset.mode === modeId));
      if (b.dataset.mode === "cost") b.hidden = !hasCost;
      if (b.dataset.setup) b.hidden = hasCost || !tariff;   // until the first answer, show neither
    }
    renderViews();
    renderStackStyle();
  }

  function renderViews() {
    const box = $("#views");
    if (!box.children.length) {
      box.replaceChildren(
        el("button", { type: "button", "data-view": "instant", text: "Instant",
          title: "How much at each moment: power in watts, or energy and cost for each period",
          onclick: () => setView(false) }),
        el("button", { type: "button", "data-view": "cumulative", text: "Cumulative",
          title: "Running total from the start of the range",
          onclick: () => setView(true) }),
      );
    }
    for (const b of box.children) b.setAttribute("aria-pressed", String((b.dataset.view === "cumulative") === cumulative()));
  }

  function renderStackStyle() {
    const box = $("#stack-style");
    if (!box.children.length) {
      box.replaceChildren(
        el("button", { type: "button", "data-style": "stacked", text: "Stacked",
          title: "Plugs on top of each other; the top edge is the total", onclick: () => setStacked(true) }),
        el("button", { type: "button", "data-style": "overlaid", text: "Overlaid",
          title: "Each plug drawn from zero, so you can compare them", onclick: () => setStacked(false) }),
      );
    }
    for (const b of box.children) b.setAttribute("aria-pressed", String((b.dataset.style === "stacked") === stacked));
  }

  function setStacked(on) {
    if (on === stacked) return;
    stacked = on;
    store.set("stacked", on);
    renderStackStyle();
    drawStack();
  }

  function setView(on) {
    if (on && modeId === "power") { modeId = "energy"; store.set("mode", modeId); } // the running total of power is energy
    if (on === cumulative() && cum === on) return;
    cum = on;
    store.set("cum", on);
    renderModes();
    resetCharts();
    loadCharts();
  }

  function setMode(id) {
    if (id === modeId) return;
    modeId = id;
    if (id === "power") { cum = false; store.set("cum", false); }
    store.set("mode", id);
    renderModes();
    resetCharts();
    loadCharts();
  }

  function resetCharts() {
    for (const r of rows.values()) { r.chart?.destroy(); r.chart = null; r.refs.chart.replaceChildren(); }
    stack.chart?.destroy(); stack.chart = null; stack.sig = "";
  }

  // ---- rows -----------------------------------------------------------------------

  function buildRow(dev) {
    const refs = {
      led: el("span", { class: "led", "aria-hidden": "true" }),
      name: el("h2"),
      meta: el("p", { class: "meta" }),
      w: el("span", { class: "w" }),
      kwh: el("p", { class: "kwh" }),
      chart: el("div", { class: "chart" }),
      sw: el("button", { type: "button", class: "switch", role: "switch", "aria-checked": "false" }),
      edit: el("button", { type: "button", class: "icon-btn", "aria-label": "Edit plug", text: "⋯" }),
    };
    refs.sw.addEventListener("click", () => onSwitch(devices.get(dev.id), refs.sw));
    refs.edit.addEventListener("click", () => openEdit(devices.get(dev.id)));
    const root = el("article", { class: "plug", "data-id": dev.id },
      el("div", { class: "who" }, refs.led, el("div", {}, refs.name, refs.meta)),
      el("div", { class: "now" }, el("div", {}, refs.w, el("span", { class: "w-unit", text: "W" })), refs.kwh),
      refs.chart,
      el("div", { class: "ctl" }, refs.sw, refs.edit),
    );
    const row = { root, refs, chart: null, span: null, tip: null };
    new ResizeObserver(() => {
      if (row.chart) row.chart.setSize({ width: refs.chart.clientWidth, height: refs.chart.clientHeight });
    }).observe(refs.chart);
    return row;
  }

  function span(...bits) {
    return bits.filter(Boolean).map((t) => el("span", { text: t }));
  }

  function updateRow(dev) {
    const row = rows.get(dev.id);
    if (!row) return;
    const live = dev.live || {};
    const online = !!live.online;
    const on = online && live.output === true;
    const { refs, root } = row;

    root.classList.toggle("is-on", on);
    root.classList.toggle("is-offline", !online && dev.enabled);
    refs.name.textContent = dev.name;
    refs.sw.setAttribute("aria-label", `${dev.name}: power`);
    refs.sw.setAttribute("aria-checked", String(on));
    refs.sw.disabled = !online;
    refs.sw.title = online ? "" : "This plug isn't responding";

    if (!dev.enabled) {
      refs.meta.replaceChildren(...span(dev.room, "Not being monitored"));
    } else if (!online) {
      const text = live.age == null ? "Waiting for the first reading" : `No answer for ${fmt.age(live.age)}`;
      const m = el("span", { text });
      if (live.error) m.title = live.error;
      refs.meta.replaceChildren(...span(dev.room), m);
    } else {
      refs.meta.replaceChildren(...span(
        dev.room,
        live.voltage != null && `${Math.round(live.voltage)} V`,
        live.current != null && `${live.current.toFixed(2)} A`,
        live.temp_c != null && `${Math.round(live.temp_c)} °C`,
        live.rssi != null && `Wi-Fi ${live.rssi} dBm`,
      ));
    }
    refs.w.textContent = online ? fmt.watts(live.power_w) : "–";
    const bits = [];
    if (dev.energy_since_wh != null) bits.push(fmt.energy(dev.energy_since_wh));
    if (tariff && tariff.enabled && dev.cost_since != null) bits.push(fmt.money(dev.cost_since, tariff));
    refs.kwh.textContent = bits.length ? `${bits.join(" · ")} today` : "";
  }

  function reconcile(list) {
    const ids = new Set(list.map((d) => d.id));
    for (const [id, row] of rows) {
      if (!ids.has(id)) { row.chart?.destroy(); row.root.remove(); rows.delete(id); devices.delete(id); lastHistory.delete(id); }
    }
    if (!list.length) $("#stack").hidden = true;
    const host = $("#plugs");
    for (const dev of list) {
      const prev = devices.get(dev.id);
      // keep fresher live data that arrived over the stream while this request was in flight
      devices.set(dev.id, { ...dev, live: dev.live || (prev && prev.live) || null });
      if (!rows.has(dev.id)) rows.set(dev.id, buildRow(dev));
      host.append(rows.get(dev.id).root); // append also reorders
      updateRow(devices.get(dev.id));
    }
    $("#empty").hidden = list.length > 0;
  }

  // ---- totals -----------------------------------------------------------------------

  function renderTotals() {
    const list = [...devices.values()].filter((d) => d.enabled);
    const online = list.filter((d) => d.live && d.live.online);
    const total = online.reduce((s, d) => s + (d.live.power_w || 0), 0);
    $("#total-w").textContent = total === 0 ? "0" : fmt.watts(total);

    const on = online.filter((d) => d.live.output).length;
    const away = list.length - online.length;
    let sub = "No plugs added yet";
    if (list.length) {
      sub = `${on} of ${list.length} ${list.length === 1 ? "plug is" : "plugs are"} on`;
      if (away) sub += `, ${away} not responding`;
    }
    $("#total-sub").textContent = sub;

    const share = $("#share");
    const parts = online.filter((d) => (d.live.power_w || 0) > 0.5);
    share.replaceChildren(...parts.map((d, i) => {
      const s = el("span", { title: `${d.name}: ${fmt.watts(d.live.power_w)} W` });
      s.style.flexGrow = String(d.live.power_w);
      s.style.background = `color-mix(in srgb, var(--accent) ${Math.max(35, 100 - i * 16)}%, var(--panel))`;
      return s;
    }));
    share.hidden = parts.length === 0;
    renderSums();
  }

  function sumItem(label, value, sub, perDay) {
    return el("div", { class: "sum" }, el("span", { class: "sum-label", text: label }),
      el("span", { class: "sum-value", text: value }), sub ? el("span", { class: "sum-sub", text: sub }) : null,
      perDay ? el("span", { class: "sum-sub", text: perDay }) : null);
  }

  /** Today and the chart's range as energy and (when a price is set) cost, plus the price right now. */
  function renderSums() {
    const box = $("#sums");
    const list = [...devices.values()];
    if (!list.length) { box.hidden = true; return; }
    const hasCost = !!(tariff && tariff.enabled);
    const sum = (f) => list.reduce((a, d) => a + (f(d) || 0), 0);
    const items = [];
    const today = sum((d) => d.energy_since_wh);
    items.push(sumItem("Today", fmt.energy(today), hasCost ? fmt.money(sum((d) => d.cost_since), tariff) : null));
    const rowsLoaded = [...rows.values()].filter((r) => r.sumWh != null);
    if (rowsLoaded.length) {
      const wh = rowsLoaded.reduce((a, r2) => a + r2.sumWh, 0);
      const cost = rowsLoaded.reduce((a, r2) => a + (r2.sumCost || 0), 0);
      // the daily average only means something over a day or more
      const w = chartWindow(), days = (w.to - w.from) / 86400;
      const perDay = days >= 0.95
        ? [`${fmt.energy(wh / days)}/day`, hasCost ? `${fmt.money(cost / days, tariff)}/day` : null].filter(Boolean).join(" \u00b7 ")
        : null;
      items.push(sumItem(rangeLabel(), fmt.energy(wh), hasCost ? fmt.money(cost, tariff) : null, perDay));
    }
    if (hasCost && tariff.now) {
      items.push(sumItem("Price now", fmt.price(tariff.now.price, tariff), tariff.now.slot || "Base price"));
    }
    box.replaceChildren(...items);
    box.hidden = false;
  }

  // ---- switching -----------------------------------------------------------------------

  const swDlg = $("#switch-dialog");

  function askSwitch(dev, target) {
    return new Promise((resolve) => {
      $("#switch-title").textContent = target ? `Switch on ${dev.name}?` : `Switch off ${dev.name}?`;
      $("#switch-text").textContent = target
        ? "Whatever is plugged into it gets power."
        : "Whatever is plugged into it loses power right away.";
      $("#switch-go").textContent = target ? "Switch on" : "Switch off";
      let answer = false;
      const done = (yes) => () => { answer = yes; swDlg.close(); };
      $("#switch-go").onclick = done(true);
      $("#switch-cancel").onclick = done(false);
      swDlg.addEventListener("close", () => resolve(answer), { once: true });   // Esc counts as Cancel
      swDlg.showModal();
      $("#switch-cancel").focus();
    });
  }

  async function onSwitch(dev, btn) {
    const target = btn.getAttribute("aria-checked") !== "true";
    if (dev.confirm_switch !== false && !(await askSwitch(dev, target))) return;
    btn.disabled = true;
    btn.setAttribute("aria-checked", String(target));
    try {
      dev.live = await api(`/api/devices/${dev.id}/switch`, { method: "POST", body: { on: target } });
    } catch (e) {
      toast(`Couldn't switch ${dev.name}. ${e.message}`);
    } finally {
      updateRow(dev);
      renderTotals();
    }
  }

  // ---- charts ------------------------------------------------------------------------------

  function placeholder(row, text) {
    row.chart?.destroy();
    row.chart = null;
    row.refs.chart.replaceChildren(el("div", { class: "chart-empty", text }));
  }

  const stepName = (step) => {
    if (step < 3600) return `${Math.round(step / 60)} min`;
    if (step === 3600) return "hour";
    if (step < 86400) return `${Math.round(step / 3600)} h`;
    return step === 86400 ? "day" : `${Math.round(step / 86400)} days`;
  };

  /** The numbers behind a chart, in base units (W, Wh or currency), for the mode and style chosen. */
  function quantity(h) {
    const raw = modeId === "cost" ? h.cost : modeId === "energy" ? h.e_wh : h.p_avg;
    if (!raw) return null;
    if (!cumulative()) return raw;
    let run = 0;
    return raw.map((v) => (run += v || 0));
  }

  /** How to print those numbers: unit label, scale, axis and tooltip text. `max` is the biggest value drawn. */
  function describe(max, step) {
    const cumul = cumulative();
    const per = cumul ? "running total" : `per ${stepName(step)}`;
    if (modeId === "cost") {
      return { scale: 1, bars: !cumul, axisSize: 56, label: `${tariff.currency} ${per}`,
        axis: (v) => v.toLocaleString(undefined, { maximumFractionDigits: 4 }), tip: (v) => fmt.money(v, tariff) };
    }
    if (modeId === "energy") {
      const unit = max >= 1000 ? "kWh" : "Wh";
      const f = (v) => v.toLocaleString(undefined, { maximumFractionDigits: unit === "kWh" ? 2 : 1 });
      return { scale: unit === "kWh" ? 0.001 : 1, bars: !cumul, axisSize: 48, label: `${unit} ${per}`,
        axis: f, tip: (v) => `${f(v)} ${unit}` };
    }
    return { scale: 1, bars: false, axisSize: 40, label: "W",
      axis: (v) => (v >= 1000 ? `${v / 1000}k` : String(v)), tip: (v) => `${fmt.watts(v)} W` };
  }

  const maxOf = (arr) => Math.max(0, ...arr.filter((v) => v != null));
  const yRange = (max) => [0, modeId === "power" ? Math.max(5, max * 1.2) : (max > 0 ? max * 1.15 : 1)];
  const whenText = (t) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

  /**
   * Put a chart's tooltip beside the cursor, in the free space above the drawn data, so it covers
   * neither the lines nor the dates on the axis. If it fits nowhere above the data on either side
   * of the cursor it floats above the chart instead.
   */
  function placeTip(u, tip, host) {
    const over = u.over, w = tip.offsetWidth, h = tip.offsetHeight, cx = u.cursor.left;
    const gap = 6, last = u.data[0].length - 1;
    const series = u.data.slice(1);
    /** Screen height (in the plot) of the highest thing drawn between two x positions. */
    const dataTop = (x0, x1) => {
      const i0 = Math.max(0, u.posToIdx(x0)), i1 = Math.min(last, u.posToIdx(x1));
      let top = Infinity;
      for (const arr of series) for (let i = i0; i <= i1; i++) {
        if (arr[i] != null) top = Math.min(top, u.valToPos(arr[i], "y"));
      }
      return top;                                   // Infinity when nothing is drawn there: all of it is free
    };
    const left = (x) => `${over.offsetLeft + x}px`;
    for (const x of [cx + 12, cx - 12 - w]) {
      if (x < 0 || x + w > over.clientWidth) continue;
      if (dataTop(x, x + w) - gap >= h) {
        tip.style.left = left(x);
        tip.style.top = `${over.offsetTop}px`;
        return;
      }
    }
    const x = Math.max(0, Math.min(cx + 12, over.clientWidth - w));
    tip.style.left = left(x);
    tip.style.top = `${-h - gap}px`;
  }

  function drawChart(row, h, devId) {
    const { chart: host } = row.refs;
    const base = quantity(h);
    if (!base || !h.p_avg.some((v) => v != null)) { placeholder(row, "No readings in this range yet"); return; }
    const sr = describe(maxOf(base), h.step);
    const vals = base.map((v) => (v == null ? null : v * sr.scale));
    // bars sit in the middle of the period they stand for
    const xs = sr.bars ? h.t.map((t) => t + h.step / 2) : h.t;
    const data = [xs, vals];
    row.times = h.t; row.step = h.step; row.fmt = sr; // read by the axis and tooltip callbacks
    if (row.chart) { row.chart.setData(data, true); row.unitEl.textContent = sr.label; return; }

    const color = colorOf(devId), muted = cssVar("--muted"), line = cssVar("--line");
    host.replaceChildren();
    const tip = el("div", { class: "chart-tip" });
    row.unitEl = el("span", { class: "chart-unit", text: sr.label });
    const font = "12px system-ui, sans-serif";
    const opts = {
      width: host.clientWidth || 300, height: host.clientHeight || 86,
      padding: [8, 4, 0, 0], legend: { show: false },
      cursor: { y: false, drag: { x: false, y: false }, points: { size: 7, show: !sr.bars } },
      scales: {
        x: { time: true, range: () => [row.span.from, row.span.to] },
        y: { range: (u, min, max) => yRange(max || 0) },
      },
      axes: [
        { stroke: muted, font, size: 24, ticks: { show: false }, grid: { show: false } },
        {
          stroke: muted, font, size: sr.axisSize, ticks: { show: false }, grid: { stroke: line, width: 1 },
          values: (u, v) => v.map((x) => row.fmt.axis(x)),
        },
      ],
      series: [{}, sr.bars
        ? { stroke: color, fill: color + "b8", width: 0, points: { show: false },
            paths: uPlot.paths.bars({ size: [0.82, 60], gap: 1 }) }
        : { stroke: color, width: 1.75, fill: color + "24", spanGaps: false, points: { show: false } }],
      hooks: {
        setCursor: [(u) => {
          const i = u.cursor.idx, v = i == null ? null : u.data[1][i];
          if (v == null) { tip.style.display = "none"; return; }
          tip.textContent = `${row.fmt.tip(v)}, ${whenText(row.times[i])}`;
          tip.style.display = "block";
          placeTip(u, tip, host);
        }],
      },
    };
    row.chart = new uPlot(opts, data, host);
    attachSelect(row.chart);
    host.append(tip, row.unitEl);
  }

  // ---- all plugs, stacked ------------------------------------------------------------------------

  const stack = { host: $("#stack-chart"), chart: null, sig: "", tip: null, unitEl: null, fmt: null, parts: [], times: [], step: 0, span: null };
  new ResizeObserver(() => {
    if (stack.chart) stack.chart.setSize({ width: stack.host.clientWidth, height: stack.host.clientHeight });
  }).observe(stack.host);

  function colorOf(id) {
    const ids = [...devices.keys()].sort((a, b) => a - b);
    const i = ids.indexOf(id);
    const pal = darkMode() ? PALETTE.dark : PALETTE.light;
    return i >= 0 && i < pal.length ? pal[i] : cssVar("--muted");
  }

  function drawStack() {
    const box = $("#stack");
    const list = [...devices.values()].sort((a, b) => a.id - b.id).filter((d) => lastHistory.has(d.id));
    const first = list.length ? lastHistory.get(list[0].id) : null;
    const parts = [];
    for (const d of list) {
      const h = lastHistory.get(d.id), q = quantity(h);
      if (q && h.t.length === first.t.length && h.step === first.step) parts.push({ id: d.id, name: d.name, q });
    }
    if (parts.length < 2 || [...rows.values()].every((r) => !r.span)) { box.hidden = true; return; }
    // more plugs than colours: the rest are added together as "Other"
    if (parts.length > PALETTE.light.length) {
      const keep = parts.slice(0, PALETTE.light.length - 1), rest = parts.slice(PALETTE.light.length - 1);
      const sum = first.t.map((_, i) => (rest.every((p) => p.q[i] == null) ? null : rest.reduce((a, p) => a + (p.q[i] || 0), 0)));
      parts.splice(0, parts.length, ...keep, { id: -1, name: "Other", q: sum });
    }
    box.hidden = false;
    const n = first.t.length;
    const tops = [];                       // stacked: running sum up to each plug; overlaid: the plug's own values
    let run = new Array(n).fill(0);
    for (const p of parts) {
      run = run.map((v, i) => v + (p.q[i] || 0));
      tops.push(stacked ? run.map((v, i) => (parts.every((x) => x.q[i] == null) ? null : v)) : p.q);
    }
    const total = run.map((v, i) => (parts.every((x) => x.q[i] == null) ? null : v));
    const sr = describe(stacked ? maxOf(total) : Math.max(...tops.map(maxOf)), first.step);
    const bars = sr.bars && stacked;      // overlapping bars can't be told apart, so overlaid is always lines
    const colors = parts.map((p) => (p.id < 0 ? cssVar("--muted") : colorOf(p.id)));
    stack.parts = parts.map((p, k) => ({ ...p, color: colors[k] }));
    stack.total = total; stack.times = first.t; stack.fmt = sr;
    stack.span = [...rows.values()].find((r) => r.span).span;
    box.querySelector("h2").textContent = (cumulative() ? "All plugs together, running total" : "All plugs together");
    $("#stack-legend").replaceChildren(...stack.parts.map((p) => {
      const sw = el("span", { class: "sw", "aria-hidden": "true" });
      sw.style.background = p.color;
      return el("li", {}, sw, p.name);
    }));
    stack.host.setAttribute("aria-label", `Stacked chart of ${stack.parts.map((p) => p.name).join(", ")}: ${sr.label}`);

    // largest first, so each plug's block is drawn over the ones above it
    const xs = bars ? first.t.map((t) => t + first.step / 2) : first.t;
    const scaled = tops.map((t) => t.map((v) => (v == null ? null : v * sr.scale)));
    const data = [xs, ...(stacked ? scaled.reverse() : scaled)];
    const sig = [modeId, cumulative(), darkMode(), stacked, bars, stack.parts.map((p) => p.id + p.color).join()].join("|");
    if (stack.chart && stack.sig === sig) { stack.chart.setData(data, true); stack.unitEl.textContent = sr.label; return; }
    stack.chart?.destroy();
    stack.sig = sig;
    const surface = cssVar("--surface"), muted = cssVar("--muted"), line = cssVar("--line");
    const font = "12px system-ui, sans-serif";
    stack.host.replaceChildren();
    stack.tip = el("div", { class: "chart-tip stack-tip" });
    stack.unitEl = el("span", { class: "chart-unit", text: sr.label });
    const seriesFor = (k) => {
      if (!stacked) return { stroke: colors[k], width: 1.75, fill: colors[k] + "22", spanGaps: false, points: { show: false } };
      return bars
        ? { stroke: colors[k], width: 0, fill: colors[k], points: { show: false }, paths: uPlot.paths.bars({ size: [0.9, 60], gap: 0 }) }
        : { stroke: surface, width: 1.5, fill: colors[k], spanGaps: false, points: { show: false } };
    };
    stack.chart = new uPlot({
      width: stack.host.clientWidth || 300, height: stack.host.clientHeight || 170,
      padding: [8, 4, 0, 0], legend: { show: false },
      cursor: { y: false, drag: { x: false, y: false }, points: { show: false } },
      scales: {
        x: { time: true, range: () => [stack.span.from, stack.span.to] },
        y: { range: (u, min, max) => yRange(max || 0) },
      },
      axes: [
        { stroke: muted, font, size: 24, ticks: { show: false }, grid: { show: false } },
        { stroke: muted, font, size: sr.axisSize, ticks: { show: false }, grid: { stroke: line, width: 1 },
          values: (u, v) => v.map((x) => stack.fmt.axis(x)) },
      ],
      series: [{}, ...(stacked ? parts.map((_, k) => seriesFor(k)).reverse() : parts.map((_, k) => seriesFor(k)))],
      hooks: {
        setCursor: [(u) => {
          const i = u.cursor.idx;
          if (i == null || stack.total[i] == null) { stack.tip.style.display = "none"; return; }
          const f = stack.fmt, sc = f.scale;
          const rowsEl = stack.parts.map((p) => {
            const sw = el("span", { class: "sw" });
            sw.style.background = p.color;
            return el("div", { class: "row" }, sw, el("span", { text: `${p.name}: ${p.q[i] == null ? "–" : f.tip(p.q[i] * sc)}` }));
          });
          stack.tip.replaceChildren(el("div", { text: whenText(stack.times[i]) }), ...(stacked ? rowsEl.reverse() : rowsEl),
            el("div", { class: "total", text: `Total: ${f.tip(stack.total[i] * sc)}` }));
          stack.tip.style.display = "block";
          placeTip(u, stack.tip, stack.host);
        }],
      },
    }, data, stack.host);
    attachSelect(stack.chart);
    stack.host.append(stack.tip, stack.unitEl);
  }

  const lastHistory = new Map(); // device id -> last answer, to redraw when only the mode changes

  function redrawFromCache() {
    for (const [id, row] of rows) {
      const h = lastHistory.get(id);
      if (h) drawChart(row, h, id);
    }
    drawStack();
    renderSelection();
  }

  // Energy and cost are drawn as bars. Round periods (30 min, 1 h, 6 h, a day) and no more bars than
  // fit comfortably keep them readable: slicing a day into odd 4-minute pieces makes every on/off cycle a spike.
  const NICE_STEPS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800];
  const barsMode = () => modeId !== "power" && !cumulative();
  function barStep(range, width) {
    const want = range / Math.max(12, Math.floor(width / 9));
    return NICE_STEPS.find((x) => x >= want) || NICE_STEPS[NICE_STEPS.length - 1];
  }

  async function loadChart(id) {
    const row = rows.get(id);
    if (!row) return;
    const { from, to } = chartWindow();
    row.span = { from, to };
    try {
      const width = row.refs.chart.clientWidth || 300;
      const points = barsMode() ? Math.ceil((to - from) / barStep(to - from, width)) : Math.max(60, Math.min(400, width));
      const h = await api(`/api/history?device=${id}&from=${from}&to=${to}&points=${points}`);
      lastHistory.set(id, h);
      row.sumWh = h.e_wh.reduce((a, v) => a + (v || 0), 0);
      row.sumCost = h.cost ? h.cost.reduce((a, v) => a + (v || 0), 0) : null;
      drawChart(row, h, id);
    } catch (e) {
      row.sumWh = null;
      placeholder(row, "Couldn't load history");
    }
  }

  const loadCharts = async () => { await Promise.all([...rows.keys()].map(loadChart)); drawStack(); renderSelection(); renderSums(); };

  // ---- dragging a span on a chart -----------------------------------------------------------------
  //
  // Drag across any chart to pick a stretch of time. Every chart shades it, and a table under the
  // legend gives each plug's cost, energy and power at the start and at the end of it, and the
  // difference. Cost and energy are running totals since the left edge of the chart, so the difference
  // is what the plug spent or used inside the span; power is the reading at the two moments.

  const charts = () => [...[...rows.values()].map((r) => r.chart), stack.chart].filter(Boolean);

  function attachSelect(u) {
    const over = u.over;
    over.style.touchAction = "pan-y";           // a sideways drag selects; an up-down drag still scrolls the page
    // drag = null, or what a drag in progress does: a new selection from x ("new"), or one moved edge ("from" / "to")
    let drag = null;
    const xOf = (e) => Math.max(0, Math.min(over.clientWidth, e.clientX - over.getBoundingClientRect().left));
    const reach = (e) => (e.pointerType === "touch" ? 16 : 7);   // how close counts as "on the edge"
    /** The edge of the selection within reach of this pointer, if any (the nearer one when both are). */
    const edgeAt = (e) => {
      if (!sel) return null;
      const x = xOf(e);
      const da = Math.abs(u.valToPos(sel.from, "x") - x), db = Math.abs(u.valToPos(sel.to, "x") - x);
      const near = Math.min(da, db);
      return near <= reach(e) ? (da <= db ? "from" : "to") : null;
    };
    over.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      const edge = edgeAt(e);
      drag = edge ? { edge, fixed: sel[edge === "from" ? "to" : "from"], moved: true }
        : { edge: null, x0: xOf(e), moved: false };
      over.setPointerCapture(e.pointerId);
    });
    over.addEventListener("pointermove", (e) => {
      if (!drag) { over.style.cursor = edgeAt(e) ? "col-resize" : ""; return; }
      const x = xOf(e);
      if (!drag.moved && Math.abs(x - drag.x0) < 5) return;
      drag.moved = true;
      // an edge dragged past the other one just swaps the roles, so from stays before to
      const t = u.posToVal(x, "x"), o = drag.edge ? drag.fixed : u.posToVal(drag.x0, "x");
      sel = { from: Math.min(t, o), to: Math.max(t, o) };
      renderSelection();
    });
    over.addEventListener("pointerup", () => { if (drag && !drag.moved) clearSelection(); drag = null; });   // a plain click lets go
    over.addEventListener("pointercancel", () => { drag = null; });
    over.addEventListener("dblclick", clearSelection);
  }

  function clearSelection() {
    if (!sel) return;
    sel = null;
    renderSelection();
  }
  $("#sel-clear").addEventListener("click", clearSelection);
  // A custom range is whole days: it runs from the day the span starts to the day it ends, both in full.
  $("#sel-use").addEventListener("click", () => {
    if (!sel) return;
    const start = dateToDay(new Date(sel.from * 1000));
    const end = dateToDay(new Date(Math.max(sel.from, sel.to - 1) * 1000));   // ending exactly at midnight belongs to the day before
    selEdit = null;
    setCustom({ start, end });
    toast(`Custom range: ${fmtDay(start)} to ${fmtDay(end)}.`);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && sel && !document.querySelector("dialog[open]")) clearSelection(); });

  /** Shade the span on every chart. Each chart gets its own band, drawn over its plot area. */
  function shadeSelection() {
    for (const u of charts()) {
      let band = u.over.querySelector(".sel-band");
      if (!sel) { band?.remove(); continue; }
      if (!band) u.over.append(band = el("div", { class: "sel-band", "aria-hidden": "true" }));
      const left = Math.max(0, u.valToPos(sel.from, "x")), right = Math.min(u.over.clientWidth, u.valToPos(sel.to, "x"));
      band.style.left = `${left}px`;
      band.style.width = `${Math.max(0, right - left)}px`;
    }
  }

  /** The reading at one moment: the bucket it falls in (power), or the running total up to it (energy, cost). */
  function readingAt(h, raw, t, running = modeId !== "power") {
    if (!running) {
      const i = Math.floor((t - h.t[0]) / h.step);
      return i >= 0 && i < raw.length ? raw[i] : null;
    }
    let run = 0;
    for (let i = 0; i < h.t.length; i++) {
      const b0 = h.t[i];
      if (t >= b0 + h.step) { run += raw[i] || 0; continue; }
      if (t > b0) run += (raw[i] || 0) * (t - b0) / h.step;
      break;
    }
    return run;
  }

  function lengthText(sec) {
    sec = Math.round(sec);
    const d = Math.floor(sec / 86400), hh = Math.floor(sec % 86400 / 3600), m = Math.round(sec % 3600 / 60);
    return [d && `${d} d`, hh && `${hh} h`, (m || (!d && !hh)) && `${m} min`].filter(Boolean).join(" ");
  }

  // The two dates at the top of the panel are buttons; clicking one turns it into a date and time field.
  const localValue = (t) => { const d = new Date(Math.round(t) * 1000); return `${dateToDay(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

  function commitDate(which, value) {
    let t = Date.parse(value) / 1000;               // a date and time without a zone is read as local time
    if (Number.isNaN(t)) return;
    const span = [...rows.values()].find((r) => r.span)?.span;
    if (span) t = Math.max(span.from, Math.min(span.to, t));
    const next = { ...sel, [which]: t };
    if (next.from >= next.to) { toast("The start has to be before the end."); return; }
    sel = next;
    renderSelection();
  }

  function datePart(which) {
    if (selEdit !== which) {
      return el("button", { type: "button", class: "sel-date", title: "Click to change", text: whenText(sel[which]),
        onclick: () => { selEdit = which; renderSelection(); $("#sel-when input")?.focus(); } });
    }
    const input = el("input", { type: "datetime-local", class: "sel-input", value: localValue(sel[which]),
      "aria-label": which === "from" ? "Start of the span" : "End of the span" });
    input.addEventListener("change", () => commitDate(which, input.value));
    input.addEventListener("blur", () => { selEdit = null; renderSelection(); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") input.blur();
      if (e.key === "Escape") { e.stopPropagation(); input.blur(); }   // lets go of the field, not of the selection
    });
    return input;
  }

  function renderWhen() {
    const len = lengthText(sel.to - sel.from);
    if (selEdit && $("#sel-when input")) { $("#sel-len").textContent = `, ${len}`; return; }   // don't rebuild a field being typed in
    $("#sel-when").replaceChildren(datePart("from"), " to ", datePart("to"), el("span", { id: "sel-len", text: `, ${len}` }));
  }

  function renderSelection() {
    const box = $("#sel");
    const span = [...rows.values()].find((r) => r.span)?.span;
    if (sel && span && (sel.to <= span.from || sel.from >= span.to)) sel = null;   // the chart moved on
    const list = [...devices.values()].sort((a, b) => a.id - b.id).filter((d) => lastHistory.has(d.id));
    // with one plug the "all plugs" block is hidden: show the table above the plug rows instead
    const stackBox = $("#stack");
    // moving the panel would take the keyboard focus out of a date field, so only move it when it must
    if (stackBox.hidden) {
      if (box.nextElementSibling !== $("#plugs")) $("#plugs").before(box);
    } else {
      const head = stackBox.querySelector(".stack-head");
      if (box.previousElementSibling !== head) head.after(box);
    }
    shadeSelection();
    if (!sel || !list.length) { box.hidden = true; return; }

    // The table doesn't depend on the chart's mode: cost and energy as running totals since the left edge of
    // the chart (so Delta is what was spent or used inside the span), and power as the reading at each moment.
    const hasCost = !!(tariff && tariff.enabled) && list.some((d) => lastHistory.get(d.id).cost);
    const signed = (v, f) => (v == null ? "\u2013" : `${v > 0 ? "+" : v < 0 ? "\u2212" : ""}${f(Math.abs(v))}`);
    const clusters = [
      hasCost && { name: "Cost", key: "cost", running: true, f: (v) => fmt.money(v, tariff) },
      { name: "Energy", key: "e_wh", running: true, f: fmt.energy },
      { name: "Power", key: "p_avg", running: false, f: (v) => `${fmt.watts(v)} W` },
    ].filter(Boolean);
    const measure = (h, key, running) => {
      const raw = h[key];
      if (!raw) return { a: null, b: null, delta: null };
      const a = readingAt(h, raw, sel.from, running), b = readingAt(h, raw, sel.to, running);
      return { a, b, delta: a == null || b == null ? null : b - a };
    };
    const all = list.map((d) => {
      const h = lastHistory.get(d.id);
      return { name: d.name, color: colorOf(d.id), m: Object.fromEntries(clusters.map((c) => [c.key, measure(h, c.key, c.running)])) };
    });
    if (all.length > 1) {
      const add = (c, k) => (all.every((r) => r.m[c.key][k] == null) ? null : all.reduce((t, r) => t + (r.m[c.key][k] || 0), 0));
      all.push({ name: "Total", total: true,
        m: Object.fromEntries(clusters.map((c) => [c.key, { a: add(c, "a"), b: add(c, "b"), delta: add(c, "delta") }])) });
    }
    const days = (sel.to - sel.from) / 86400;
    const perDay = [
      { name: "Energy", get: (r) => r.m.e_wh.delta, f: fmt.energy },
      ...(hasCost ? [{ name: "Cost", get: (r) => r.m.cost.delta, f: (v) => fmt.money(v, tariff) }] : []),
    ];

    renderWhen();
    const th = (text, extra = {}) => el("th", { scope: "col", text, ...extra });
    $("#sel-table").replaceChildren(
      el("thead", {},
        el("tr", { class: "groups" }, el("td"), ...clusters.map((c) => th(c.name, { colspan: "3", scope: "colgroup" })),
          th("Per day", { colspan: String(perDay.length), scope: "colgroup" })),
        el("tr", {}, th("Plug"),
          ...clusters.flatMap(() => ["Start", "End", "Delta"].map((t, i) => th(t, i ? {} : { class: "first" }))),
          ...perDay.map((c, i) => th(c.name, i ? {} : { class: "first" })))),
      el("tbody", {}, ...all.map((r) => {
        const sw = el("span", { class: "sw", "aria-hidden": "true" });
        if (r.color) sw.style.background = r.color; else sw.hidden = true;
        return el("tr", { class: r.total ? "grand" : "" },
          el("th", { scope: "row" }, el("span", { class: "who" }, sw, el("span", { text: r.name }))),
          ...clusters.flatMap((c) => {
            const m = r.m[c.key], text = (v) => (v == null ? "\u2013" : c.f(v));
            return [el("td", { class: "first", text: text(m.a) }), el("td", { text: text(m.b) }), el("td", { text: signed(m.delta, c.f) })];
          }),
          ...perDay.map((c, i) => {
            const v = c.get(r);
            return el("td", { class: i === 0 ? "first" : "", text: v == null ? "\u2013" : c.f(v / days) });
          }));
      })));
    box.hidden = false;
  }

  // ---- editing --------------------------------------------------------------------------------

  const dlg = $("#edit-dialog");

  function openEdit(dev) {
    editing = dev;
    $("#edit-name").value = dev.name;
    $("#edit-room").value = dev.room || "";
    $("#edit-enabled").checked = dev.enabled;
    $("#edit-confirm").checked = dev.confirm_switch !== false;
    $("#remove-box").hidden = true;
    $("#remove-purge").checked = false;
    $("#remove-name").textContent = dev.name;
    dlg.showModal();
    $("#edit-name").focus();
  }

  $("#edit-cancel").addEventListener("click", () => dlg.close());
  $("#edit-remove-open").addEventListener("click", () => { $("#remove-box").hidden = false; $("#remove-confirm").focus(); });

  $("#edit-save").addEventListener("click", async () => {
    const name = $("#edit-name").value.trim();
    if (!name) { toast("Give the plug a name."); $("#edit-name").focus(); return; }
    try {
      await api(`/api/devices/${editing.id}`, {
        method: "PATCH", body: { name, room: $("#edit-room").value.trim(), enabled: $("#edit-enabled").checked,
          confirm_switch: $("#edit-confirm").checked },
      });
      dlg.close();
      await refresh();
    } catch (e) { toast(e.message); }
  });

  $("#remove-confirm").addEventListener("click", async () => {
    const purge = $("#remove-purge").checked;
    try {
      await api(`/api/devices/${editing.id}?purge=${purge}`, { method: "DELETE" });
      dlg.close();
      toast(`Removed ${editing.name}.`);
      await refresh();
    } catch (e) { toast(e.message); }
  });

  // ---- data flow ---------------------------------------------------------------------------------

  async function refresh() {
    const s = await api(`/api/state?since=${midnight()}`);
    SM.showClock(s.clock);
    tariff = s.tariff;
    const billChanged = JSON.stringify(s.bill) !== JSON.stringify(bill);
    bill = s.bill;
    if (rangeId === "bill" && !bill) { rangeId = "24h"; store.set("range", rangeId); syncRanges(); loadCharts(); }
    else if (billChanged) syncRanges();
    renderModes();
    reconcile(s.devices);
    renderTotals();
  }

  async function tick() {
    if (document.hidden) return;
    try { await refresh(); await loadCharts(); } catch (e) { /* the banner reports it */ }
  }

  stream({
    live(ev) {
      const dev = devices.get(ev.id);
      if (!dev) return;
      dev.live = ev;
      updateRow(dev);
      renderTotals();
    },
    devices() { tick(); },
    clock() { initChrome("dashboard"); },
  }, (ok) => { $("#conn-banner").hidden = ok; });

  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    resetCharts();
    redrawFromCache();
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });

  renderRanges();
  renderModes();
  initChrome("dashboard");
  tick();
  setInterval(tick, 30000);
})();
