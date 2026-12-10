// Pigeonhole: the calendars of Google and Microsoft 365 side by side (views, details,
// editor, "which events are mine" rules), invitations in the reader, free times in the
// composer and reminders. The services are reached through the backend (calendar.rs).
(() => {
  "use strict";

  // ---------- dates ----------
  const DAY = 86400000;
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());
  const mondayOf = (d) => addDays(startOfDay(d), -((d.getDay() + 6) % 7));
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const isoDay = (d) => d.getDay() || 7; // 1 = Monday … 7 = Sunday
  const pad = (n) => String(n).padStart(2, "0");
  const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const fmt = (d, o) => d.toLocaleDateString(undefined, o);
  const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const wall = (d) => `${dayKey(d)}T${hm(d)}:00`;
  const minutes = (d) => d.getHours() * 60 + d.getMinutes();
  const minText = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  const at = (day, time) => {
    const [h, m] = time.split(":").map(Number);
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h || 0, m || 0);
  };
  const fromKey = (k) => {
    const [y, m, d] = k.split("-").map(Number);
    return new Date(y, m - 1, d);
  };
  const secs = (d) => Math.floor(+d / 1000);
  const today = () => startOfDay(new Date());
  const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const zoneName = () => (ZONE.split("/").pop() || ZONE).replace(/_/g, " ");

  // ---------- what is known ----------
  const C = {
    settings: null,
    providers: [],
    calendars: [],
    events: [],
    errors: [],
    synced: 0,
    loaded: null, // [from, to] in ms of what the local copy was asked for
    syncing: false,
    lastSync: 0,
  };
  const keyOf = (c) => `${c.conn}|${c.id}`;
  const calOf = (e) => C.calendars.find((c) => c.conn === e.conn && c.id === e.calendar);
  const pref = (c) => (c && C.settings?.calendars?.[keyOf(c)]) || {};
  const connected = () => (C.settings?.connections || []).length > 0;
  const connOf = (key) => (C.settings?.connections || []).find((c) => connKey(c) === key);
  const connKey = (c) => `calendar:${c.provider === "microsoft" ? "microsoft" : "google"}:${c.email.trim().toLowerCase()}`;
  const serviceOf = (conn) => (conn.startsWith("calendar:microsoft:") ? "Microsoft 365" : "Google");
  const addressOf = (conn) => conn.split(":").slice(2).join(":");
  const meetShort = (c) => (c?.meet === "teams" ? "Teams" : c?.meet === "meet" ? "Meet" : "");
  const meetLong = (c) => (c?.meet === "teams" ? "Teams meeting" : c?.meet === "meet" ? "Google Meet" : "Online meeting");
  const colorOf = (c) => pref(c).color || c?.color || "#4f8fd6";
  const writable = () => C.calendars.filter((c) => !c.read_only);

  /// Dates of an event as the window shows them (all-day events on their own days).
  function norm(e) {
    if (e.all_day && e.start_date) {
      e.s = fromKey(e.start_date);
      e.e = e.end_date ? fromKey(e.end_date) : addDays(e.s, 1);
    } else {
      e.s = new Date(e.start * 1000);
      e.e = new Date(e.end * 1000);
    }
    return e;
  }

  /// Whether an event involves me: "mine", "maybe" (my letter in lowercase) or
  /// "others", by its calendar's rule on the title; calendars without a rule are all mine.
  function involvement(e, rule = pref(calOf(e)).rule) {
    if (!rule) return "mine";
    const test = (src) => {
      try {
        return !!src && new RegExp(src).test(e.title || "");
      } catch (_) {
        return false;
      }
    };
    const invited = (e.attendees || []).some((a) => a.me) || e.i_organize;
    if (test(rule.mine) || (rule.invited && invited)) return "mine";
    if (test(rule.maybe)) return "maybe";
    return "others";
  }
  /// Events that stop me being free.
  const busyFor = (e, withMaybe = C.settings?.count_maybe ?? true) => {
    if (e.free || e.my_response === "declined") return false;
    const i = involvement(e);
    return i === "mine" || (withMaybe && i === "maybe");
  };
  const visible = () =>
    C.events.filter((e) => {
      const c = calOf(e);
      if (!c || pref(c).hidden) return false;
      return !(involvement(e) === "others" && (pref(c).rule?.others || "hide") === "hide");
    });
  const onDay = (list, day) => list.filter((e) => (e.all_day ? e.s <= day && e.e > day : sameDay(e.s, day)));
  const isTentative = (e) => e.status === "tentative" || e.my_response === "tentative";

  // ---------- loading and reading the services ----------
  async function loadSettings() {
    [C.settings, C.providers] = await Promise.all([invoke("calendar_settings"), invoke("calendar_providers").catch(() => [])]);
    $("nav-calendar").hidden = !C.providers.length && !connected();
  }

  function windowFor(range) {
    const t = today();
    const from = Math.min(+addDays(t, -35), +range[0]);
    const to = Math.max(+addDays(t, 200), +range[1]);
    return [from, to];
  }

  function take(snap) {
    C.calendars = snap.calendars;
    C.events = snap.events.map(norm);
    C.synced = snap.synced;
  }

  async function loadCached(range = rangeOf()) {
    const [from, to] = windowFor(range);
    C.loaded = [from, to];
    take(await invoke("calendar_cached", { from: secs(from), to: secs(to) }));
  }

  /// Reads every connected calendar again over the window (and the shown span).
  async function sync(range = rangeOf()) {
    if (!connected() || C.syncing) return;
    C.syncing = true;
    paintSyncState();
    const [from, to] = windowFor(range);
    try {
      const snap = await invoke("calendar_sync", { from: secs(from), to: secs(to) });
      C.loaded = [from, to];
      take(snap);
      C.errors = snap.errors;
      C.lastSync = Date.now();
    } catch (e) {
      C.errors = [{ conn: "", calendar: "", error: String(e) }];
    } finally {
      C.syncing = false;
    }
    if (isOpen()) {
      renderCalList();
      // Not under the hands of who is looking at an event or dragging one.
      if ($("cal-peek").hidden && !dialogOpen() && !document.querySelector("#cal-main .dragging, #cal-main .draft")) renderMain();
      else C.stale = true;
    }
    paintSyncState();
    checkReminders();
  }

  function paintSyncState() {
    const box = $("cal-sync");
    if (!box) return;
    box.replaceChildren();
    if (C.syncing) return box.append(el("span", "muted", "Reading the calendars…"));
    if (C.errors.length) {
      const first = C.errors[0];
      const who = first.conn ? `${serviceOf(first.conn)} (${addressOf(first.conn)}): ` : "";
      const t = el("span", "cal-sync-error", who + first.error);
      t.title = C.errors.map((x) => (x.conn ? addressOf(x.conn) + ": " : "") + x.error).join("\n");
      box.append(t);
      if (/sign in again|expired/i.test(first.error) && first.conn) {
        const b = el("button", "link-btn", "Sign in again");
        b.onclick = () => connect(connOf(first.conn)?.provider || "google", addressOf(first.conn));
        box.append(b);
      }
      return;
    }
    if (C.synced) box.append(el("span", "muted", "Updated " + new Date(C.synced * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })));
  }

  // ---------- the calendar view ----------
  const ui = { view: local.get("cal-view") || "week", cursor: today(), selected: null };
  const HOUR = 46;
  let miniMonth = new Date(ui.cursor.getFullYear(), ui.cursor.getMonth(), 1);
  const isOpen = () => $("board-screen").classList.contains("calendar-mode");

  async function openCalendar() {
    $("board-screen").classList.add("calendar-mode");
    for (const id of ["nav-board", "nav-all"]) $(id).classList.remove("active");
    for (const b of document.querySelectorAll("#folder-list .nav-item.active")) b.classList.remove("active");
    $("nav-calendar").classList.add("active");
    if (!C.settings) await loadSettings().catch(() => {});
    renderShell();
    if (!connected()) return;
    await loadCached().catch(() => {});
    render();
    if (Date.now() - C.lastSync > 2 * 60 * 1000) sync();
  }

  function closeCalendar() {
    if (!isOpen()) return;
    $("board-screen").classList.remove("calendar-mode");
    $("nav-calendar").classList.remove("active");
    closePeek();
  }

  /// With no calendar connected, the view says how to connect one.
  function renderShell() {
    $("cal-empty").hidden = connected();
    $("cal-view").hidden = !connected();
    $("cal-side").hidden = !connected();
    if (!connected()) renderConnectButtons($("cal-empty-buttons"));
  }

  function renderConnectButtons(box) {
    box.replaceChildren();
    if (!C.providers.length) {
      box.append(el("p", "muted small", "This build has no sign-in for Google or Microsoft calendars."));
      return;
    }
    for (const p of C.providers) {
      const b = el("button", "", p === "microsoft" ? "Connect a Microsoft 365 or Outlook calendar" : "Connect a Google calendar");
      b.type = "button";
      b.onclick = () => connect(p, "");
      box.append(b);
    }
  }

  async function connect(provider, email) {
    toast(`Sign in to ${provider === "microsoft" ? "Microsoft" : "Google"} in the browser to let Pigeonhole read and write your calendars`, "info", { label: "Cancel", run: () => invoke("cancel_sign_in").catch(() => {}) }, 120);
    try {
      C.settings = await invoke("calendar_connect", { provider, email });
      $("toast").hidden = true;
      $("nav-calendar").hidden = false;
      renderCalendarSettings();
      if (isOpen()) {
        renderShell();
        await loadCached();
        render();
      }
      sync();
      toast("Calendar connected", "info");
    } catch (e) {
      if (String(e) !== "cancelled") toast("Could not connect the calendar: " + e);
      else $("toast").hidden = true;
    }
  }

  async function saveSettings() {
    await invoke("save_calendar_settings", { settings: C.settings }).catch((e) => toast("Could not save the calendar settings: " + e));
  }
  function setPref(c, change) {
    const k = keyOf(c);
    C.settings.calendars[k] = { hidden: false, not_busy: false, ...(C.settings.calendars[k] || {}), ...change };
    saveSettings();
  }

  // ---------- sidebar ----------
  function renderMini() {
    const box = $("mini-month");
    const head = el("div", "mini-head");
    const prev = el("button", "icon-btn");
    prev.title = "Previous month";
    prev.append(icon("back"));
    prev.onclick = () => ((miniMonth = new Date(miniMonth.getFullYear(), miniMonth.getMonth() - 1, 1)), renderMini());
    const next = el("button", "icon-btn");
    next.title = "Next month";
    next.append(icon("chevron"));
    next.onclick = () => ((miniMonth = new Date(miniMonth.getFullYear(), miniMonth.getMonth() + 1, 1)), renderMini());
    head.append(prev, el("span", null, fmt(miniMonth, { month: "long", year: "numeric" })), next);
    const grid = el("div", "mini-grid");
    const first = mondayOf(miniMonth);
    for (let i = 0; i < 7; i++) grid.append(el("span", "dow", fmt(addDays(first, i), { weekday: "narrow" })));
    const range = rangeOf();
    for (let i = 0; i < 42; i++) {
      const d = addDays(first, i);
      const b = el("button", null, String(d.getDate()));
      if (d.getMonth() !== miniMonth.getMonth()) b.classList.add("out");
      if (ui.view !== "month" && d >= range[0] && d < range[1]) b.classList.add("in-range");
      if (sameDay(d, today())) b.classList.add("today");
      b.title = fmt(d, { weekday: "long", day: "numeric", month: "long" });
      b.onclick = () => go(d);
      grid.append(b);
    }
    box.replaceChildren(head, grid);
  }

  function renderCalList() {
    const box = $("cal-list");
    box.replaceChildren();
    for (const conn of C.settings?.connections || []) {
      const key = connKey(conn);
      const g = el("div", "cal-group");
      const name = el("div", "cal-group-name");
      name.append(el("strong", null, serviceOf(key)), el("span", null, conn.email));
      g.append(name);
      const mine = C.calendars.filter((c) => c.conn === key);
      if (!mine.length) g.append(el("div", "cal-rule", "Not read yet"));
      for (const c of mine) {
        const p = pref(c);
        const b = el("button", "cal-item");
        b.style.setProperty("--cal", colorOf(c));
        b.setAttribute("role", "checkbox");
        b.setAttribute("aria-checked", String(!p.hidden));
        b.title = (p.hidden ? "Show " : "Hide ") + c.name;
        b.append(el("span", "cal-check"), el("span", "label", c.name));
        const gear = el("span", "cal-gear");
        gear.title = p.rule ? "Which events involve you" : "Only some events of this calendar are yours? Set a rule";
        gear.setAttribute("role", "button");
        gear.append(icon("settings"));
        gear.onclick = (ev) => {
          ev.stopPropagation();
          openRules(c);
        };
        if (c.read_only && !p.rule) b.append(el("span", "ro", "read only"));
        b.append(gear);
        b.onclick = () => {
          setPref(c, { hidden: !p.hidden });
          renderCalList();
          renderMain();
        };
        g.append(b);
        if (p.rule && !p.hidden) {
          const [from, to] = rangeOf();
          const others = C.events.filter((e) => calOf(e) === c && e.s < to && e.e > from && involvement(e) === "others").length;
          const line = el("div", "cal-rule");
          line.append(el("span", null, `Only yours: [${p.rule.letter}]`));
          const hide = (p.rule.others || "hide") === "hide";
          const t = el("button", "link-btn", hide ? `${others} others hidden · show` : "Hide the others");
          t.title = hide ? "Show everyone's events, faded" : "Show only the events that involve you";
          t.onclick = () => {
            setPref(c, { rule: { ...p.rule, others: hide ? "fade" : "hide" } });
            renderCalList();
            renderMain();
          };
          line.append(t);
          g.append(line);
        }
      }
      box.append(g);
    }
    paintSyncState();
  }

  // ---------- main views ----------
  function rangeOf() {
    if (ui.view === "day") return [startOfDay(ui.cursor), addDays(startOfDay(ui.cursor), 1)];
    if (ui.view === "week") return [mondayOf(ui.cursor), addDays(mondayOf(ui.cursor), 7)];
    if (ui.view === "agenda") return [startOfDay(ui.cursor), addDays(startOfDay(ui.cursor), 21)];
    const first = new Date(ui.cursor.getFullYear(), ui.cursor.getMonth(), 1);
    return [mondayOf(first), addDays(mondayOf(first), 42)];
  }

  function renderTitle() {
    const [a0, b] = rangeOf();
    const a = ui.view === "month" ? new Date(ui.cursor.getFullYear(), ui.cursor.getMonth(), 1) : a0;
    const last = addDays(b, -1);
    let t;
    if (ui.view === "day") t = fmt(a, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    else if (ui.view === "month") t = fmt(a, { month: "long", year: "numeric" });
    else if (a.getMonth() === last.getMonth()) t = `${a.getDate()} – ${fmt(last, { day: "numeric", month: "long", year: "numeric" })}`;
    else t = `${fmt(a, { day: "numeric", month: "short" })} – ${fmt(last, { day: "numeric", month: "short", year: "numeric" })}`;
    $("cal-title").textContent = t;
    for (const b of document.querySelectorAll("[data-cal-view]")) {
      b.classList.toggle("active", b.dataset.calView === ui.view);
      b.setAttribute("aria-checked", String(b.dataset.calView === ui.view));
    }
  }

  function render() {
    if (!isOpen() || !connected()) return;
    renderTitle();
    renderMini();
    renderCalList();
    renderMain();
    const [from, to] = rangeOf();
    // A span outside what was read: read it.
    if (C.loaded && (+from < C.loaded[0] || +to > C.loaded[1])) loadCached().then(() => (renderMain(), sync()));
  }

  function renderMain() {
    if (!isOpen()) return;
    closePeek();
    const main = $("cal-main");
    if (ui.view === "month") return renderMonth(main);
    if (ui.view === "agenda") return renderAgenda(main);
    renderGrid(main);
  }

  /// Side-by-side columns for events that overlap.
  function layout(list) {
    const sorted = [...list].sort((a, b) => a.s - b.s || b.e - a.e);
    const out = new Map();
    let cluster = [];
    let clusterEnd = 0;
    const flush = () => {
      const cols = [];
      for (const e of cluster) {
        let i = cols.findIndex((end) => end <= e.s);
        if (i < 0) i = cols.push(0) - 1;
        cols[i] = e.e;
        out.set(e, { col: i });
      }
      for (const e of cluster) out.get(e).cols = cols.length;
      cluster = [];
    };
    for (const e of sorted) {
      if (cluster.length && e.s >= clusterEnd) flush();
      cluster.push(e);
      clusterEnd = Math.max(clusterEnd, +e.e);
    }
    flush();
    return out;
  }

  const workMinutes = () => {
    const [fh, fm] = (C.settings?.work_from || "09:00").split(":").map(Number);
    const [th, tm] = (C.settings?.work_to || "18:00").split(":").map(Number);
    return [fh * 60 + fm, th * 60 + tm];
  };

  function evClass(e, base) {
    const inv = involvement(e);
    return base + (isTentative(e) ? " tentative" : "") + (e.my_response === "declined" ? " declined" : "") + (inv !== "mine" ? " " + inv : "");
  }

  let gridScroll = null;
  function renderGrid(main) {
    const days = ui.view === "day" ? 1 : 7;
    const [from] = rangeOf();
    const dates = Array.from({ length: days }, (_, i) => addDays(from, i));
    main.replaceChildren();
    main.style.setProperty("--days", days);
    main.style.setProperty("--hour", HOUR + "px");
    const list = visible();
    const [workFrom, workTo] = workMinutes();
    const now = new Date();

    const heads = el("div", "tg-heads");
    heads.append(el("div"));
    for (const d of dates) {
      const h = el("div", "tg-head");
      if (sameDay(d, now)) h.classList.add("today");
      if (!(C.settings?.work_days || [1, 2, 3, 4, 5]).includes(isoDay(d))) h.classList.add("weekend");
      h.append(el("span", "dow", fmt(d, { weekday: "short" })), el("span", "num", String(d.getDate())));
      if (days > 1) {
        h.style.cursor = "pointer";
        h.title = "Open this day";
        h.onclick = () => {
          ui.cursor = d;
          setView("day");
        };
      }
      heads.append(h);
    }
    const allday = el("div", "tg-allday");
    allday.append(el("div", "lbl", "all day"));
    for (const d of dates) {
      const cell = el("div", "cell");
      for (const e of onDay(list, d).filter((e) => e.all_day)) {
        const p = el("div", evClass(e, "ev-allday"), e.title);
        p.style.setProperty("--cal", colorOf(calOf(e)));
        p.onclick = (ev) => openPeek(e, ev.currentTarget);
        cell.append(p);
      }
      allday.append(cell);
    }

    const scroll = el("div", "tg-scroll");
    const body = el("div", "tg-body");
    const hours = el("div", "tg-hours");
    for (let h = 0; h < 24; h++) hours.append(el("div", "tg-hour", h ? `${pad(h)}:00` : ""));
    body.append(hours);
    dates.forEach((d) => {
      const col = el("div", "tg-col");
      if (!(C.settings?.work_days || [1, 2, 3, 4, 5]).includes(isoDay(d))) col.classList.add("weekend");
      const offA = el("div", "off");
      offA.style.cssText = `top:0;height:${(workFrom / 60) * HOUR}px`;
      const offB = el("div", "off");
      offB.style.cssText = `top:${(workTo / 60) * HOUR}px;bottom:0`;
      col.append(offA, offB);
      // Events crossing midnight show their part of the day.
      const dayEvents = list.filter((e) => !e.all_day && e.s < addDays(d, 1) && e.e > d);
      const pos = layout(dayEvents);
      for (const e of dayEvents) {
        const p = pos.get(e);
        const c = calOf(e);
        const box = el("div", evClass(e, "ev") + (ui.selected === e ? " selected" : ""));
        box.style.setProperty("--cal", colorOf(c));
        const s = e.s < d ? 0 : minutes(e.s);
        const en = e.e >= addDays(d, 1) ? 24 * 60 : minutes(e.e);
        const top = (s / 60) * HOUR;
        const h = Math.max(18, ((en - s) / 60) * HOUR - 2);
        box.style.top = top + 1 + "px";
        box.style.height = h + "px";
        box.style.left = `calc(${(p.col / p.cols) * 100}% + 2px)`;
        box.style.width = `calc(${100 / p.cols}% - 4px)`;
        const t = el("div", "t");
        if (e.meet_url) t.append(icon("video"));
        if (e.series) t.append(icon("repeat"));
        t.append(el("span", null, e.title));
        box.append(t);
        if (h > 30) box.append(el("div", "h", `${hm(e.s)} – ${hm(e.e)}`));
        if (h > 50 && e.location) box.append(el("div", "h", e.location));
        box.title = `${e.title}\n${hm(e.s)} – ${hm(e.e)} · ${c?.name || ""} (${serviceOf(e.conn)})`;
        const canMove = c && !c.read_only && sameDay(e.s, d) && sameDay(e.s, new Date(+e.e - 1));
        if (canMove) {
          const grip = el("div", "grip");
          box.append(grip);
          grip.addEventListener("pointerdown", (ev) => startDrag(ev, e, box, "resize", dates));
        }
        box.addEventListener("pointerdown", (ev) => {
          if (ev.target.classList.contains("grip")) return;
          startDrag(ev, e, box, canMove ? "move" : "none", dates);
        });
        col.append(box);
      }
      if (sameDay(d, now)) {
        const line = el("div", "now-line");
        line.style.top = (minutes(now) / 60) * HOUR + "px";
        col.append(line);
      }
      col.addEventListener("pointerdown", (ev) => {
        if (ev.target !== col && !ev.target.classList.contains("off")) return;
        startCreate(ev, col, d);
      });
      body.append(col);
    });
    scroll.append(body);
    main.append(heads, allday, scroll);
    scroll.scrollTop = gridScroll ?? Math.max(0, (workFrom / 60 - 1.5) * HOUR);
    scroll.addEventListener("scroll", () => (gridScroll = scroll.scrollTop));
  }

  const snap = (min) => Math.round(min / 15) * 15;
  const yToMin = (col, y) => Math.max(0, Math.min(24 * 60, snap(((y - col.getBoundingClientRect().top) / HOUR) * 60)));

  // Dragging on an empty part of a day: the new event's time.
  function startCreate(ev, col, day) {
    if (ev.button !== 0) return;
    ev.preventDefault();
    closePeek();
    if (!writable().length) return toast("None of your calendars can take new events", "info");
    const a = yToMin(col, ev.clientY);
    const box = el("div", "ev draft");
    box.style.cssText = "left:2px;right:2px";
    col.append(box);
    let b = a + 30;
    const paint = () => {
      const [s, e] = [Math.min(a, b), Math.max(a, b)];
      box.style.top = (s / 60) * HOUR + "px";
      box.style.height = ((e - s) / 60) * HOUR - 2 + "px";
      box.textContent = `${minText(s)} – ${minText(e)}`;
    };
    paint();
    const move = (m) => {
      const y = yToMin(col, m.clientY);
      b = y === a ? a + 30 : y >= a ? Math.max(y, a + 15) : y;
      paint();
    };
    const up = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      const [s, e] = [Math.min(a, b), Math.max(a, b)];
      openEditor(null, { s: new Date(+day + s * 60000), e: new Date(+day + e * 60000) }, () => box.remove());
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  }

  // Moving or stretching an event; a simple click opens its details.
  function startDrag(ev, e, box, mode, dates) {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    const x0 = ev.clientX;
    const y0 = ev.clientY;
    const cols = [...document.querySelectorAll("#cal-main .tg-col")];
    let moved = false;
    let to = null;
    const move = (m) => {
      if (mode === "none") return;
      if (!moved && Math.hypot(m.clientX - x0, m.clientY - y0) < 5) return;
      moved = true;
      box.classList.add("dragging");
      closePeek();
      const dy = snap(((m.clientY - y0) / HOUR) * 60);
      if (mode === "resize") {
        const end = new Date(Math.max(+e.s + 15 * 60000, +e.e + dy * 60000));
        to = { s: e.s, e: end };
        box.style.height = ((end - e.s) / 3600000) * HOUR - 2 + "px";
      } else {
        const ci = Math.max(
          0,
          cols.findIndex((c) => {
            const r = c.getBoundingClientRect();
            return m.clientX >= r.left && m.clientX < r.right;
          }),
        );
        const dayShift = Math.round((dates[ci] - startOfDay(e.s)) / DAY);
        const start = new Date(+addDays(e.s, dayShift) + dy * 60000);
        to = { s: start, e: new Date(+start + (e.e - e.s)) };
        const home = dates.findIndex((d) => sameDay(d, e.s));
        const r0 = cols[home < 0 ? 0 : home].getBoundingClientRect();
        const r1 = cols[ci].getBoundingClientRect();
        box.style.transform = `translate(${r1.left - r0.left}px, ${(dy / 60) * HOUR}px)`;
      }
      const h = box.querySelector(".h");
      if (h) h.textContent = `${hm(to.s)} – ${hm(to.e)}`;
    };
    const up = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      if (!moved) return openPeek(e, box);
      if (!to || (+to.s === +e.s && +to.e === +e.e)) return renderMain();
      const before = { s: e.s, e: e.e };
      askSeries(
        e,
        async (scope) => {
          const ok = await moveEvent(e, to, scope);
          if (!ok) return;
          toast(`${mode === "resize" ? "Now ends" : "Moved to"} ${fmt(to.s, { weekday: "short", day: "numeric", month: "short" })}, ${hm(to.s)} – ${hm(to.e)}`, "info", {
            label: "Undo",
            run: () => moveEvent({ ...e, s: to.s, e: to.e }, before, scope),
          });
        },
        renderMain,
      );
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  }

  /// What a saved event keeps when only its times change.
  function inputOf(e, times) {
    return {
      title: e.title,
      all_day: e.all_day,
      start: e.all_day ? dayKey(times.s) : wall(times.s),
      end: e.all_day ? dayKey(times.e) : wall(times.e),
      time_zone: ZONE,
      location: e.location || "",
      notes: null,
      attendees: null,
      meet: "keep",
      link: "",
      repeat: "",
      has_meet: !!e.meet_url,
    };
  }

  async function moveEvent(e, to, scope) {
    const change = { id: e.id, series: e.series || null, scope, shift: scope === "all" ? [secs(to.s) - secs(e.s), secs(to.e) - secs(e.e)] : null };
    // At once on the screen; the service's answer then replaces it.
    const local = C.events.find((x) => x.id === e.id && x.conn === e.conn);
    if (local) Object.assign(local, { s: to.s, e: to.e });
    renderMain();
    try {
      await invoke("calendar_save_event", { conn: e.conn, calendar: e.calendar, change, input: inputOf(e, to) });
      await loadCached();
      renderMain();
      return true;
    } catch (err) {
      await loadCached().catch(() => {});
      renderMain();
      toast("Could not move the event: " + err);
      return false;
    }
  }

  function renderMonth(main) {
    main.replaceChildren();
    const first = new Date(ui.cursor.getFullYear(), ui.cursor.getMonth(), 1);
    const start = mondayOf(first);
    const heads = el("div", "mg-heads");
    for (let i = 0; i < 7; i++) heads.append(el("div", null, fmt(addDays(start, i), { weekday: "short" })));
    const grid = el("div", "mg");
    const list = visible();
    for (let i = 0; i < 42; i++) {
      const d = addDays(start, i);
      const cell = el("div", "mg-day");
      if (d.getMonth() !== first.getMonth()) cell.classList.add("out");
      if (sameDay(d, today())) cell.classList.add("today");
      cell.append(el("span", "n", String(d.getDate())));
      const items = onDay(list, d).sort((a, b) => b.all_day - a.all_day || a.s - b.s);
      for (const e of items.slice(0, 3)) {
        const p = el("div", evClass(e, "mg-pill"));
        p.style.setProperty("--cal", colorOf(calOf(e)));
        p.append(el("span", "dot"));
        if (!e.all_day) p.append(el("span", "h", hm(e.s)));
        p.append(el("span", null, e.title));
        p.onclick = (ev) => {
          ev.stopPropagation();
          openPeek(e, p);
        };
        cell.append(p);
      }
      if (items.length > 3) cell.append(el("span", "mg-more", `${items.length - 3} more`));
      cell.title = "Open this day";
      cell.onclick = () => {
        ui.cursor = d;
        setView("day");
      };
      grid.append(cell);
    }
    main.append(heads, grid);
  }

  function renderAgenda(main) {
    const list = visible();
    const box = el("div", "ag");
    const [a] = rangeOf();
    for (let i = 0; i < 21; i++) {
      const d = addDays(a, i);
      const items = onDay(list, d).sort((x, y) => y.all_day - x.all_day || x.s - y.s);
      if (!items.length) continue;
      const row = el("div", "ag-day");
      const isToday = sameDay(d, today());
      const date = el("div", "ag-date" + (isToday ? " today" : ""), fmt(d, { weekday: "long" }));
      date.append(el("span", "muted", fmt(d, { day: "numeric", month: "long" }) + (isToday ? " · today" : "")));
      const evs = el("div", "ag-list");
      for (const e of items) {
        const r = el("div", evClass(e, "ag-ev"));
        r.style.setProperty("--cal", colorOf(calOf(e)));
        const info = el("div");
        info.append(el("div", null, e.title));
        if (e.location) info.append(el("div", "where", e.location));
        r.append(el("span", "h", e.all_day ? "All day" : `${hm(e.s)} – ${hm(e.e)}`), el("span", "dot"), info);
        if (e.meet_url) {
          const j = el("button", "join", "Join");
          j.onclick = (ev) => {
            ev.stopPropagation();
            openUrl(e.meet_url);
          };
          r.append(j);
        } else r.append(el("span"));
        r.onclick = () => openPeek(e, r);
        evs.append(r);
      }
      row.append(date, evs);
      box.append(row);
    }
    if (!box.children.length) box.append(el("p", "muted cal-none", "Nothing in the next three weeks."));
    main.replaceChildren(box);
  }

  const openUrl = (url) => invoke("open_url", { url }).catch((e) => toast("Could not open the link: " + e));
  const meetName = (e) => ({ teams: "Teams", meet: "Meet", zoom: "Zoom", webex: "Webex" })[e.meet_kind] || "meeting";

  // ---------- details ----------
  function whenText(e) {
    const day = (d) => fmt(d, { weekday: "long", day: "numeric", month: "long" });
    if (e.all_day) {
      const last = addDays(e.e, -1);
      return sameDay(e.s, last) ? day(e.s) + " · all day" : `${day(e.s)} – ${day(last)}`;
    }
    if (sameDay(e.s, new Date(+e.e - 1))) return `${day(e.s)} · ${hm(e.s)} – ${hm(e.e)}`;
    return `${day(e.s)}, ${hm(e.s)} – ${day(e.e)}, ${hm(e.e)}`;
  }
  const RESPONSE = { accepted: "accepted", tentative: "maybe", declined: "declined", "": "has not answered" };

  function openPeek(e, anchor) {
    const c = calOf(e);
    ui.selected = e;
    document.querySelectorAll("#cal-main .selected").forEach((x) => x.classList.remove("selected"));
    if (anchor.classList.contains("ev")) anchor.classList.add("selected");
    const p = $("cal-peek");
    p.style.setProperty("--cal", colorOf(c));
    p.replaceChildren();
    const top = el("div", "pk-top");
    const x = el("button", "icon-btn");
    x.title = "Close (Esc)";
    x.append(icon("close"));
    x.onclick = closePeek;
    top.append(el("span", "sq"), el("h3", null, e.title + (isTentative(e) ? " (tentative)" : "")), x);
    p.append(top);
    const line = (ic, main, sub) => {
      const l = el("div", "pk-line");
      l.append(icon(ic));
      const t = el("div", null, main);
      if (sub) t.append(el("div", "muted", sub));
      l.append(t);
      p.append(l);
      return t;
    };
    line("clock", whenText(e), e.series ? "Repeats" : null);
    line("calendar", c?.name || "", `${serviceOf(e.conn)} · ${addressOf(e.conn)}${c?.read_only ? " · read only" : ""}`);
    const rule = pref(c).rule;
    if (rule) {
      const i = involvement(e);
      const invited = (e.attendees || []).some((a) => a.me) || e.i_organize;
      line(
        "people",
        i === "mine" ? (invited && !new RegExp(rule.mine || "^$").test(e.title) ? "Involves you: you are among the guests" : `Involves you: [${rule.letter}] in the title`) : i === "maybe" ? `You may be needed: [${rule.letter.toLowerCase()}] in the title` : `Not yours: no [${rule.letter}] in the title`,
        i === "maybe" ? "Counts as busy when you offer times, unless you turn it off" : i === "others" ? "Never counts when you offer times" : null,
      );
    }
    if (e.location) line("place", e.location);
    const people = (e.attendees || []).filter((a) => !a.me);
    if (people.length) {
      const l = el("div", "pk-line");
      l.append(icon("people"));
      const g = el("div", "pk-guests");
      g.append(el("div", null, `You and ${people.length} guest${people.length === 1 ? "" : "s"}`));
      for (const a of people.slice(0, 12)) {
        const r = el("div");
        r.append(document.createTextNode((a.name || a.email) + " "), el("span", "rsvp " + (a.response === "accepted" ? "yes" : ""), a.organizer ? "organizer" : RESPONSE[a.response] || ""));
        r.title = a.email;
        g.append(r);
      }
      if (people.length > 12) g.append(el("div", "muted", `and ${people.length - 12} more`));
      l.append(g);
      p.append(l);
    } else if (e.organizer && !e.i_organize) line("people", "Organizer: " + (e.organizer_name || e.organizer));
    if (e.notes) {
      const t = line("note", "");
      t.className = "pk-notes";
      t.textContent = e.notes.length > 600 ? e.notes.slice(0, 600) + "…" : e.notes;
    }
    if (e.meet_url) {
      const j = el("div", "pk-join");
      const b = el("button", "primary");
      b.append(icon("video"), document.createTextNode(`Join ${meetName(e)}`));
      b.onclick = () => openUrl(e.meet_url);
      const cp = el("button", "icon-btn");
      cp.title = "Copy the link";
      cp.append(icon("link"));
      cp.onclick = () => navigator.clipboard.writeText(e.meet_url).then(() => toast("Link copied", "info"));
      j.append(b, cp);
      p.append(j);
    }
    // An invitation: my answer goes to the organizer through the calendar's service.
    if (!e.i_organize && (e.attendees || []).some((a) => a.me)) {
      const r = el("div", "pk-rsvp");
      r.append(el("span", "muted", "Going?"));
      for (const [v, label] of [["accepted", "Yes"], ["tentative", "Maybe"], ["declined", "No"]]) {
        const b = el("button", e.my_response === v ? "chosen" : "", label);
        b.setAttribute("aria-pressed", String(e.my_response === v));
        b.onclick = () => respond(e, v, b);
        r.append(b);
      }
      p.append(r);
    }
    const acts = el("div", "pk-actions");
    if (c && !c.read_only) {
      const ed = el("button", null, "Edit");
      ed.onclick = () => openEditor(e);
      acts.append(ed);
    }
    const emails = people.map((a) => a.email).filter(Boolean);
    if (emails.length) {
      const mail = el("button", null, "Email the guests");
      mail.onclick = () => {
        closePeek();
        openComposer({ to: emails.join(", "), subject: e.title, body: signatureBlock() });
      };
      acts.append(mail);
    }
    acts.append(el("div", "spacer"));
    if (e.web_link) {
      const w = el("button", "icon-btn");
      w.title = `Open in ${serviceOf(e.conn) === "Google" ? "Google Calendar" : "Outlook"}`;
      w.append(icon("forward"));
      w.onclick = () => openUrl(e.web_link);
      acts.append(w);
    }
    if (c && !c.read_only) {
      const del = el("button", "danger-link", "Delete");
      del.onclick = () => deleteEvent(e);
      acts.append(del);
    }
    p.append(acts);
    p.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = 340;
    let left = r.right + 10;
    if (left + w > innerWidth - 10) left = Math.max(10, r.left - w - 10);
    p.style.left = left + "px";
    p.style.top = Math.min(Math.max(10, r.top), innerHeight - p.offsetHeight - 10) + "px";
  }

  function closePeek() {
    const p = $("cal-peek");
    if (!p) return;
    const was = !p.hidden;
    p.hidden = true;
    ui.selected = null;
    if (was && C.stale) {
      C.stale = false;
      setTimeout(renderMain);
    }
    document.querySelectorAll("#cal-main .selected").forEach((x) => x.classList.remove("selected"));
  }
  document.addEventListener("pointerdown", (ev) => {
    const p = $("cal-peek");
    if (!p.hidden && !p.contains(ev.target) && !ev.target.closest(".ev, .ev-allday, .mg-pill, .ag-ev")) closePeek();
  });

  async function respond(e, response, button) {
    button.disabled = true;
    try {
      await invoke("calendar_respond", { conn: e.conn, calendar: e.calendar, id: e.id, response });
      await loadCached();
      renderMain();
      toast({ accepted: "Accepted", tentative: "Answered “maybe”", declined: "Declined" }[response] + " — the organizer has been told", "info");
    } catch (err) {
      button.disabled = false;
      toast("Could not send the answer: " + err);
    }
  }

  function deleteEvent(e) {
    askSeries(
      e,
      async (scope) => {
        closePeek();
        const id = scope === "all" && e.series ? e.series : e.id;
        try {
          await invoke("calendar_delete_event", { conn: e.conn, calendar: e.calendar, id });
          await loadCached();
          renderMain();
          toast(`Deleted “${e.title}”${scope === "all" && e.series ? " and the rest of the series" : ""}`, "info");
        } catch (err) {
          toast("Could not delete the event: " + err);
        }
      },
      null,
      "Delete a repeating event",
      "This event repeats. Delete only this one, or every event of the series?",
    );
  }

  // ---------- which events of a series ----------
  function askSeries(e, then, cancel, title = "Change a repeating event", text = "This event repeats. Change only this one, or every event of the series?") {
    if (!e.series) return then("one");
    const box = $("cal-series");
    $("cal-series-q").textContent = title;
    $("cal-series-text").textContent = text;
    box.hidden = false;
    const done = (scope) => {
      box.hidden = true;
      $("cal-series-one").onclick = $("cal-series-all").onclick = $("cal-series-cancel").onclick = null;
      scope ? then(scope) : cancel?.();
    };
    $("cal-series-one").onclick = () => done("one");
    $("cal-series-all").onclick = () => done("all");
    $("cal-series-cancel").onclick = () => done(null);
    $("cal-series-one").focus();
  }

  // ---------- editor ----------
  let editing = null; // the event changed, null for a new one
  let editingDone = null;
  let invite = null; // a new event from an invitation: { uid, organizer }
  const draft = { cal: "", meet: "none", guests: [], link: "" };
  const calByKey = (k) => C.calendars.find((c) => keyOf(c) === k);
  const defaultCal = () => {
    const k = local.get("cal-default") || C.settings?.default_calendar;
    const c = calByKey(k);
    return c && !c.read_only ? c : writable().find((c) => c.primary) || writable()[0];
  };

  /// `e` an event to change; else a new one with `times` ({ s, e }) and `values`.
  function openEditor(e, times, onClose, values = {}) {
    closePeek();
    if (!e && !writable().length) return toast("None of your calendars can take new events", "info");
    editing = e;
    editingDone = onClose || null;
    invite = values.invite || null;
    const c = e ? calOf(e) : defaultCal();
    const src = e || { title: "", location: "", notes: "", attendees: [], all_day: false, ...times, ...values };
    draft.cal = keyOf(c);
    draft.guests = (src.attendees || []).filter((a) => !a.me).map((a) => ({ name: a.name, email: a.email }));
    draft.link = src.meet_url || "";
    const own = src.meet_url && ((c.meet === "teams" && src.meet_kind === "teams") || (c.meet === "meet" && src.meet_kind === "meet"));
    draft.meet = !src.meet_url ? "none" : own ? "auto" : "link";
    draft.orig = { notes: src.notes || "", guests: JSON.stringify(draft.guests), link: draft.link, meet: draft.meet, cal: draft.cal, title: src.title, location: src.location || "" };
    $("ev-heading").textContent = e ? "Edit event" : invite ? "Add the invitation" : "New event";
    $("ev-title").value = src.title || "";
    $("ev-date").value = dayKey(src.s);
    $("ev-start").value = hm(src.s);
    $("ev-end").value = src.all_day ? hm(src.s) : hm(src.e);
    $("ev-date-end").value = dayKey(src.all_day ? addDays(src.e, -1) : src.e);
    $("ev-allday").checked = !!src.all_day;
    $("ev-repeat").value = e?.series ? "series" : "";
    $("ev-repeat").disabled = !!e;
    $("ev-repeat").title = e ? "How an event repeats is set when it is created; change the series on the calendar's own page" : "";
    $("ev-where").value = src.location || "";
    $("ev-link").value = draft.meet === "link" ? draft.link : "";
    $("ev-notes").value = src.notes || "";
    $("ev-delete").hidden = !e;
    $("ev-invite-note").hidden = !invite;
    renderCalPick();
    renderMeet();
    renderGuests();
    paintAllDay();
    checkConflict();
    tagHint();
    $("cal-editor").hidden = false;
    $("ev-title").focus();
  }
  function closeEditor() {
    $("cal-editor").hidden = true;
    if (C.stale) setTimeout(() => ((C.stale = false), renderMain()));
    $("ev-suggest").hidden = true;
    editingDone?.();
    editingDone = null;
  }

  /// In a calendar with a rule, a title without my letter makes the event someone else's.
  function tagHint() {
    const c = calByKey(draft.cal);
    const rule = pref(c).rule;
    const hint = $("ev-tag-hint");
    if (!rule) return (hint.hidden = true);
    const i = involvement({ title: $("ev-title").value, attendees: [], i_organize: false }, rule);
    hint.hidden = i === "mine";
    if (i === "mine") return;
    hint.replaceChildren(el("span", null, i === "maybe" ? `Marked as possible ([${rule.letter.toLowerCase()}]). ` : `Without [${rule.letter}] in the title this event is not yours in ${c.name}. `));
    const b = el("button", "link-btn", `Add [${rule.letter}]`);
    b.type = "button";
    b.onclick = () => {
      const v = $("ev-title").value;
      const L = rule.letter.toUpperCase();
      $("ev-title").value = /^\[[A-Za-z]+\]/.test(v) ? v.replace(/^\[([A-Za-z]+)\]/, (_, l) => `[${l.replace(rule.letter.toLowerCase(), "")}${L}]`) : `[${L}] ${v}`;
      tagHint();
      $("ev-title").focus();
    };
    hint.append(b);
  }

  function renderCalPick() {
    const box = $("ev-cal-pick");
    box.replaceChildren();
    // An event of a series stays in its calendar.
    const locked = editing?.series;
    for (const c of C.calendars) {
      if (c.read_only || pref(c).hidden) continue;
      const b = el("button", "cal-opt");
      b.type = "button";
      b.style.setProperty("--cal", colorOf(c));
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(keyOf(c) === draft.cal));
      b.append(el("span", "dot"), el("span", null, c.name), el("span", "acc", serviceOf(c.conn)));
      b.title = addressOf(c.conn);
      if (locked && keyOf(c) !== draft.cal) {
        b.disabled = true;
        b.title = "A repeating event stays in its calendar";
      } else
        b.onclick = () => {
          draft.cal = keyOf(c);
          if (draft.meet === "auto" && !c.meet) draft.meet = "none";
          renderCalPick();
          renderMeet();
          renderGuests();
          tagHint();
        };
      box.append(b);
    }
  }

  function renderMeet() {
    const c = calByKey(draft.cal);
    $("meet-auto").textContent = meetLong(c);
    $("meet-auto").hidden = !c?.meet;
    for (const b of document.querySelectorAll("[data-meet]")) {
      b.classList.toggle("active", b.dataset.meet === draft.meet);
      b.setAttribute("aria-checked", String(b.dataset.meet === draft.meet));
    }
    $("ev-link").hidden = draft.meet !== "link";
    $("meet-hint").textContent =
      draft.meet === "auto"
        ? draft.orig.meet === "auto" && draft.cal === draft.orig.cal
          ? `The ${meetShort(c)} link stays the same for the guests.`
          : `${serviceOf(c.conn)} creates the ${meetShort(c)} link when you save; guests find it in the invitation.`
        : draft.meet === "link"
          ? "The link goes in the place of the event and on the Join button."
          : "";
    $("meet-hint").hidden = !$("meet-hint").textContent;
  }

  function renderGuests() {
    const box = $("ev-guest-box");
    for (const c of box.querySelectorAll(".chip")) c.remove();
    for (const g of draft.guests) {
      const chip = el("span", "chip");
      chip.append(el("span", null, g.name || g.email));
      chip.title = g.email;
      const x = el("button", "chip-x", "×");
      x.type = "button";
      x.title = "Remove " + (g.name || g.email);
      x.onclick = () => {
        draft.guests = draft.guests.filter((y) => y !== g);
        renderGuests();
      };
      chip.append(x);
      box.insertBefore(chip, $("ev-guest"));
    }
    const c = calByKey(draft.cal);
    $("guest-hint").textContent = draft.guests.length
      ? `${serviceOf(c.conn)} sends the invitation to ${draft.guests.length === 1 ? draft.guests[0].name || draft.guests[0].email : draft.guests.length + " people"} when you save.`
      : "Guests get the invitation from the calendar's own service.";
  }

  function guestSuggestions() {
    const q = $("ev-guest").value.trim().toLowerCase();
    const box = $("ev-suggest");
    box.replaceChildren();
    const taken = new Set(draft.guests.map((g) => g.email.toLowerCase()));
    const pool = typeof addressPool === "function" ? addressPool() : [];
    const hits = q.length < 2 ? [] : pool.filter((p) => !taken.has(p.email.toLowerCase()) && (p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q))).slice(0, 6);
    hits.forEach((p, i) => {
      const b = el("button", i === 0 ? "on" : "");
      b.type = "button";
      b.append(el("span", null, p.name || p.email), el("span", "muted", p.name ? p.email : ""));
      b.addEventListener("mousedown", (ev) => ev.preventDefault());
      b.onclick = () => pickGuest(p);
      box.append(b);
    });
    box.hidden = !hits.length;
  }
  function pickGuest(p) {
    draft.guests.push({ name: p.name || "", email: p.email });
    $("ev-guest").value = "";
    $("ev-suggest").hidden = true;
    renderGuests();
    $("ev-guest").focus();
  }
  /// Addresses typed by hand become guests as they are.
  function typedGuests() {
    const v = $("ev-guest").value.trim();
    if (!v) return true;
    const parts = v.split(/[,;\s]+/).filter(Boolean);
    if (!parts.every((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x))) return false;
    for (const x of parts) pickGuest({ name: "", email: x });
    return true;
  }

  function paintAllDay() {
    const all = $("ev-allday").checked;
    $("ev-start").hidden = $("ev-end").hidden = all;
    $("ev-date-end").hidden = !all;
  }

  function formTimes() {
    const day = fromKey($("ev-date").value || dayKey(today()));
    if ($("ev-allday").checked) {
      let last = fromKey($("ev-date-end").value || $("ev-date").value);
      if (last < day) last = day;
      return { s: day, e: addDays(last, 1), all_day: true };
    }
    const s = at(day, $("ev-start").value || "09:00");
    let e = at(day, $("ev-end").value || "10:00");
    // An end before the start is the next day (an event over midnight).
    if (e <= s) e = $("ev-end").value && $("ev-end").value < $("ev-start").value ? addDays(e, 1) : new Date(+s + 30 * 60000);
    return { s, e, all_day: false };
  }

  function checkConflict() {
    const box = $("ev-conflict");
    const t = formTimes();
    if (t.all_day) return (box.hidden = true);
    const hits = visible().filter((x) => !(editing && x.id === editing.id && x.conn === editing.conn) && busyFor(x) && !x.all_day && x.s < t.e && x.e > t.s);
    box.hidden = !hits.length;
    if (hits.length) box.textContent = "Overlaps with " + hits.slice(0, 3).map((h) => `“${h.title}” (${hm(h.s)} – ${hm(h.e)}, ${calOf(h)?.name} · ${serviceOf(h.conn)})`).join(" and ") + (hits.length > 3 ? ` and ${hits.length - 3} more` : "");
  }

  async function saveEditor(ev) {
    ev.preventDefault();
    if (!typedGuests()) {
      $("ev-guest").focus();
      return toast("That guest's address is not complete");
    }
    const t = formTimes();
    const c = calByKey(draft.cal);
    if (!c) return;
    const link = $("ev-link").value.trim();
    if (draft.meet === "link" && link && !/^https?:\/\//i.test(link)) {
      $("ev-link").focus();
      return toast("The meeting link should start with https://");
    }
    const notes = $("ev-notes").value;
    const guestsChanged = JSON.stringify(draft.guests) !== draft.orig.guests;
    const moved = editing && draft.cal !== draft.orig.cal;
    const input = {
      title: $("ev-title").value.trim() || "(No title)",
      all_day: t.all_day,
      start: t.all_day ? dayKey(t.s) : wall(t.s),
      end: t.all_day ? dayKey(t.e) : wall(t.e),
      time_zone: ZONE,
      location: $("ev-where").value.trim(),
      // Only what changed, so the service keeps what it wrote (a Teams invitation, say).
      notes: !editing || moved || notes !== draft.orig.notes ? notes : null,
      attendees: !editing || moved || guestsChanged ? draft.guests : null,
      meet: draft.meet === "link" && link === draft.orig.link && draft.orig.meet === "link" && !moved ? "keep" : draft.meet,
      link: draft.meet === "link" ? link : "",
      repeat: editing ? "" : $("ev-repeat").value,
      ical_uid: invite?.uid || null,
      organizer: invite?.organizer || null,
      has_meet: !!editing && !moved && draft.orig.meet === "auto",
    };
    const where = `${c.name} · ${serviceOf(c.conn)}`;
    const run = async (scope) => {
      $("ev-save").disabled = true;
      try {
        if (!editing || moved) {
          await invoke("calendar_save_event", { conn: c.conn, calendar: c.id, change: {}, input });
          if (moved) await invoke("calendar_delete_event", { conn: editing.conn, calendar: editing.calendar, id: editing.id });
          if (!editing) local.set("cal-default", draft.cal);
        } else {
          const change = { id: editing.id, series: editing.series || null, scope, shift: scope === "all" ? [secs(t.s) - secs(editing.s), secs(t.e) - secs(editing.e)] : null };
          await invoke("calendar_save_event", { conn: c.conn, calendar: c.id, change, input });
        }
        closeEditor();
        await loadCached();
        if (isOpen()) {
          ui.cursor = t.s;
          render();
        }
        toast(moved ? `Moved to ${where}` : `Saved in ${where}${input.meet === "auto" && !input.has_meet ? ` with a ${meetShort(c)} link` : ""}`, "info");
        refreshInvite();
      } catch (err) {
        toast("Could not save the event: " + err);
      } finally {
        $("ev-save").disabled = false;
      }
    };
    if (editing && !moved) askSeries(editing, run);
    else run("one");
  }

  // ---------- which events involve you ----------
  let rulesCal = null;
  let rulesDraft = {};
  function openRules(c) {
    rulesCal = c;
    rulesDraft = structuredClone(pref(c).rule || { letter: "", mine: "", maybe: "", invited: true, others: "hide" });
    $("rules-title").textContent = `Which events of ${c.name} are yours`;
    $("rules-letter").value = rulesDraft.letter;
    $("rules-mine").value = rulesDraft.mine;
    $("rules-maybe").value = rulesDraft.maybe;
    $("rules-invited").checked = rulesDraft.invited;
    for (const r of document.querySelectorAll("[name=rules-others]")) r.checked = r.value === (rulesDraft.others || "hide");
    $("rules-advanced").open = false;
    $("rules-remove").hidden = !pref(c).rule;
    paintRules();
    $("cal-rules").hidden = false;
    $("rules-letter").focus();
    $("rules-letter").select();
  }
  const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  function paintRules() {
    let bad = null;
    for (const [id, src] of [["rules-mine", rulesDraft.mine], ["rules-maybe", rulesDraft.maybe]]) {
      try {
        if (src) new RegExp(src);
        $(id).classList.remove("invalid");
      } catch (_) {
        bad = id;
        $(id).classList.add("invalid");
      }
    }
    $("rules-error").hidden = !bad;
    $("rules-error").textContent = bad ? "This pattern is not valid: fix it, or type your letter again above." : "";
    $("rules-save").disabled = !!bad || !rulesDraft.mine;
    // The calendar's own titles, sorted by what the rule makes of them.
    const from = mondayOf(ui.cursor);
    const list = C.events.filter((e) => calOf(e) === rulesCal && e.s >= from && e.s < addDays(from, 14)).sort((a, b) => a.s - b.s);
    const groups = { mine: [], maybe: [], others: [] };
    for (const e of list) groups[rulesDraft.mine ? involvement(e, rulesDraft) : "mine"].push(e);
    const box = $("rules-preview");
    box.replaceChildren();
    for (const [k, name] of [["mine", "Yours"], ["maybe", "You may be needed"], ["others", "Not yours"]]) {
      const col = el("div", "rp-col " + k);
      col.append(el("div", "rp-head", `${name} · ${groups[k].length}`));
      for (const e of groups[k].slice(0, 30)) {
        const r = el("div", "rp-item");
        r.append(el("span", "rp-day", fmt(e.s, { weekday: "short", day: "numeric" })), el("span", null, e.title));
        r.title = e.title;
        if (k === "mine" && rulesDraft.invited && ((e.attendees || []).some((a) => a.me) || e.i_organize)) r.append(el("span", "rp-why", "guest"));
        col.append(r);
      }
      if (!groups[k].length) col.append(el("div", "rp-none", "None"));
      box.append(col);
    }
  }

  // ---------- toolbar and keys ----------
  function setView(v) {
    ui.view = v;
    local.set("cal-view", v);
    render();
  }
  function go(d) {
    ui.cursor = startOfDay(d);
    miniMonth = new Date(d.getFullYear(), d.getMonth(), 1);
    render();
  }
  function step(n) {
    const c = ui.cursor;
    go(ui.view === "month" ? new Date(c.getFullYear(), c.getMonth() + n, 1) : addDays(c, n * (ui.view === "day" ? 1 : ui.view === "agenda" ? 21 : 7)));
  }
  function newEvent() {
    const s = new Date();
    s.setMinutes(s.getMinutes() < 30 ? 30 : 60, 0, 0);
    const start = ui.view === "day" && !sameDay(ui.cursor, today()) ? at(ui.cursor, C.settings?.work_from || "09:00") : s;
    openEditor(null, { s: start, e: new Date(+start + 3600000) });
  }
  const dialogOpen = () => !$("cal-editor").hidden || !$("cal-rules").hidden || !$("cal-series").hidden;

  // ---------- the composer: when you are free ----------
  const avail = { len: 0, picked: [], counted: null };
  function countedDefault() {
    return new Set(C.calendars.filter((c) => !pref(c).not_busy && (!c.read_only || pref(c).rule)).map(keyOf));
  }
  async function showAvail(on) {
    $("avail").hidden = !on;
    $("compose-form").classList.toggle("with-avail", on);
    $("avail-toggle").setAttribute("aria-pressed", String(on));
    local.set("avail-open", on ? "1" : "");
    if (!on) return;
    if (!C.settings) await loadSettings().catch(() => {});
    if (!connected()) return renderAvailEmpty();
    if (!C.loaded) await loadCached().catch(() => {});
    if (!avail.len) avail.len = C.settings.slot_minutes || 60;
    avail.counted ||= countedDefault();
    $("wh-from").value = C.settings.work_from;
    $("wh-to").value = C.settings.work_to;
    renderAvail();
    if (Date.now() - C.lastSync > 5 * 60 * 1000) sync().then(() => !$("avail").hidden && renderAvail());
  }
  const toggleAvail = () => showAvail($("avail").hidden);

  function renderAvailEmpty() {
    const box = $("avail-days");
    box.replaceChildren(el("p", "muted small", "Connect a Google or Microsoft calendar to see here when you are free."));
    const b = el("div", "settings-buttons");
    renderConnectButtons(b);
    box.append(b);
    $("avail-insert").disabled = true;
  }

  function renderAvailCals() {
    const box = $("avail-cals");
    const maybe = el("label", "toggle");
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = C.settings.count_maybe;
    cb.onchange = () => {
      C.settings.count_maybe = cb.checked;
      saveSettings();
      avail.picked = [];
      renderAvail();
    };
    maybe.append(cb, document.createTextNode("Events where you may be needed count as busy"));
    box.replaceChildren(maybe, el("span", "muted", "Count:"));
    for (const c of C.calendars.filter((c) => !c.read_only || pref(c).rule)) {
      const b = el("button", "cal-opt");
      b.type = "button";
      b.style.setProperty("--cal", colorOf(c));
      b.setAttribute("aria-checked", String(avail.counted.has(keyOf(c))));
      b.append(el("span", "dot"), el("span", null, c.name));
      b.title = `${serviceOf(c.conn)} · ${addressOf(c.conn)}`;
      b.onclick = () => {
        const k = keyOf(c);
        avail.counted.has(k) ? avail.counted.delete(k) : avail.counted.add(k);
        setPref(c, { not_busy: !avail.counted.has(k) });
        avail.picked = [];
        renderAvailCals();
        renderAvail();
      };
      box.append(b);
    }
  }

  const isHolidayCal = (c) => /holiday|#holiday@|feiertage|festivit/i.test(c?.id + " " + c?.name);

  /// The free times of a day: starts every 30 minutes within working hours.
  function freeSlots(day) {
    const [fh, fm] = $("wh-from").value.split(":").map(Number);
    const [th, tm] = $("wh-to").value.split(":").map(Number);
    const from = fh * 60 + fm;
    const to = th * 60 + tm;
    const next = addDays(day, 1);
    const busy = C.events
      .filter((e) => avail.counted.has(keyOf(calOf(e) || {})) && busyFor(e) && !e.all_day && e.s < next && e.e > day)
      .map((e) => [e.s < day ? 0 : minutes(e.s), e.e >= next ? 24 * 60 : minutes(e.e)]);
    const slots = [];
    let s = from;
    const now = new Date();
    if (sameDay(day, now)) s = Math.max(s, Math.ceil((minutes(now) + 30) / 30) * 30);
    for (; s + avail.len <= to; s += 30) {
      const e = s + avail.len;
      if (!busy.some(([a, b]) => a < e && b > s)) slots.push(s);
    }
    return { slots, busy, from, to };
  }

  /// At most five starts per day, spread over it, never overlapping each other.
  function thin(slots) {
    const out = [];
    for (const s of slots) if (!out.length || s >= out.at(-1) + avail.len) out.push(s);
    if (out.length <= 5) return out;
    const stepN = out.length / 5;
    return Array.from({ length: 5 }, (_, i) => out[Math.floor(i * stepN)]);
  }

  function renderAvail() {
    if (!connected()) return renderAvailEmpty();
    for (const b of document.querySelectorAll("[data-len]")) {
      b.classList.toggle("active", +b.dataset.len === avail.len);
      b.setAttribute("aria-checked", String(+b.dataset.len === avail.len));
    }
    const counting = C.calendars.filter((c) => !c.read_only || pref(c).rule).length;
    $("avail-more").textContent = `Working hours ${$("wh-from").value.replace(/^0/, "")}–${$("wh-to").value.replace(/^0/, "")} · ${avail.counted.size === counting ? "all calendars" : avail.counted.size + " of " + counting + " calendars"}`;
    if (!$("avail-settings").hidden) renderAvailCals();
    const box = $("avail-days");
    box.replaceChildren();
    const workDays = C.settings.work_days?.length ? C.settings.work_days : [1, 2, 3, 4, 5];
    let day = today();
    let shown = 0;
    for (let guard = 0; shown < 6 && guard < 30; guard++, day = addDays(day, 1)) {
      if (!workDays.includes(isoDay(day))) continue;
      const off = C.events.find((e) => e.all_day && isHolidayCal(calOf(e)) && e.s <= day && e.e > day);
      const f = off ? null : freeSlots(day);
      // Today only when some time is still free.
      if (sameDay(day, today()) && (!f || !f.slots.length)) continue;
      shown++;
      const d = el("div", "ad");
      const name = el("div", "ad-name");
      name.append(el("span", null, sameDay(day, today()) ? "Today" : fmt(day, { weekday: "short", day: "numeric", month: "short" })));
      if (off) {
        name.append(el("span", "muted", off.title));
        d.append(name, el("div", "ad-none", "Holiday: no times offered"));
        box.append(d);
        continue;
      }
      if (!f.slots.length) name.append(el("span", "muted", "busy"));
      const bar = el("div", "ad-bar");
      bar.title = "Busy parts of the working day";
      for (const [a, b] of f.busy) {
        const s = Math.max(a, f.from);
        const e = Math.min(b, f.to);
        if (e <= s) continue;
        const span = el("span");
        span.style.left = ((s - f.from) / (f.to - f.from)) * 100 + "%";
        span.style.width = ((e - s) / (f.to - f.from)) * 100 + "%";
        bar.append(span);
      }
      const slots = el("div", "ad-slots");
      const pick = thin(f.slots);
      for (const s of pick) {
        const key = dayKey(day) + " " + s;
        const b = el("button", "slot", `${minText(s)}–${minText(s + avail.len)}`);
        b.type = "button";
        b.setAttribute("aria-pressed", String(avail.picked.includes(key)));
        b.onclick = () => {
          avail.picked = avail.picked.includes(key) ? avail.picked.filter((k) => k !== key) : [...avail.picked, key];
          renderAvail();
        };
        slots.append(b);
      }
      if (!pick.length) slots.append(el("span", "ad-none", "No free time this day"));
      d.append(name, bar, slots);
      box.append(d);
    }
    const n = avail.picked.length;
    $("avail-insert").disabled = !n;
    $("avail-insert").textContent = n ? `Put ${n} time${n === 1 ? "" : "s"} in the email` : "Choose times to offer";
    $("avail-hold").disabled = !defaultCal();
  }

  async function insertAvail() {
    const picked = [...avail.picked].sort();
    const lines = picked.map((k) => {
      const [d, m] = k.split(" ");
      return `• ${fmt(fromKey(d), { weekday: "long", day: "numeric", month: "long" })}, ${minText(+m)}–${minText(+m + avail.len)}`;
    });
    const text = `I'm free at these times (${zoneName()} time):\n${lines.join("\n")}\n\nLet me know which one works for you.\n`;
    if (compose.rich) {
      restoreRich();
      document.execCommand("insertText", false, text);
    } else {
      const b = $("compose-body");
      const before = b.value.slice(0, b.selectionStart ?? b.value.length);
      insertText(b, (before && !before.endsWith("\n") ? "\n\n" : "") + text);
    }
    const hold = $("avail-hold").checked;
    avail.picked = [];
    renderAvail();
    if (!hold) return toast(`${picked.length} time${picked.length === 1 ? "" : "s"} put in the email`, "info");
    const c = defaultCal();
    const subject = $("compose-subject").value.trim() || "meeting";
    let held = 0;
    for (const k of picked) {
      const [d, m] = k.split(" ");
      const s = new Date(+fromKey(d) + +m * 60000);
      const input = { ...inputOf({ title: `Held: ${subject}`, all_day: false, location: "" }, { s, e: new Date(+s + avail.len * 60000) }), meet: "none", notes: "Held while waiting for an answer: delete the other times once one is chosen." };
      try {
        await invoke("calendar_save_event", { conn: c.conn, calendar: c.id, change: {}, input });
        held++;
      } catch (err) {
        toast("Could not hold the time: " + err);
        break;
      }
    }
    await loadCached().catch(() => {});
    renderAvail();
    if (held) toast(`${picked.length} times offered and ${held} held in ${c.name} · ${serviceOf(c.conn)}`, "info");
  }

  // ---------- invitations in the reader ----------
  let readerInvite = null;
  /// Shows, under an invitation, whether it is already in a connected calendar.
  async function showInvite(inv) {
    readerInvite = inv;
    const box = $("invite-cal");
    box.hidden = true;
    box.replaceChildren();
    if (!inv || !inv.uid || inv.method === "REPLY") return;
    if (!C.settings) await loadSettings().catch(() => {});
    if (!connected() || readerInvite !== inv) return;
    const found = await invoke("calendar_by_uid", { uid: inv.uid }).catch(() => []);
    if (readerInvite !== inv) return;
    inv.inCalendar = found.map(norm);
    paintInvite(inv);
  }
  function paintInvite(inv) {
    const box = $("invite-cal");
    box.replaceChildren();
    const ev = inv.inCalendar?.[0];
    if (ev) {
      if (!C.calendars.length) loadCached().catch(() => {});
      const c = calOf(ev);
      box.append(el("span", "muted small", `In your calendar${c ? ": " + c.name + " · " + serviceOf(ev.conn) : ""}`));
      const open = el("button", "link-btn", "Show in the calendar");
      open.type = "button";
      open.onclick = () => showEvent(ev);
      box.append(open);
    }
    box.hidden = !ev;
    $("invite-add").textContent = ev ? "Open in the system calendar" : "Add to calendar";
  }
  function refreshInvite() {
    if (readerInvite && !$("reader-invite").hidden) showInvite(readerInvite);
  }

  /// The invitation's details, for a new event.
  function inviteValues(inv) {
    const t = (x) => {
      if (!x?.date) return null;
      const [y, m, d] = x.date.split("-").map(Number);
      if (!x.time) return { d: new Date(y, m - 1, d), all: true };
      const [hh, mm] = x.time.split(":").map(Number);
      return { d: x.utc ? new Date(Date.UTC(y, m - 1, d, hh, mm)) : new Date(y, m - 1, d, hh, mm), all: false };
    };
    const s = t(inv.start);
    if (!s) return null;
    const e = t(inv.end) || { d: s.all ? addDays(s.d, 1) : new Date(+s.d + 3600000) };
    return {
      title: inv.summary || "Calendar event",
      location: inv.location || "",
      all_day: s.all,
      s: s.d,
      e: e.d,
      invite: { uid: inv.uid, organizer: inv.organizer ? { name: inv.organizer_name || "", email: inv.organizer } : null },
    };
  }

  async function showEvent(ev) {
    if (typeof closeReader === "function") closeReader();
    ui.cursor = startOfDay(ev.s);
    if (ui.view === "agenda" || ui.view === "month") ui.view = "week";
    await openCalendar();
    go(ev.s);
    const box = [...document.querySelectorAll("#cal-main .ev, #cal-main .ev-allday")].find((b) => b.title.startsWith(ev.title) || b.textContent === ev.title);
    const e = C.events.find((x) => x.id === ev.id && x.conn === ev.conn);
    if (e && box) openPeek(e, box);
  }

  // ---------- reminders ----------
  const reminded = new Set(JSON.parse(local.get("cal-reminded") || "[]"));
  function checkReminders() {
    if (!connected() || !C.events.length) return;
    const lead = (C.settings.reminder_minutes ?? 10) * 60000;
    if (!lead) return;
    const now = Date.now();
    for (const e of C.events) {
      if (e.all_day || e.my_response === "declined" || involvement(e) !== "mine" || pref(calOf(e)).hidden) continue;
      const until = +e.s - now;
      if (until > lead || until < -60000) continue;
      const k = `${e.conn}|${e.id}|${e.start}`;
      if (reminded.has(k)) continue;
      reminded.add(k);
      const mins = Math.max(0, Math.round(until / 60000));
      invoke("notify", {
        title: e.title,
        body: `${mins ? `In ${mins} minute${mins === 1 ? "" : "s"}` : "Now"}, ${hm(e.s)} – ${hm(e.e)}${e.location ? " · " + e.location : ""}${e.meet_url ? " · " + meetName(e) : ""}`,
        target: JSON.stringify({ calendar: { conn: e.conn, id: e.id } }),
      }).catch(() => {});
    }
    // Only what may still come is remembered.
    const keep = [...reminded].filter((k) => +k.split("|").pop() * 1000 > now - DAY);
    local.set("cal-reminded", JSON.stringify(keep));
  }
  listen("notification-clicked", (ev) => {
    let t;
    try {
      t = JSON.parse(ev.payload)?.calendar;
    } catch (_) {}
    if (!t) return;
    const e = C.events.find((x) => x.id === t.id && x.conn === t.conn);
    if (e) showEvent(e);
    else openCalendar();
  });

  // ---------- settings: the Calendar tab ----------
  async function renderCalendarSettings() {
    if (!C.settings) await loadSettings().catch(() => {});
    if (!C.settings) return;
    const box = $("cal-conns");
    box.replaceChildren();
    for (const conn of C.settings.connections) {
      const key = connKey(conn);
      const row = el("div", "cal-conn");
      row.append(el("strong", null, serviceOf(key)), el("span", "muted", conn.email));
      const rm = el("button", "", "Remove");
      rm.type = "button";
      rm.title = "Pigeonhole stops reading this calendar account and forgets its sign-in; nothing is deleted from the calendar";
      rm.onclick = async () => {
        if (!confirm(`Remove the calendars of ${conn.email} from Pigeonhole? Nothing is deleted from the calendar itself.`)) return;
        C.settings = await invoke("calendar_disconnect", { conn: key }).catch((e) => (toast("Could not remove it: " + e), C.settings));
        await loadCached().catch(() => {});
        renderCalendarSettings();
        if (isOpen()) (renderShell(), render());
      };
      row.append(el("span", "spacer"), rm);
      box.append(row);
    }
    if (!C.settings.connections.length) box.append(el("p", "muted small", "No calendar connected yet."));
    renderConnectButtons($("cal-connect-buttons"));
    $("cal-set-from").value = C.settings.work_from;
    $("cal-set-to").value = C.settings.work_to;
    $("cal-set-remind").value = String(C.settings.reminder_minutes);
    $("cal-set-maybe").checked = C.settings.count_maybe;
    const days = $("cal-set-days");
    days.replaceChildren();
    const monday = mondayOf(today());
    for (let i = 1; i <= 7; i++) {
      const l = el("label", "toggle");
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = C.settings.work_days.includes(i);
      cb.onchange = () => {
        C.settings.work_days = cb.checked ? [...C.settings.work_days, i].sort() : C.settings.work_days.filter((d) => d !== i);
        saveSettings();
      };
      l.append(cb, document.createTextNode(fmt(addDays(monday, i - 1), { weekday: "short" })));
      days.append(l);
    }
  }
  for (const [id, field] of [["cal-set-from", "work_from"], ["cal-set-to", "work_to"]])
    $(id).addEventListener("change", () => {
      if (!$(id).value) return;
      C.settings[field] = $(id).value;
      saveSettings();
      if (isOpen()) renderMain();
    });
  $("cal-set-remind").addEventListener("change", () => {
    C.settings.reminder_minutes = +$("cal-set-remind").value;
    saveSettings();
  });
  $("cal-set-maybe").addEventListener("change", () => {
    C.settings.count_maybe = $("cal-set-maybe").checked;
    saveSettings();
  });
  document.querySelector('.tabs .tab[data-tab="calendar"]').addEventListener("click", renderCalendarSettings);

  // ---------- wiring ----------
  $("nav-calendar").addEventListener("click", openCalendar);
  // Anything else in the sidebar goes back to the mail.
  for (const id of ["nav-board", "nav-all", "folder-list", "task-list"]) $(id).addEventListener("click", closeCalendar, true);
  for (const b of document.querySelectorAll("[data-cal-view]")) b.onclick = () => setView(b.dataset.calView);
  $("cal-prev").onclick = () => step(-1);
  $("cal-next").onclick = () => step(1);
  $("cal-today").onclick = () => {
    gridScroll = null;
    go(today());
  };
  $("cal-new").onclick = newEvent;
  $("cal-refresh").onclick = () => sync();

  $("ev-title").addEventListener("input", tagHint);
  for (const b of document.querySelectorAll("[data-meet]"))
    b.onclick = () => {
      draft.meet = b.dataset.meet;
      renderMeet();
      if (draft.meet === "link") $("ev-link").focus();
    };
  $("ev-guest").addEventListener("input", guestSuggestions);
  $("ev-guest").addEventListener("blur", () => setTimeout(() => ($("ev-suggest").hidden = true), 150));
  $("ev-guest").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === "," || ev.key === ";") {
      ev.preventDefault();
      const first = !$("ev-suggest").hidden && $("ev-suggest").querySelector("button");
      if (first) first.click();
      else if (!typedGuests()) toast("That guest's address is not complete");
    } else if (ev.key === "Backspace" && !$("ev-guest").value && draft.guests.length) {
      draft.guests.pop();
      renderGuests();
    }
  });
  $("ev-allday").onchange = () => {
    paintAllDay();
    checkConflict();
  };
  for (const id of ["ev-date", "ev-end", "ev-date-end"]) $(id).addEventListener("change", checkConflict);
  let lastStart = null;
  $("ev-start").addEventListener("focus", () => (lastStart = $("ev-start").value));
  $("ev-start").addEventListener("change", () => {
    // Moving the start keeps the length, as in every calendar.
    if (lastStart && $("ev-end").value) {
      const len = at(today(), $("ev-end").value) - at(today(), lastStart);
      if (len > 0) $("ev-end").value = hm(new Date(+at(today(), $("ev-start").value) + len));
    }
    lastStart = $("ev-start").value;
    checkConflict();
  });
  $("ev-form").addEventListener("submit", saveEditor);
  $("ev-close").onclick = $("ev-cancel").onclick = closeEditor;
  $("ev-delete").onclick = () => {
    const e = editing;
    closeEditor();
    deleteEvent(e);
  };

  $("rules-letter").addEventListener("input", () => {
    const l = $("rules-letter").value.trim();
    if (!l) return paintRules();
    rulesDraft.letter = l.toUpperCase();
    // Your letter among others in square brackets: [M], [AM], [LMR]; lowercase for "maybe".
    $("rules-mine").value = rulesDraft.mine = `\\[[A-Za-z]*${escapeRe(l.toUpperCase())}[A-Za-z]*\\]`;
    $("rules-maybe").value = rulesDraft.maybe = l.toUpperCase() === l.toLowerCase() ? "" : `\\[[A-Za-z]*${escapeRe(l.toLowerCase())}[A-Za-z]*\\]`;
    paintRules();
  });
  for (const id of ["rules-mine", "rules-maybe"])
    $(id).addEventListener("input", () => {
      rulesDraft[id === "rules-mine" ? "mine" : "maybe"] = $(id).value;
      paintRules();
    });
  $("rules-invited").onchange = () => ((rulesDraft.invited = $("rules-invited").checked), paintRules());
  for (const r of document.querySelectorAll("[name=rules-others]")) r.onchange = () => (rulesDraft.others = r.value);
  $("rules-cancel").onclick = $("rules-close").onclick = () => ($("cal-rules").hidden = true);
  $("rules-remove").onclick = () => {
    setPref(rulesCal, { rule: null });
    $("cal-rules").hidden = true;
    renderCalList();
    renderMain();
    toast(`${rulesCal.name}: every event is yours again`, "info");
  };
  $("rules-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!rulesDraft.letter) rulesDraft.letter = "?";
    setPref(rulesCal, { rule: structuredClone(rulesDraft) });
    $("cal-rules").hidden = true;
    renderCalList();
    renderMain();
    toast(`${rulesCal.name}: only the events with [${rulesDraft.letter}] are yours`, "info");
  });

  $("avail-toggle").onclick = toggleAvail;
  $("avail-hide").onclick = () => showAvail(false);
  $("avail-more").onclick = () => {
    $("avail-settings").hidden = !$("avail-settings").hidden;
    renderAvail();
  };
  for (const b of document.querySelectorAll("[data-len]"))
    b.onclick = () => {
      avail.len = +b.dataset.len;
      C.settings.slot_minutes = avail.len;
      saveSettings();
      avail.picked = [];
      renderAvail();
    };
  for (const id of ["wh-from", "wh-to"]) $(id).addEventListener("change", () => ((avail.picked = []), renderAvail()));
  $("avail-insert").onclick = insertAvail;

  // The composer opens with the panel as it was left; a new email starts with no times picked.
  new MutationObserver(() => {
    if ($("composer").hidden) return;
    avail.picked = [];
    if (local.get("avail-open") === "1" && $("avail").hidden) showAvail(true);
    else if (!$("avail").hidden) renderAvail();
  }).observe($("composer"), { attributes: true, attributeFilter: ["hidden"] });

  // Invitations: "Add to calendar" puts it in a connected calendar when there is one.
  $("invite-add").addEventListener(
    "click",
    (ev) => {
      if (!connected() || !readerInvite || readerInvite.inCalendar?.length) return;
      const v = inviteValues(readerInvite);
      if (!v) return;
      ev.stopImmediatePropagation();
      (C.calendars.length ? Promise.resolve() : loadCached()).then(() => openEditor(null, { s: v.s, e: v.e }, null, v));
    },
    true,
  );
  // The answer to an invitation already in a calendar goes through that calendar.
  for (const b of document.querySelectorAll("#reader-invite [data-rsvp]"))
    b.addEventListener(
      "click",
      async (ev) => {
        const e = readerInvite?.inCalendar?.[0];
        if (!e || e.i_organize) return;
        ev.stopImmediatePropagation();
        const response = { ACCEPTED: "accepted", TENTATIVE: "tentative", DECLINED: "declined" }[b.dataset.rsvp];
        b.disabled = true;
        try {
          await invoke("calendar_respond", { conn: e.conn, calendar: e.calendar, id: e.id, response });
          for (const x of document.querySelectorAll("#reader-invite [data-rsvp]")) x.classList.toggle("chosen", x === b);
          toast({ accepted: "Accepted", tentative: "Answered “maybe”", declined: "Declined" }[response] + " — the organizer has been told", "info");
          loadCached().catch(() => {});
        } catch (err) {
          toast("Could not send the answer: " + err);
        } finally {
          b.disabled = false;
        }
      },
      true,
    );

  // Keys: the calendar's own while it is shown; Esc closes its sheets first.
  document.addEventListener(
    "keydown",
    (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === "a" && !$("composer").hidden) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return toggleAvail();
      }
      if (ev.key === "Escape") {
        const close = !$("cal-series").hidden
          ? () => $("cal-series-cancel").click()
          : !$("cal-rules").hidden
            ? () => ($("cal-rules").hidden = true)
            : !$("ev-suggest").hidden
              ? () => ($("ev-suggest").hidden = true)
              : !$("cal-editor").hidden
                ? closeEditor
                : !$("cal-peek").hidden
                  ? closePeek
                  : null;
        if (close) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          return close();
        }
      }
      if (!isOpen() || dialogOpen() || !$("composer").hidden || !$("settings").hidden) return;
      const typing = ev.target.closest?.("input, textarea, select, [contenteditable='true']");
      if (typing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const k = ev.key.toLowerCase();
      const run = { t: () => $("cal-today").click(), n: newEvent, arrowleft: () => step(-1), arrowright: () => step(1), d: () => setView("day"), w: () => setView("week"), m: () => setView("month"), a: () => setView("agenda") }[k];
      if (!run && k.length !== 1) return;
      // The board's own keys do nothing here.
      ev.preventDefault();
      ev.stopImmediatePropagation();
      run?.();
    },
    true,
  );

  // ---------- start ----------
  async function start() {
    await loadSettings().catch(() => {});
    if (!connected()) return;
    await loadCached().catch(() => {});
    checkReminders();
    setTimeout(sync, 20000);
  }
  start();
  setInterval(checkReminders, 30000);
  setInterval(() => connected() && sync(), 10 * 60 * 1000);

  window.calendarInvite = showInvite;
})();
