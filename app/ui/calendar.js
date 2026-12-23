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
    writing: 0, // changes on their way to the services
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
  /// Being a guest or the organizer makes an event mine; not for all-day events, which on
  /// a shared calendar are notes (holidays, trips) whose organizer is just whoever typed them.
  const guestOf = (e) => !e.all_day && ((e.attendees || []).some((a) => a.me) || e.i_organize);
  function involvement(e, rule = pref(calOf(e)).rule) {
    if (!rule || isTask(e)) return "mine";
    const test = (src) => {
      try {
        return !!src && new RegExp(src).test(e.title || "");
      } catch (_) {
        return false;
      }
    };
    const invited = guestOf(e);
    if (test(rule.mine) || (rule.invited && invited)) return "mine";
    if (test(rule.maybe)) return "maybe";
    return "others";
  }
  /// Events that stop me being free.
  const busyFor = (e, withMaybe = C.settings?.count_maybe ?? true) => {
    if (e.free || e.my_response === "declined" || isTask(e)) return false;
    const i = involvement(e);
    return i === "mine" || (withMaybe && i === "maybe");
  };
  const visible = (list = C.events) =>
    list.filter((e) => {
      const c = calOf(e);
      if (c && isTask(e)) return true; // a task never hides
      if (!c || pref(c).hidden) return false;
      return !(involvement(e) === "others" && (pref(c).rule?.others || "hide") === "hide");
    });
  // ---------- small tasks: all-day events of one chosen calendar, written as in Jira's checklist ----------
  // "- " to do, "+ " done, "~ " in progress, "x " skipped, "!" after the mark for a
  // mandatory one, "- [waiting] " a status of one's own, _italic_ and **bold** in the text.
  const TASK = /^([-+~x])(!?)\s+(?:\[([^\]]*)\]\s*)?(.*)$/s;
  const STATE = { "-": "To do", "~": "In progress", "+": "Done", x: "Skipped" };
  const taskCal = () => C.calendars.find((c) => keyOf(c) === C.settings?.tasks_calendar && !c.read_only);
  // Never one with guests: moving it would write to them every day.
  const isTask = (e) => !!e.all_day && !e.series && !e.attendees?.length && !!C.settings?.tasks_calendar && `${e.conn}|${e.calendar}` === C.settings.tasks_calendar && TASK.test(e.title || "");
  const taskOf = (e) => {
    const [, mark, must, status, text] = TASK.exec(e.title);
    return { mark, must: !!must, status: (status || "").trim(), text };
  };
  const taskTitle = (t) => `${t.mark}${t.must ? "!" : ""} ${t.status ? `[${t.status}] ` : ""}${t.text}`;
  const taskDone = (e) => "+x".includes(taskOf(e).mark);
  const taskText = (e) => taskOf(e).text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/(^|[^\w])_(.+?)_(?!\w)/g, "$1$2");
  /// The text with its **bold** and _italic_ parts.
  function taskRich(text, box) {
    const re = /\*\*(.+?)\*\*|(?<!\w)_(.+?)_(?!\w)/g;
    let at = 0;
    for (const m of text.matchAll(re)) {
      box.append(text.slice(at, m.index));
      box.append(taskRich(m[1] || m[2], el(m[1] ? "strong" : "em")));
      at = m.index + m[0].length;
    }
    box.append(text.slice(at));
    return box;
  }
  /// What a task says, with its "mandatory" sign and its own status before it.
  function taskWords(e) {
    const t = taskOf(e);
    const x = el("span", "tx");
    if (t.must) {
      const m = el("span", "must", "!");
      m.title = "Mandatory";
      m.setAttribute("aria-label", "Mandatory:");
      x.append(m, " ");
    }
    if (t.status && !taskDone(e)) x.append(el("span", "st", t.status), " ");
    return taskRich(t.text, x);
  }
  /// The day a task is shown on: one not done is already on today, before its event is moved.
  const taskDay = (e) => (!taskDone(e) && e.s < today() ? today() : e.s);
  /// The day a moved task was first planned for, by event: kept with the calendar's
  /// settings, so that the backup holds it. Without one, its (last) day.
  const setPlanned = (id, day) => {
    const all = (C.settings.task_days ||= {});
    if (day) all[id] = day;
    else delete all[id];
  };
  const firstDay = (e) => (C.settings.task_days?.[e.id] ? fromKey(C.settings.task_days[e.id]) : addDays(e.e, -1));
  const taskSince = (e) => {
    const first = firstDay(e);
    if (taskDone(e) || first >= today() || e.s > today()) return "";
    const n = Math.round((today() - first) / DAY);
    return n === 1 ? "waiting 1 day" : `waiting ${n} days`;
  };
  /// Tasks left behind move to today in the calendar itself, so that the phone shows
  /// them too. Only after reading the calendar: one ticked elsewhere stays where it is.
  let lateSaid = "";
  async function moveLateTasks() {
    const cal = taskCal();
    if (!cal || C.errors.some((x) => !x.conn || (x.conn === cal.conn && (!x.calendar || x.calendar === cal.id)))) return;
    if (!$("cal-peek").hidden || dialogOpen() || document.querySelector(".task-new") || document.body.classList.contains("cal-holding")) return; // at the next reading
    const late = C.events.filter((e) => isTask(e) && !taskDone(e) && e.e <= today());
    let moved = 0;
    for (const e of late) {
      if (taskSaves) break; // changed by hand meanwhile: at the next reading
      const t = { s: today(), e: addDays(today(), 1), all_day: true };
      const first = dayKey(firstDay(e));
      try {
        await saveChange(e, t, "one", inputOf(e, t));
        setPlanned(e.id, first);
        moved++;
        lateSaid = "";
      } catch (err) {
        // It still shows on today; the next reading tries again. Said once, not every time.
        const why = saveProblem(err, cal, `move “${taskText(e)}” to today`);
        if (why !== lateSaid && !isOfflineError(err)) toast(why);
        lateSaid = why;
      }
    }
    if (!moved) return;
    // Forget the tasks that are gone.
    for (const id of Object.keys(C.settings.task_days)) if (!C.events.some((e) => e.id === id)) setPlanned(id, null);
    await saveSettings();
    await loadCached().catch(() => {});
    if (isOpen()) renderMain();
  }
  /// Mandatory first, then those waiting longest, done last.
  const taskOrder = (a, b) => taskDone(a) - taskDone(b) || taskOf(b).must - taskOf(a).must || firstDay(a) - firstDay(b);
  /// A day's list: tasks, so that "N more" never hides one, all-day events, then by the hour.
  const dayOrder = (a, b) => isTask(b) - isTask(a) || (isTask(a) ? taskOrder(a, b) : b.all_day - a.all_day || a.s - b.s);
  const onDay = (list, day) => list.filter((e) => (isTask(e) ? sameDay(taskDay(e), day) : e.all_day ? e.s <= day && e.e > day : sameDay(e.s, day)));
  const isTentative = (e) => e.status === "tentative" || e.my_response === "tentative";

  // ---------- loading and reading the services ----------
  async function loadSettings() {
    [C.settings, C.providers] = await Promise.all([invoke("calendar_settings"), invoke("calendar_providers").catch(() => [])]);
    // Up to 3.6.5 these two were kept by the window alone, out of the backup.
    const lane = local.get("cal-layout") === "lane";
    const noWeekends = local.get("cal-weekends") === "0";
    if (lane || noWeekends) {
      if (lane) C.settings.others_lane = true;
      if (noWeekends) C.settings.hide_weekends = true;
      await saveSettings();
      local.set("cal-layout", "");
      local.set("cal-weekends", "");
    }
    $("nav-calendar").hidden = !C.providers.length && !connected();
    $("quick-reply-avail").hidden = $("reader-avail").hidden = !connected();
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
    found.all = null;
    // The calendar beside the email follows, unless it is under the user's hands.
    if ($("avail") && !$("avail").hidden && connected()) panelBusy() ? (avail.stale = true) : renderAvail();
    // So does the day of the invitation being read.
    if (readerInvite && !$("invite-day").hidden) paintInviteDay(readerInvite);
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
    showRead();
    paintSyncState();
    checkReminders();
    // Without a connection, again soon rather than at the next regular reading.
    retrySoon();
    await inTurn(moveLateTasks);
  }

  /// What was just read goes on the screen, but not under the hands of who is looking
  /// at an event or dragging one.
  function showRead() {
    if (!isOpen()) return;
    renderCalList();
    if ($("cal-peek").hidden && !dialogOpen() && !document.body.classList.contains("cal-holding") && !document.querySelector("#cal-main .dragging, #cal-main .draft, .task-new")) renderMain();
    else C.stale = true;
  }
  // A calendar was read again some seconds after a change made here.
  listen("calendar-changed", async () => {
    if (C.writing || C.syncing) return; // they read it again themselves
    await loadCached().catch(() => {});
    showRead();
  });

  let retryTimer = null;
  function retrySoon() {
    clearTimeout(retryTimer);
    if (C.errors.some((x) => isOfflineError(x.error))) retryTimer = setTimeout(() => sync(), 30_000);
  }
  addEventListener("online", () => sync());
  addEventListener("offline", () => sync());
  window.calendarWriting = (call) => {
    C.writing++;
    paintLight();
    const done = (e) => {
      C.writing--;
      // Not read again at once: a late task that cannot move would go round for ever.
      if (e !== undefined && isOfflineError(e) && !C.errors.length) {
        C.errors = [{ conn: "", calendar: "", error: String(e) }];
        paintSyncState();
        retrySoon();
      }
      paintLight();
    };
    call.then(() => done(), done);
  };
  /// The connection light, as in the mail: green when everything is read, yellow while
  /// reading or saving, red when a calendar cannot be read; its words only then.
  function paintLight() {
    const box = $("cal-light");
    box.hidden = !connected();
    const at = C.synced ? `updated ${new Date(C.synced * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : "";
    let level = "on";
    let short = "";
    let full = ["In sync", at].filter(Boolean).join(" · ");
    if (C.errors.length) {
      level = "off";
      const any = (re) => C.errors.some((x) => re.test(x.error));
      short = C.errors.some((x) => isOfflineError(x.error)) ? "Offline" : any(/sign in again|expired/i) ? "Sign in again" : "Not in sync";
      full = [short, at && `last ${at}`, ...C.errors.map((x) => (x.conn ? addressOf(x.conn) + ": " : "") + x.error)].filter(Boolean).join("\n");
    } else if (C.writing) [level, full] = ["busy", "Saving…"];
    else if (C.syncing || !C.lastSync) [level, full] = ["busy", "Reading the calendars…"];
    box.dataset.level = level;
    box.title = full;
    box.querySelector(".sync-light").setAttribute("aria-label", full);
    box.querySelector(".cal-light-text").textContent = short;
  }

  function paintSyncState() {
    paintLight();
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
  const TASKS_FOLDED = 3; // tasks per day before their row folds
  const ALLDAY_FOLDED = 2; // all-day events per day before the row folds
  const SMALL = 8; // an hour outside working time with nothing in it
  const FREE_EDGE = 14; // px left free right of the events, to click or drag a busy time
  /// The day's vertical scale: working hours, and any hour with an event, get full
  /// height; the rest of the night is squeezed into a thin band.
  let scale = null;
  function makeScale(dates, list, workFrom, workTo, hour = HOUR) {
    const full = Array.from({ length: 24 }, (_, h) => h >= Math.floor(workFrom / 60) && h < Math.ceil(workTo / 60));
    for (const d of dates)
      for (const e of list) {
        if (e.all_day || !(e.s < addDays(d, 1) && e.e > d)) continue;
        const s = e.s < d ? 0 : minutes(e.s);
        const en = e.e >= addDays(d, 1) ? 24 * 60 : minutes(e.e);
        for (let h = Math.floor(s / 60); h < Math.max(Math.ceil(en / 60), Math.floor(s / 60) + 1) && h < 24; h++) full[h] = true;
      }
    const size = full.map((f) => (f ? hour : SMALL));
    const tops = [0];
    for (const h of size) tops.push(tops[tops.length - 1] + h);
    return {
      full,
      size,
      tops,
      y: (min) => {
        const h = Math.min(23, Math.floor(min / 60));
        return tops[h] + ((min - h * 60) / 60) * size[h];
      },
      min: (y) => {
        if (y <= 0) return 0;
        if (y >= tops[24]) return 24 * 60;
        let h = 0;
        while (tops[h + 1] <= y) h++;
        return h * 60 + ((y - tops[h]) / size[h]) * 60;
      },
    };
  }
  let miniMonth = new Date(ui.cursor.getFullYear(), ui.cursor.getMonth(), 1);
  const isOpen = () => $("board-screen").classList.contains("calendar-mode");
  /// Days off (by the working days in Settings) can be left out of the views.
  const isWorkday = (d) => (C.settings?.work_days || [1, 2, 3, 4, 5]).includes(isoDay(d));
  const showWeekends = () => !C.settings?.hide_weekends;
  /// Events that meet: cards over each other (the default), or someone else's in a lane at the right.
  const othersInLane = () => !!C.settings?.others_lane;
  const shownDays = (dates) => (showWeekends() || dates.length === 1 ? dates : dates.filter(isWorkday));

  /// The top bar's switch says which section is shown; the mail's own sidebar entry
  /// stays lit, so coming back finds the mail as it was left.
  function markSection(cal) {
    for (const [id, on] of [["nav-mail", !cal], ["nav-calendar", cal]]) {
      $(id).classList.toggle("active", on);
      if (on) $(id).setAttribute("aria-current", "page");
      else $(id).removeAttribute("aria-current");
    }
  }

  async function openCalendar() {
    const was = isOpen();
    // An email being written is put aside, saved, and comes back with the mail.
    if (composerUp()) {
      draftLeft = true;
      minimizeComposer(true);
    }
    $("board-screen").classList.add("calendar-mode");
    markSection(true);
    if (!was) $("section-said").textContent = "Calendar";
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
    markSection(false);
    closePeek();
    $("section-said").textContent = "Mail";
  }

  // ---------- Mail and Calendar, two sections ----------
  /// An email was open when the mail was left: it opens again on the way back.
  let draftLeft = false;
  const composerUp = () => !$("composer").hidden && !composerMinimized();
  function showMail() {
    if (!isOpen()) {
      if (composerUp()) minimizeComposer(true);
      return;
    }
    const reopen = draftLeft;
    draftLeft = false;
    closeCalendar();
    if (reopen && !$("composer").hidden && composerMinimized()) minimizeComposer(false);
  }
  function showCalendarSection() {
    if (isOpen() && composerUp()) minimizeComposer(true);
    else openCalendar();
  }

  /// With no calendar connected, the view says how to connect one.
  function renderShell() {
    $("cal-empty").hidden = connected();
    $("cal-view").hidden = !connected();
    $("cal-side").hidden = !connected();
    paintLight();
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

  $("cal-privacy").addEventListener("click", () => invoke("open_url", { url: "https://mbc-xx.github.io/privacy.html" }).catch((e) => toast(String(e))));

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
      grid.append(dropOn(b, d));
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
        gear.title = `${c.name} settings: color, and which events are yours`;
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
    if (ui.view === "2weeks") return [mondayOf(ui.cursor), addDays(mondayOf(ui.cursor), 14)];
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
    // Written like the day names above it (same language): "7–13 December 2026",
    // "28 Dec – 3 Jan 2027". A range formatter may pick another language.
    else if (a.getMonth() === last.getMonth()) t = `${a.getDate()}–${last.getDate()} ${fmt(last, { month: "long", year: "numeric" })}`;
    else t = `${fmt(a, { day: "numeric", month: "short", ...(a.getFullYear() !== last.getFullYear() ? { year: "numeric" } : {}) })} – ${fmt(last, { day: "numeric", month: "short", year: "numeric" })}`;
    $("cal-title").textContent = t;
    $("cal-view-label").textContent = VIEWS.find((v) => v[0] === ui.view)?.[1] || "Week";
  }

  /// One menu for how the calendar is shown: the views, the weekend, how events that meet lie. The keys
  /// are written beside each line, so they are learnt by looking.
  const VIEWS = [
    ["day", "Day", "D"],
    ["week", "Week", "W"],
    ["2weeks", "2 weeks", "X"],
    ["month", "Month", "M"],
    ["agenda", "Agenda", "A"],
  ];
  function openViewMenu() {
    const b = $("cal-view-menu");
    if (document.querySelector(".conv-menu.view-menu")) return closeConvMenu();
    const r = b.getBoundingClientRect();
    const line = (text, key, on, role, run) => {
      const item = menuButton("check", text, () => {
        closeConvMenu();
        run();
      });
      item.setAttribute("role", role);
      item.setAttribute("aria-checked", String(on));
      if (!on) item.querySelector("svg").style.visibility = "hidden";
      if (key) item.append(el("kbd", "menu-key", key));
      return item;
    };
    const menu = popMenuAt(r.right, r.bottom + 4, (m) => {
      m.classList.add("view-menu");
      m.setAttribute("role", "menu");
      for (const [v, text, key] of VIEWS) m.append(line(text, key, ui.view === v, "menuitemradio", () => setView(v)));
      const we = line("Show weekends", "E", showWeekends(), "menuitemcheckbox", toggleWeekends);
      if (ui.view === "day" || ui.view === "agenda") we.disabled = true;
      m.append(el("div", "menu-sep"), we);
      if (taskCal()) m.append(line("Task list", "L", !C.settings.hide_task_list, "menuitemcheckbox", toggleTaskList));
      const timed = ui.view === "day" || ui.view === "week";
      const lay = (text, lane) => {
        const item = line(text, "", othersInLane() === lane, "menuitemradio", () => ((C.settings.others_lane = lane), saveSettings(), render()));
        item.disabled = !timed;
        return item;
      };
      m.append(el("div", "menu-sep"), lay("Events over each other", false), lay("Others' events in a lane", true));
    }, true);
    b.setAttribute("aria-expanded", "true");
    const items = [...menu.querySelectorAll("button:not(:disabled)")];
    (items.find((i) => i.getAttribute("aria-checked") === "true") || items[0])?.focus();
    menu.addEventListener("keydown", (ev) => {
      const i = items.indexOf(document.activeElement);
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        items[(i + (ev.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
      } else if (ev.key === "Escape") {
        ev.stopPropagation();
        closeConvMenu();
        b.focus();
      }
    });
    new MutationObserver((_, o) => {
      if (menu.isConnected) return;
      b.setAttribute("aria-expanded", "false");
      o.disconnect();
    }).observe(document.body, { childList: true });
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
    renderTaskList();
    if (searchWords().length) return renderSearch(main);
    if (ui.view === "month") {
      const first = new Date(ui.cursor.getFullYear(), ui.cursor.getMonth(), 1);
      return renderMonth(main, mondayOf(first), 42, first.getMonth());
    }
    if (ui.view === "2weeks") return renderMonth(main, mondayOf(ui.cursor), 14, null);
    if (ui.view === "agenda") return renderAgenda(main);
    renderGrid(main);
  }

  const TITLE_LINE = 15; // px of a line of an event's title

  /// Where the timed events of day `d` are drawn, like cards: one that starts later
  /// lies on the earlier ones, a little further right, so each title keeps its width.
  /// Those that start within minutes of each other are side by side, however many, as in
  /// Google Calendar, yours on the left and twice as wide as someone else's; each card
  /// starts at its own time, never lower. `sc` gives the
  /// height of a minute; only the part between minutes `min` and `max` is drawn.
  /// Each spot is { e, x, w (shares of the width), top, height, room (px before the
  /// next event on top of it) }, in the order they go on the page.
  function placeEvents(list, d, sc, [min, max] = [0, 24 * 60], { gutter = 0, fold = false } = {}) {
    // Someone else's events never cover yours: where they meet, they keep a lane at the right.
    if (gutter) {
      const isOther = (e) => !e.own && involvement(e) === "others";
      const meetE = (a, b) => a.s < b.e && b.s < a.e;
      // Groups of events that overlap, one after the other.
      const groups = [];
      for (const e of [...list].sort((a, b) => a.s - b.s)) {
        const g = groups.at(-1);
        g && e.s < g.end ? (g.list.push(e), (g.end = Math.max(g.end, +e.e))) : groups.push({ list: [e], end: +e.e });
      }
      const out = [];
      // Groups where nobody else's event meets yours are laid out together, as usual.
      const plain = [];
      for (const { list: g } of groups) {
        const others = g.filter(isOther);
        const yours = g.filter((e) => !isOther(e));
        if (!others.length || !yours.length || !others.some((o) => yours.some((y) => meetE(o, y)))) {
          plain.push(...g);
          continue;
        }
        for (const p of placeEvents(yours, d, sc, [min, max])) out.push(Object.assign(p, { x: p.x * (1 - gutter), w: p.w * (1 - gutter) }));
        if (fold) {
          // The week's lane is narrow: each of their events at its own time with the start of its
          // title; those that meet each other share one strip, the first title and how many more.
          const chains = [];
          for (const o of others.sort((a, b) => a.s - b.s)) {
            const c = chains.at(-1);
            c && o.s < c.end ? (c.list.push(o), (c.end = Math.max(c.end, +o.e))) : chains.push({ list: [o], end: +o.e });
          }
          for (const { list: c, end } of chains) {
            const [p] = placeEvents([{ ...c[0], e: new Date(end) }], d, sc, [min, max]);
            out.push(Object.assign(p, { e: c[0], x: 1 - gutter, w: gutter, lane: true }, c.length > 1 ? { fold: c } : {}));
          }
        } else for (const p of placeEvents(others, d, sc, [min, max])) out.push(Object.assign(p, { x: 1 - gutter + p.x * gutter, w: p.w * gutter }));
      }
      return [...placeEvents(plain, d, sc, [min, max]), ...out];
    }
    const spots = [...list]
      // What a view is about (an invitation) lies on all the rest.
      .sort((a, b) => !!a.own - !!b.own || a.s - b.s || b.e - a.e)
      .map((e) => {
        const s = Math.max(min, e.s < d ? 0 : minutes(e.s));
        const en = Math.min(max, e.e >= addDays(d, 1) ? 24 * 60 : minutes(e.e));
        return { e, from: sc.y(s), to: sc.y(en) };
      });
    const meet = (p, q) => p.e.s < q.e.e && q.e.s < p.e.e;
    const across = (p, q) => p.x < q.x + q.w - 0.001 && q.x < p.x + p.w - 0.001;
    // By minutes, not pixels: the same events take the same shape in every view.
    const SIDE_BY_SIDE = 20 * 60000;
    const rows = [];
    for (const p of spots) {
      const row = !p.e.own && rows.find((r) => !r[0].e.own && p.e.s - r[0].e.s < SIDE_BY_SIDE && r.some((q) => meet(p, q)));
      row ? row.push(p) : rows.push([p]);
    }
    // A row lies a step further right than the latest row it covers, and leaves the
    // right edge of what it covers in sight, so its end shows.
    const done = [];
    for (const row of rows) {
      const below = done.filter((r) => r.some((q) => row.some((p) => meet(p, q)))).at(-1);
      const x = below ? Math.min(0.6, Math.min(...below.map((q) => q.x)) + 0.1) : 0;
      const weight = (p) => (involvement(p.e) === "others" ? 1 : 2);
      const sum = row.reduce((t, p) => t + weight(p), 0);
      let at = x;
      const order = [...row].sort((a, b) => weight(b) - weight(a));
      for (const p of order) {
        const w = ((1 - x) * weight(p)) / sum;
        Object.assign(p, { x: at, w });
        at += w;
      }
      if (below) order.at(-1).cut = 10;
      done.push(row);
    }
    // Every card starts at its own time. A short one is drawn taller than its time and
    // lies on the next, whose title moves down below it.
    spots.forEach((p, i) => {
      p.top = p.from + 1;
      p.pad = 0;
      p.height = Math.max(p.to - p.from - 2, TITLE_LINE);
      p.over = p.height > p.to - p.from - 2;
      for (const q of spots.slice(0, i)) if (across(p, q) && !meet(p, q) && q.over) p.pad = Math.max(p.pad, q.top + q.height + 1 - p.top);
    });
    spots.forEach((p, i) => {
      p.room = p.height - p.pad;
      if (!p.e.own) for (const q of spots.slice(i + 1)) if (meet(p, q) && across(p, q)) p.room = Math.min(p.room, Math.max(TITLE_LINE, q.top - p.top - 1 - p.pad));
    });
    return spots;
  }

  /// Cards over each other, as in Google Calendar: what starts later lies on what started
  /// before. Yours hang from the left, someone else's from the right, each a step further
  /// in than the one it covers; a covered card's words move to where it still shows.
  function stackEvents(list, d, sc, [min, max] = [0, 24 * 60]) {
    const isOther = (e) => !e.own && involvement(e) === "others";
    const meet = (a, b) => a.s < b.e && b.s < a.e;
    const STEP = 0.12, WIDE = 0.75;
    const spots = [...list]
      .sort((a, b) => a.s - b.s || b.e - a.e)
      .map((e) => {
        const s = Math.max(min, e.s < d ? 0 : minutes(e.s));
        const en = Math.min(max, e.e >= addDays(d, 1) ? 24 * 60 : minutes(e.e));
        const from = sc.y(s), to = sc.y(en);
        const height = Math.max(to - from - 2, TITLE_LINE);
        return { e, other: isOther(e), top: from + 1, height, over: height > to - from - 2 };
      });
    spots.forEach((p, i) => {
      const before = spots.slice(0, i).filter((q) => q.other === p.other && meet(q.e, p.e)).length;
      // Alone with its own kind, a card takes the whole day.
      const w = spots.some((q) => q.other !== p.other && meet(q.e, p.e)) ? WIDE : 1;
      const step = Math.min(before * STEP, w - 0.25);
      Object.assign(p, p.other ? { x: 1 - w, w: w - step } : { x: step, w: w - step });
    });
    // What starts later lies on top; at the same time yours lie on someone else's.
    [...spots]
      .sort((a, b) => !!a.e.own - !!b.e.own || a.e.s - b.e.s || b.other - a.other || b.e.e - a.e.e)
      // A short card drawn taller than its time lies on the next, as it did before it.
      .forEach((p, i) => (p.z = 10 + i + (p.over ? 40 : 0)));
    const W = (document.querySelector("#cal-main .tg-col")?.clientWidth || 140) * 0.9;
    const room = (p, t) => Math.floor((t.w * p.w * W - 12) / 6.6) * Math.floor((t.h - 4) / TITLE_LINE);
    for (const p of spots) {
      p.room = p.height;
      const cover = spots.filter((q) => q.z > p.z && q.x < p.x + p.w - 0.001 && p.x < q.x + q.w - 0.001 && q.top < p.top + p.height && p.top < q.top + q.height);
      if (!cover.length) continue;
      const y0 = Math.max(0, Math.min(...cover.map((q) => q.top)) - p.top);
      const y1 = Math.min(p.height, Math.max(...cover.map((q) => q.top + q.height)) - p.top);
      // The widest stretch, left to right, that nothing on top hides.
      let gaps = [[p.x, p.x + p.w]];
      for (const q of cover) gaps = gaps.flatMap(([a, z]) => [[a, Math.min(z, q.x)], [Math.max(a, q.x + q.w), z]].filter(([g, h]) => h - g > 0.001));
      const [ga, gz] = gaps.sort((g, h) => h[1] - h[0] - (g[1] - g[0]))[0] || [p.x, p.x];
      const parts = [
        { x: 0, w: 1, y: 0, h: y0, where: "top" },
        { x: 0, w: 1, y: y1, h: p.height - y1, where: "below" },
        { x: (ga - p.x) / p.w, w: (gz - ga) / p.w, y: 0, h: p.height, where: "side" },
      ].filter((t) => t.w * p.w * W > 14 && t.h >= TITLE_LINE);
      // The top is where a title is looked for: it stays there when it fits whole.
      const top = parts.find((t) => t.where === "top");
      const text = top && room(p, top) >= (p.e.title || "").length ? top : parts.sort((g, h) => room(p, h) - room(p, g))[0];
      if (text) Object.assign(p, { text, room: text.h });
    }
    return spots;
  }

  /// A card whose title does not fit grows while the pointer (or the focus) is on it,
  /// to the whole width of its day and the height its title needs, over its neighbours,
  /// and goes back to its place when it leaves. It never leaves its day.
  function growOnHover(box, inner, always = false) {
    let saved = null;
    const cut = () => always || [...box.querySelectorAll(".t, .h")].some((n) => n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1) || box.querySelector(".t")?.scrollHeight > inner.clientHeight;
    const grow = () => {
      const col = box.parentElement;
      if (saved || !col || box.classList.contains("dragging") || !cut()) return;
      // A margin each side, so the slots of the events underneath stay in sight.
      const edge = Math.max(6, Math.min(12, Math.round(col.clientWidth * 0.07)));
      const width = col.clientWidth - 2 * edge;
      // How tall it needs to be at that width: measured on a copy out of sight.
      const probe = box.cloneNode(true);
      Object.assign(probe.style, { width: width + "px", height: "auto", visibility: "hidden", left: edge + "px" });
      probe.classList.remove("short");
      probe.classList.add("grown");
      const pin = probe.querySelector(".in");
      Object.assign(pin.style, { height: "auto", maxHeight: "none" });
      pin.style.setProperty("--lines", 6);
      col.append(probe);
      const height = Math.max(box.offsetHeight, probe.offsetHeight + 2);
      probe.remove();
      saved = { left: box.style.left, width: box.style.width, height: box.style.height, inner: inner.style.height, lines: inner.style.getPropertyValue("--lines") };
      box.style.left = box.offsetLeft + "px";
      box.style.width = box.offsetWidth + "px";
      box.classList.add("grown");
      void box.offsetWidth;
      Object.assign(box.style, { left: edge + "px", width: width + "px", height: height + "px" });
      inner.style.height = height + "px";
      inner.style.setProperty("--lines", 6);
    };
    const shrink = () => {
      if (!saved || box.matches(":hover") || box === document.activeElement) return;
      Object.assign(box.style, { left: saved.left, width: saved.width, height: saved.height });
      inner.style.height = saved.inner;
      inner.style.setProperty("--lines", saved.lines);
      saved = null;
      setTimeout(() => !saved && box.classList.remove("grown"), 380);
    };
    box.addEventListener("pointerenter", grow);
    box.addEventListener("pointerleave", () => setTimeout(shrink, 0));
    box.addEventListener("focus", () => box.matches(":focus-visible") && grow());
    box.addEventListener("blur", () => setTimeout(shrink, 0));
  }

  /// Someone else's events that meet each other beside yours, in the week: one strip, the first title and how many more.
  function foldBox({ e, x, w, top, height, fold }, free = FREE_EDGE) {
    const box = el("div", "ev others fold");
    box.style.setProperty("--cal", colorOf(calOf(e)));
    const width = `(100% - min(${free}px, 15%))`;
    Object.assign(box.style, { top: top + "px", height: height + "px", left: `calc(${width} * ${x} + 1px)`, width: `calc(${width} * ${w} - 2px)` });
    const ft = el("span", "ft");
    ft.append(...titleParts(fold[0].title));
    box.append(ft, el("span", "n", `+${fold.length - 1}`));
    // Grown on hover, the strip lists them; a click on one opens it.
    const list = el("div", "in fold-list");
    for (const o of fold) {
      const row = el("div", "fold-row");
      row.append(el("span", "tm", `${hm(o.s)}–${hm(o.e)} `), el("span", null, o.title));
      row.addEventListener("click", (ev) => (ev.stopPropagation(), openPeek(o, box)));
      list.append(row);
    }
    box.append(list);
    list.style.height = height + "px";
    growOnHover(box, list, true);
    const label = fold.map((o) => `${o.title}, ${hm(o.s)} – ${hm(o.e)}`).join("\n");
    const said = (fold.length > 1 ? `${fold.length} events not yours: ` : "Not yours: ") + label.replace(/\n/g, "; ");
    box.tabIndex = 0;
    box.setAttribute("role", "button");
    box.setAttribute("aria-label", said);
    const open = (x0, y0) =>
      popMenuAt(x0, y0, (m) => {
        m.classList.add("ev-menu");
        for (const o of fold) m.append(menuButton("calendar", `${hm(o.s)}–${hm(o.e)}  ${o.title}`, () => (closeConvMenu(), openPeek(o, box))));
      });
    box.addEventListener("click", (ev) => (ev.stopPropagation(), open(ev.clientX, ev.clientY)));
    box.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    box.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      const r = box.getBoundingClientRect();
      open(r.left, r.bottom);
    });
    return box;
  }

  /// A title's leading letters ("[LR] ") apart from its words, so a narrow lane can show the words first.
  function titleParts(title = "") {
    const m = /^(\[[A-Za-z]+\])\s*/.exec(title);
    return m ? [el("span", "lt", m[1] + " "), el("span", null, title.slice(m[0].length))] : [el("span", null, title)];
  }

  /// An event's card on a day: its title first, its time if there is room left.
  function eventBox({ e, x, w, top, height, room, cut = 0, pad = 0, over, fold, lane, z, text }, free = FREE_EDGE) {
    if (fold) return foldBox({ e, x, w, top, height, fold }, free);
    const c = calOf(e);
    const box = tag(el("div", evClass(e, "ev") + (room < 24 ? " short" : "") + (over ? " over" : "") + (lane ? " lane" : "")), e);
    box.style.setProperty("--cal", colorOf(c));
    const width = `(100% - min(${free}px, 15%))`;
    box.style.top = top + "px";
    box.style.height = height + "px";
    box.style.left = `calc(${width} * ${x} + 2px)`;
    box.style.width = `calc(${width} * ${w} - ${4 + cut}px)`;
    const inner = el("div", "in");
    inner.style.height = room + "px";
    if (z) box.style.zIndex = z;
    // Covered in part: the words go where the card still shows.
    if (text) {
      box.classList.add("stacked", "text-" + text.where);
      Object.assign(inner.style, { left: text.x * 100 + "%", top: text.y + "px", width: text.w * 100 + "%" });
    }
    if (pad) inner.style.marginTop = pad + "px";
    inner.style.setProperty("--lines", Math.max(1, Math.floor((room - 6) / TITLE_LINE)));
    const t = el("div", "t");
    // No room for the time line: the start goes before the title.
    // In the week's narrow lane every letter goes to the title: the start shows when it grows.
    if (room < 30 && !text) t.append(el("span", "tm", hm(e.s) + " "));
    t.append(...titleParts(e.title));
    inner.append(t);
    if (room >= 30) {
      const h = el("div", "h");
      h.append(el("span", null, `${hm(e.s)} – ${hm(e.e)}`));
      if (e.meet_url) h.append(icon("video"));
      if (e.series) h.append(icon("repeat"));
      inner.append(h);
      if (e.location) inner.append(el("div", "h place", e.location));
    }
    box.append(inner);
    box.title = `${e.title}\n${hm(e.s)} – ${hm(e.e)} · ${c?.name || ""} (${serviceOf(e.conn)})`;
    // Reached with Tab: Enter opens its details, the menu key its menu.
    box.tabIndex = 0;
    box.setAttribute("role", "button");
    box.setAttribute("aria-label", `${e.title}, ${hm(e.s)} – ${hm(e.e)}, ${c?.name || ""}`);
    // Someone else's card is narrow: its whole title shows on hover.
    if (involvement(e) === "others") box.title = `${e.title}, ${hm(e.s)} – ${hm(e.e)}`;
    growOnHover(box, inner, !!lane);
    box.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        openPeek(e, box);
      } else if (ev.key === "ContextMenu" || (ev.shiftKey && ev.key === "F10")) {
        ev.preventDefault();
        const r = box.getBoundingClientRect();
        openEventMenu(e, r.left + 12, r.top + 12, box);
      }
    });
    return box;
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

  const taskWas = new Map(); // the day and title a task had before it was ticked, to untick it
  /// Draws the calendar again without taking the keyboard away from the box of `e`.
  function renderKeeping(e) {
    const at = document.activeElement;
    const on = at?.classList.contains("task-box") && at.dataset.id === e.id;
    const where = at?.closest("#cal-tasks") ? "#cal-tasks" : "#cal-main";
    renderMain();
    if (on) [...document.querySelectorAll(where + " .task-box")].find((b) => b.dataset.id === e.id)?.focus();
  }
  /// One write at a time: two quick clicks on a box arrive in their order.
  let taskWrites = Promise.resolve();
  const inTurn = (run) => (taskWrites = taskWrites.then(run, run));
  let taskSaves = 0;
  function saveTask(e, title, day) {
    const t = { s: day, e: +day === +e.s ? e.e : addDays(day, 1), all_day: true };
    Object.assign(e, { title, s: t.s, e: t.e });
    const input = { ...inputOf(e, t), title };
    renderKeeping(e);
    taskSaves++;
    return inTurn(async () => {
      let problem = null;
      await saveChange(e, t, "one", input).catch((err) => (problem = err));
      // The screen already shows the last click: it is read again after the last write.
      if (--taskSaves && !problem) return;
      await loadCached().catch(() => {});
      if (problem) toast(saveProblem(problem, calOf(e), `save the task “${taskText({ title })}”`));
      renderKeeping(e);
    });
  }
  function setTask(e, mark) {
    const t = taskOf(e);
    const closing = "+x".includes(mark);
    const was = taskWas.get(e.id);
    if (closing && !taskDone(e)) taskWas.set(e.id, { day: e.s, title: e.title });
    const day = closing ? taskDay(e) : taskDone(e) && was ? was.day : e.s;
    return saveTask(e, taskTitle({ ...t, mark, status: "" }), day);
  }
  /// Put off by hand: that is its day now, it has not been waiting.
  function putOff(e, day) {
    if (C.settings.task_days?.[e.id]) {
      setPlanned(e.id, null);
      saveSettings();
    }
    return saveTask(e, e.title, day);
  }
  /// The box: done, or back to what it was.
  function tickTask(e) {
    if (!taskDone(e)) return setTask(e, "+");
    const was = taskWas.get(e.id);
    return was ? saveTask(e, was.title, was.day) : setTask(e, "-");
  }
  function taskBox(e) {
    const b = el("button", "task-box");
    b.type = "button";
    b.setAttribute("role", "checkbox");
    const { mark, status } = taskOf(e);
    b.dataset.mark = mark;
    b.dataset.id = e.id;
    b.setAttribute("aria-checked", mark === "+" ? "true" : mark === "~" ? "mixed" : "false");
    b.setAttribute("aria-label", `${taskText(e)}, ${status && !taskDone(e) ? status : STATE[mark]}`);
    b.title = `${STATE[mark]} · click: ${taskDone(e) ? "not done yet" : "done"}`;
    b.disabled = !!calOf(e)?.read_only;
    b.onclick = (ev) => {
      ev.stopPropagation();
      tickTask(e);
    };
    return b;
  }
  /// `date`: its day beside it, where the place does not say it.
  function taskRow(e, date = false) {
    const r = tag(el("div", "task" + (taskDone(e) ? " done" : "")), e);
    r.style.setProperty("--cal", colorOf(calOf(e)));
    const t = el("button", "task-t");
    t.type = "button";
    t.append(taskWords(e));
    const since = taskSince(e);
    if (since) t.append(el("span", "since", since));
    else if (date) t.append(el("span", "on", fmt(e.s, { weekday: "short", day: "numeric", month: "short" })));
    t.title = taskText(e);
    t.onclick = () => openPeek(e, t);
    r.append(taskBox(e), t);
    return carry(r, e);
  }
  /// A place that takes a task dropped on it: its day.
  const dropOn = (node, day) => ((node.dataset.drop = dayKey(day)), node);
  /// A task can be carried to another day: in the week, the month, the agenda, the
  /// column beside them or the small month. One still to do does not go back in time.
  function carry(node, e) {
    if (calOf(e)?.read_only) return node;
    node.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || ev.ctrlKey) return;
      ev.stopPropagation();
      let ghost = null;
      let day = null;
      const mark = (key) => {
        for (const n of document.querySelectorAll(".drop-here")) n.classList.remove("drop-here");
        if (key) for (const n of document.querySelectorAll(`[data-drop="${key}"]`)) n.classList.add("drop-here");
      };
      const move = (m) => {
        if (!ghost) {
          if (Math.hypot(m.clientX - ev.clientX, m.clientY - ev.clientY) < 5) return;
          closePeek();
          ghost = el("div", "task-ghost", taskText(e));
          ghost.style.setProperty("--cal", colorOf(calOf(e)));
          document.body.append(ghost);
          node.classList.add("dragging");
        }
        ghost.style.transform = `translate(${m.clientX + 10}px, ${m.clientY + 8}px)`;
        const key = document.elementFromPoint(m.clientX, m.clientY)?.closest("[data-drop]")?.dataset.drop;
        day = key && (taskDone(e) || fromKey(key) >= today()) ? fromKey(key) : null;
        ghost.classList.toggle("nowhere", !day);
        mark(day && key);
      };
      const drop = () => {
        removeEventListener("pointermove", move);
        removeEventListener("pointerup", up);
        ghost?.remove();
        node.classList.remove("dragging");
        mark(null);
        if (C.stale) setTimeout(() => ((C.stale = false), renderMain()));
      };
      const up = () => {
        drop();
        if (!ghost) return;
        // The click that ends a drag opens nothing.
        const still = (c) => (c.stopPropagation(), c.preventDefault());
        addEventListener("click", still, true);
        setTimeout(() => removeEventListener("click", still, true));
        // The list may have been read again meanwhile.
        const now = C.events.find((x) => x.id === e.id && x.conn === e.conn) || e;
        const from = taskDay(now);
        if (!day || sameDay(day, from)) return;
        putOff(now, day);
        toast(`Moved to ${fmt(day, { weekday: "short", day: "numeric", month: "short" })}`, "info", { label: "Undo", run: () => putOff(C.events.find((x) => x.id === e.id && x.conn === e.conn) || now, from) });
      };
      holdPointer(drop);
      addEventListener("pointermove", move);
      addEventListener("pointerup", up);
    });
    return node;
  }
  /// A task's title from what was typed: to do, unless it starts with another mark.
  /// "x " can also be the first word of a new one: only an edit skips a task.
  const asTask = (text, editing) => (TASK.test(text) && (editing || text[0] !== "x") ? text : "- " + text);
  const TASKS_DONE = 30; // days the list goes back for what is done
  let doneOpen = false;
  /// The column beside the calendar: every task, whatever the days shown there.
  function renderTaskList() {
    const box = $("cal-tasks");
    box.hidden = !taskCal() || !!C.settings.hide_task_list;
    const button = $("cal-tasks-toggle");
    const now = taskCal() ? C.events.filter((e) => isTask(e) && !taskDone(e)).length : 0;
    button.setAttribute("aria-pressed", String(!box.hidden));
    button.title = !taskCal() ? "Tasks: choose their calendar in the settings" : `${box.hidden ? "Show" : "Hide"} the task list (L)${now ? ` · ${now} to do` : ""}`;
    button.setAttribute("aria-label", now ? `Tasks, ${now} to do` : "Tasks");
    $("cal-tasks-count").textContent = now || "";
    if (box.hidden) return box.replaceChildren();
    const top = box.querySelector(".tl-list")?.scrollTop || 0;
    const all = C.events.filter(isTask);
    const open = all.filter((e) => !taskDone(e)).sort((a, b) => taskDay(a) - taskDay(b) || taskOrder(a, b));
    const done = all.filter((e) => taskDone(e) && e.s >= addDays(today(), -TASKS_DONE)).sort((a, b) => b.s - a.s);
    const head = el("div", "tl-head");
    const x = el("button", "icon-btn");
    x.type = "button";
    x.title = "Close (the Tasks button in the top bar opens it again)";
    x.setAttribute("aria-label", "Close the task list");
    x.append(icon("close"));
    x.onclick = toggleTaskList;
    head.append(el("h2", null, "Tasks"), el("span", "muted", String(open.length)), el("span", "spacer"), x);
    const list = el("div", "tl-list");
    const monday = addDays(mondayOf(today()), 7);
    const tomorrow = addDays(today(), 1);
    const groups = [
      ["Today", tomorrow],
      ["Tomorrow", addDays(tomorrow, 1)],
      ["This week", monday],
      ["Next week", addDays(monday, 7)],
      ["Later", null],
    ];
    let from = 0;
    for (const [name, until] of groups) {
      let to = from;
      while (to < open.length && (!until || taskDay(open[to]) < until)) to++;
      const here = open.slice(from, to);
      from = to;
      if (!here.length && name !== "Today") continue;
      const h = el("h3", null, name);
      const day = { Today: today(), Tomorrow: tomorrow, "Next week": monday }[name];
      if (day) dropOn(h, day);
      if (here.length) h.append(el("span", "n", String(here.length)));
      list.append(h);
      if (name === "Today") list.append(addTaskField(today()));
      const near = name === "Today" || name === "Tomorrow";
      list.append(...here.map((e) => (near ? dropOn(taskRow(e), day) : taskRow(e, true))));
    }
    if (done.length) {
      const b = el("button", "tl-done" + (doneOpen ? " open" : ""), `Done · ${done.length}`);
      b.type = "button";
      b.title = `Done or skipped in the last ${TASKS_DONE} days`;
      b.setAttribute("aria-expanded", String(doneOpen));
      b.prepend(icon("chevron"));
      b.onclick = () => {
        doneOpen = !doneOpen;
        renderTaskList();
        box.querySelector(".tl-done").focus();
      };
      list.append(b);
      if (doneOpen) list.append(...done.map((e) => taskRow(e, true)));
    }
    box.replaceChildren(head, list);
    list.scrollTop = top;
  }
  function toggleTaskList() {
    C.settings.hide_task_list = !C.settings.hide_task_list;
    saveSettings();
    render();
  }
  function addTaskField(day) {
    const key = dayKey(day);
    const b = el("button", "task-add", "Add a task");
    b.type = "button";
    b.prepend(icon("plus"));
    b.dataset.day = key;
    b.setAttribute("aria-label", "Add a task on " + fmt(day, { weekday: "long", day: "numeric", month: "long" }));
    b.onclick = () => {
      const where = b.closest("#cal-tasks") ? "#cal-tasks" : "#cal-main";
      const i = el("input", "task-new");
      i.placeholder = "What to do";
      i.setAttribute("aria-label", b.getAttribute("aria-label"));
      let over = false;
      const leave = () => {
        i.replaceWith(b);
        if (!C.stale) return;
        C.stale = false;
        renderMain();
      };
      const save = async (again) => {
        if (over) return;
        over = true;
        const text = i.value.trim();
        if (!text) return leave();
        const c = taskCal();
        const t = { s: day, e: addDays(day, 1), all_day: true };
        const e = { conn: c.conn, calendar: c.id, title: asTask(text), all_day: true };
        i.readOnly = true; // being saved
        try {
          await inTurn(() => invoke("calendar_save_event", { conn: c.conn, calendar: c.id, change: { id: null, series: null, scope: "one" }, input: { ...inputOf(e, t), meet: "none", task: true } }));
          await loadCached();
          renderMain();
          if (again) document.querySelector(`${where} .task-add[data-day="${key}"]`)?.click();
        } catch (err) {
          over = false;
          i.readOnly = false;
          toast(saveProblem(err, c, `save the task “${text}”`));
        }
      };
      i.onkeydown = (ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") save(true);
        if (ev.key === "Escape") (over = true), leave();
      };
      i.onblur = () => save(false);
      b.replaceWith(i);
      i.focus();
    };
    return b;
  }
  /// A task's details: done, or put off to another day.
  function taskPeek(e, anchor, p) {
    const x = el("button", "icon-btn");
    x.title = "Close (Esc)";
    x.append(icon("close"));
    x.onclick = closePeek;
    const top = el("div", "pk-top");
    const h = el("h3");
    h.append(taskRich(taskOf(e).text, el("span")));
    top.append(el("span", "sq"), h, x);
    const l = el("div", "pk-line");
    l.append(icon("calendar"));
    const since = taskSince(e);
    const w = el("div", null, fmt(taskDay(e), { weekday: "long", day: "numeric", month: "long" }));
    w.append(el("div", "muted", since ? `Planned for ${fmt(firstDay(e), { weekday: "long", day: "numeric", month: "long" })}, not done yet` : calOf(e)?.name || ""));
    l.append(w);
    const now = taskOf(e);
    const states = el("div", "pk-rsvp task-states");
    if (now.status && !taskDone(e)) {
      const own = el("div", "task-own");
      own.append(el("span", "st", now.status));
      states.append(own);
    }
    for (const [mark, name] of Object.entries(STATE)) {
      const on = now.mark === mark && !(now.status && !taskDone(e));
      const b = el("button", on ? "chosen" : "", name);
      b.type = "button";
      b.setAttribute("aria-pressed", String(on));
      b.onclick = () => (closePeek(), on || setTask(e, mark));
      states.append(b);
    }
    const button = (box, name, run, cls = null) => {
      const b = el("button", cls, name);
      b.type = "button";
      b.onclick = run;
      box.append(b);
    };
    const then = (run) => () => (closePeek(), run());
    const move = el("div", "pk-rsvp");
    if (!taskDone(e)) {
      move.append(el("span", "muted", "Move to"));
      button(move, "Tomorrow", then(() => putOff(e, addDays(today(), 1))));
      button(move, "Next Monday", then(() => putOff(e, addDays(mondayOf(today()), 7))));
    }
    // The text as written, marks included, as in Jira.
    const edit = () => {
      const i = el("input", "task-new");
      i.value = e.title;
      i.setAttribute("aria-label", "Task");
      let over = false;
      const save = () => {
        const text = i.value.trim();
        if (over || !text) return;
        over = true;
        if (text !== e.title) saveTask(e, asTask(text, true), e.s);
      };
      i.onkeydown = (ev) => {
        ev.stopPropagation();
        if (ev.key === "Escape") over = true;
        if (ev.key === "Enter") save();
        if (ev.key === "Escape" || (ev.key === "Enter" && over)) closePeek();
      };
      // Left by a click elsewhere: what was typed is kept, as when adding one.
      i.onblur = save;
      const help = el("div", "task-marks");
      for (const [m, name] of [["-", "to do"], ["~", "in progress"], ["+", "done"], ["x", "skipped"], ["-!", "mandatory"], ["- [text]", "own status"], ["**text**", "bold"], ["_text_", "italic"]]) help.append(el("code", null, m), el("span", null, name));
      h.replaceChildren(i);
      states.replaceWith(help);
      move.remove();
      acts.remove();
      i.focus();
    };
    const acts = el("div", "pk-actions");
    button(acts, "Edit", edit);
    button(acts, now.must ? "Not mandatory" : "Mandatory", then(() => saveTask(e, taskTitle({ ...now, must: !now.must }), e.s)));
    acts.append(el("div", "spacer"));
    button(acts, "Delete", then(() => deleteEvent(e)), "danger-link");
    p.append(top, l, states, ...(taskDone(e) ? [] : [move]), acts);
  }

  let gridScroll = null;
  function renderGrid(main, hour = HOUR) {
    const [from] = rangeOf();
    const dates = shownDays(Array.from({ length: ui.view === "day" ? 1 : 7 }, (_, i) => addDays(from, i)));
    const days = dates.length;
    main.replaceChildren();
    main.style.setProperty("--days", days);
    main.style.setProperty("--hour", hour + "px");
    const list = visible();
    const [workFrom, workTo] = workMinutes();
    const now = new Date();
    const sc = (scale = makeScale(dates, list, workFrom, workTo, hour));

    const heads = el("div", "tg-heads");
    heads.append(el("div"));
    for (const d of dates) {
      const h = dropOn(el("div", "tg-head"), d);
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
    // All-day events: a crowded row folds to two per day, with a triangle to open it.
    const allday = el("div", "tg-allday");
    const perDay = dates.map((d) => onDay(list, d).filter((e) => e.all_day && !isTask(e)));
    const crowded = perDay.some((x) => x.length > ALLDAY_FOLDED);
    const open = crowded && local.get("cal-allday-open") === "1";
    const lbl = el("div", "lbl", "all day");
    if (crowded) {
      const t = el("button", "allday-toggle" + (open ? " open" : ""));
      t.type = "button";
      t.title = open ? "Show fewer all-day events" : "Show every all-day event";
      t.setAttribute("aria-expanded", String(open));
      t.append(icon("chevron"));
      t.onclick = () => {
        local.set("cal-allday-open", open ? "" : "1");
        renderMain();
      };
      lbl.append(t);
    }
    allday.append(lbl);
    perDay.forEach((items) => {
      const cell = el("div", "cell");
      const shown = open || items.length <= ALLDAY_FOLDED ? items : items.slice(0, ALLDAY_FOLDED - 1);
      for (const e of shown) {
        const p = tag(el("div", evClass(e, "ev-allday"), e.title), e);
        p.style.setProperty("--cal", colorOf(calOf(e)));
        p.onclick = (ev) => openPeek(e, ev.currentTarget);
        cell.append(p);
      }
      if (shown.length < items.length) {
        const more = el("button", "allday-more", `+${items.length - shown.length} more`);
        more.type = "button";
        more.title = items.slice(shown.length).map((e) => e.title).join("\n");
        more.onclick = () => {
          local.set("cal-allday-open", "1");
          renderMain();
        };
        cell.append(more);
      }
      allday.append(cell);
    });

    // Tasks have their own row: three a day, so that the hours stay in sight; it says how many more.
    const tasks = el("div", "tg-allday tg-tasks");
    const tasksOf = dates.map((d) => onDay(list, d).filter(isTask).sort(taskOrder));
    const manyTasks = tasksOf.some((x) => x.length > TASKS_FOLDED);
    const tasksOpen = manyTasks && local.get("cal-tasks-open") === "1";
    const foldTasks = () => {
      local.set("cal-tasks-open", tasksOpen ? "" : "1");
      renderMain();
    };
    const tasksLbl = el("div", "lbl", "tasks");
    if (manyTasks) {
      const t = el("button", "allday-toggle" + (tasksOpen ? " open" : ""));
      t.type = "button";
      t.title = tasksOpen ? "Show fewer tasks" : "Show every task";
      t.setAttribute("aria-label", t.title);
      t.setAttribute("aria-expanded", String(tasksOpen));
      t.append(icon("chevron"));
      t.onclick = foldTasks;
      tasksLbl.append(t);
    }
    tasks.append(tasksLbl);
    for (const [i, d] of dates.entries()) {
      const cell = dropOn(el("div", "cell" + (sameDay(d, now) ? " today" : "")), d);
      const shown = tasksOpen ? tasksOf[i] : tasksOf[i].slice(0, TASKS_FOLDED);
      cell.append(...shown.map((e) => taskRow(e)));
      const rest = tasksOf[i].slice(shown.length);
      if (rest.length) {
        const left = rest.filter((e) => !taskDone(e)).length;
        const more = el("button", "allday-more", left ? `+${left} more` : `${rest.length} done`);
        more.type = "button";
        more.title = rest.map(taskText).join("\n");
        more.onclick = foldTasks;
        cell.append(more);
      }
      // Today's field stays on top, in reach however long the list.
      if (d >= today()) sameDay(d, now) ? cell.prepend(addTaskField(d)) : cell.append(addTaskField(d));
      tasks.append(cell);
    }

    const scroll = el("div", "tg-scroll");
    const body = el("div", "tg-body");
    const hours = el("div", "tg-hours");
    for (let h = 0; h < 24; h++) {
      const lbl = el("div", "tg-hour" + (sc.full[h] ? "" : " small"), h && sc.full[h] ? `${pad(h)}:00` : "");
      lbl.style.height = sc.size[h] + "px";
      hours.append(lbl);
    }
    // A squeezed band says which hours it holds.
    for (let h = 0; h < 24; h++) {
      if (sc.full[h] || (h && !sc.full[h - 1])) continue;
      let end = h;
      while (end < 24 && !sc.full[end]) end++;
      if (end - h < 2) continue;
      const band = el("div", "tg-band", `${pad(h)}–${pad(end % 24)}`);
      band.style.cssText = `top:${sc.tops[h]}px;height:${sc.tops[end] - sc.tops[h]}px`;
      hours.append(band);
    }
    body.append(hours);
    dates.forEach((d) => {
      const col = dropOn(el("div", "tg-col"), d);
      if (!(C.settings?.work_days || [1, 2, 3, 4, 5]).includes(isoDay(d))) col.classList.add("weekend");
      const offA = el("div", "off");
      offA.style.cssText = `top:0;height:${sc.y(workFrom)}px`;
      const offB = el("div", "off");
      offB.style.cssText = `top:${sc.y(workTo)}px;bottom:0`;
      col.append(offA, offB);
      // Hour lines, left out inside a squeezed band.
      for (let h = 1; h < 24; h++) {
        if (!sc.full[h] && !sc.full[h - 1]) continue;
        const line = el("div", "tg-line");
        line.style.top = sc.tops[h] + "px";
        col.append(line);
      }
      // Events crossing midnight show their part of the day.
      const dayEvents = list.filter((e) => !e.all_day && e.s < addDays(d, 1) && e.e > d);
      const spots = othersInLane() ? placeEvents(dayEvents, d, sc, undefined, { gutter: ui.view === "day" ? 0.3 : 0.22, fold: ui.view !== "day" }) : stackEvents(dayEvents, d, sc);
      for (const spot of spots) {
        const { e } = spot;
        if (spot.fold) {
          col.append(eventBox(spot));
          continue;
        }
        const c = calOf(e);
        const box = eventBox(spot);
        if (ui.selected === e) box.classList.add("selected");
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
        line.style.top = sc.y(minutes(now)) + "px";
        col.append(line);
      }
      col.addEventListener("pointerdown", (ev) => {
        if (ev.target !== col && !ev.target.matches(".off, .tg-line")) return;
        startCreate(ev, col, d);
      });
      body.append(col);
    });
    scroll.append(body);
    main.append(heads, allday, ...(taskCal() ? [tasks] : []), scroll);
    // A tall window: the full hours grow so the day fills it.
    const spare = scroll.clientHeight - sc.tops[24];
    const fullHours = sc.full.filter(Boolean).length;
    if (hour === HOUR && spare > 1 && fullHours) return renderGrid(main, HOUR + spare / fullHours);
    scroll.scrollTop = gridScroll ?? Math.max(0, sc.y(workFrom) - 1.5 * hour);
    scroll.addEventListener("scroll", () => (gridScroll = scroll.scrollTop));
  }

  const snap = (min) => Math.round(min / 15) * 15;
  const yToMin = (col, y) => Math.max(0, Math.min(24 * 60, snap(scale.min(y - col.getBoundingClientRect().top))));

  /// While the mouse holds an event or draws a time no text is selected: a selection
  /// would take the pointer away from it. `cancel` runs if the system ends the drag.
  function holdPointer(cancel) {
    const root = document.body.classList;
    getSelection()?.removeAllRanges();
    root.add("cal-holding");
    const off = (ev) => {
      for (const t of ["pointerup", "pointercancel", "blur"]) removeEventListener(t, off);
      root.remove("cal-holding");
      if (ev.type !== "pointerup") cancel();
    };
    for (const t of ["pointerup", "pointercancel", "blur"]) addEventListener(t, off);
  }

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
      box.style.top = scale.y(s) + "px";
      box.style.height = scale.y(e) - scale.y(s) - 2 + "px";
      box.textContent = `${minText(s)} – ${minText(e)}`;
    };
    paint();
    const move = (m) => {
      const y = yToMin(col, m.clientY);
      b = y === a ? a + 30 : y >= a ? Math.max(y, a + 15) : y;
      paint();
    };
    const drop = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
    };
    holdPointer(() => (drop(), box.remove()));
    const up = () => {
      drop();
      const [s, e] = [Math.min(a, b), Math.max(a, b)];
      openEditor(null, { s: new Date(+day + s * 60000), e: new Date(+day + e * 60000) }, () => box.remove());
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  }

  // Moving or stretching an event; a simple click opens its details.
  function startDrag(ev, e, box, mode, dates, ctx = null) {
    if (ev.button !== 0 || ev.ctrlKey) return;
    ev.stopPropagation();
    const x0 = ev.clientX;
    const y0 = ev.clientY;
    // The big calendar's columns, or the one day beside the email.
    const cols = ctx?.cols || [...document.querySelectorAll("#cal-main .tg-col")];
    const sc = ctx?.sc || scale;
    const redraw = () => (ctx ? renderAvail() : renderMain());
    let moved = false;
    let to = null;
    const move = (m) => {
      if (mode === "none") return;
      if (!moved && Math.hypot(m.clientX - x0, m.clientY - y0) < 5) return;
      moved = true;
      box.classList.add("dragging");
      closePeek();
      // Pixels become minutes through the day's scale, which is not even.
      const from = minutes(mode === "resize" ? e.e : e.s) || (mode === "resize" ? 24 * 60 : 0);
      const dy = snap(sc.min(sc.y(from) + m.clientY - y0)) - from;
      if (mode === "resize") {
        const end = new Date(Math.max(+e.s + 15 * 60000, +e.e + dy * 60000));
        to = { s: e.s, e: end };
        box.style.height = sc.y(Math.min(24 * 60, minutes(e.s) + (end - e.s) / 60000)) - sc.y(minutes(e.s)) - 2 + "px";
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
        box.style.transform = `translate(${r1.left - r0.left}px, ${sc.y(Math.max(0, Math.min(24 * 60, from + dy))) - sc.y(from)}px)`;
      }
      const h = box.querySelector(".h span");
      if (h) h.textContent = `${hm(to.s)} – ${hm(to.e)}`;
    };
    const drop = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
    };
    holdPointer(() => (drop(), moved && redraw()));
    const up = () => {
      drop();
      if (!moved) return openPeek(e, box);
      if (!to || (+to.s === +e.s && +to.e === +e.e)) return redraw();
      const before = { s: e.s, e: e.e };
      askSeries(
        e,
        async (scope) => {
          const ok = await moveEvent(e, to, scope);
          if (!ok) return;
          // A series split in two, or moved to other days, has no simple way back.
          const back = scope === "one" || (scope === "all" && sameDay(before.s, to.s));
          toast(
            `${mode === "resize" ? "Now ends" : "Moved to"} ${fmt(to.s, { weekday: "short", day: "numeric", month: "short" })}, ${hm(to.s)} – ${hm(to.e)}`,
            "info",
            back ? { label: "Undo", run: () => moveEvent({ ...e, s: to.s, e: to.e }, before, scope) } : undefined,
          );
        },
        redraw,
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
      repeat: null,
      has_meet: !!e.meet_url,
    };
  }

  // ---------- repeating events ----------
  const seriesKnown = new Map();
  /// The whole series of an event: its first event and its rule. Read again for a
  /// change (`fresh`): writing over an old copy could undo someone's work.
  async function seriesOf(e, fresh) {
    const k = `${e.conn}|${e.calendar}|${e.series}`;
    if (fresh || !seriesKnown.has(k)) seriesKnown.set(k, repeatRules.series(await invoke("calendar_series", { conn: e.conn, calendar: e.calendar, id: e.series })));
    return seriesKnown.get(k);
  }
  /// Saves a change of `e` with the times `t` for one event, for it and the following, or
  /// for all; `chosen` is another rule, if any (null: no longer repeating).
  async function saveChange(e, t, scope, input, chosen) {
    let p;
    if (!e.series) {
      p = { change: { id: e.id, series: null, scope: "one" }, ...repeatRules.fresh(t, chosen) };
    } else {
      const S = scope === "one" ? null : await seriesOf(e, true);
      p = repeatRules.change(S, e, t, scope, chosen);
    }
    const { change, ...times } = p;
    try {
      return await invoke("calendar_save_event", { conn: e.conn, calendar: e.calendar, change, input: { ...input, ...times } });
    } finally {
      seriesKnown.clear();
    }
  }

  async function moveEvent(e, to, scope) {
    // At once on the screen; the service's answer then replaces it.
    const local = C.events.find((x) => x.id === e.id && x.conn === e.conn);
    if (local) Object.assign(local, { s: to.s, e: to.e });
    renderMain();
    if (!$("avail").hidden) renderAvail();
    try {
      await saveChange(e, { ...to, all_day: e.all_day }, scope, inputOf(e, to));
      await loadCached();
      renderMain();
      return true;
    } catch (err) {
      await loadCached().catch(() => {});
      renderMain();
      toast(saveProblem(err, calOf(e), "move the event"));
      return false;
    }
  }

  /// The month, or two weeks: a grid of days, `count` days from `start`; days outside
  /// `month` (when given) are dimmed.
  function renderMonth(main, start, count, month) {
    main.replaceChildren();
    const dates = shownDays(Array.from({ length: count }, (_, i) => addDays(start, i)));
    const cols = shownDays(Array.from({ length: 7 }, (_, i) => addDays(start, i))).length;
    main.style.setProperty("--cols", cols);
    const heads = el("div", "mg-heads");
    for (const d of dates.slice(0, cols)) heads.append(el("div", null, fmt(d, { weekday: "short" })));
    const grid = el("div", "mg" + (month === null ? " weeks" : ""));
    const list = visible();
    for (const [i, d] of dates.entries()) {
      const cell = dropOn(el("div", "mg-day"), d);
      if (i % cols === 0) cell.classList.add("first");
      if (month !== null && d.getMonth() !== month) cell.classList.add("out");
      if (month === null && d.getDate() === 1) cell.append(el("span", "mg-month", fmt(d, { month: "short" })));
      if (sameDay(d, today())) cell.classList.add("today");
      cell.append(el("span", "n", String(d.getDate())));
      const items = onDay(list, d).sort(dayOrder);
      for (const e of items) {
        const p = tag(el("div", evClass(e, "mg-pill")), e);
        p.style.setProperty("--cal", colorOf(calOf(e)));
        p.append(isTask(e) ? taskBox(e) : el("span", "dot"));
        if (isTask(e)) p.classList.add("task", ...(taskDone(e) ? ["done"] : [])), carry(p, e);
        if (!e.all_day) p.append(el("span", "h", hm(e.s)));
        p.append(isTask(e) ? taskWords(e) : el("span", "tx", e.title));
        p.onclick = (ev) => {
          ev.stopPropagation();
          openPeek(e, p);
        };
        cell.append(p);
      }
      const more = el("span", "mg-more");
      more.hidden = true;
      cell.append(more);
      cell.title = "Open this day";
      cell.onclick = () => {
        ui.cursor = d;
        setView("day");
      };
      grid.append(cell);
    }
    main.append(heads, grid);
    fitBars(grid, month === null ? 8 : 3);
  }

  /// Every day shows the bars its height holds, the rest as "N more" (a click opens
  /// the day). Without a layout to measure, a fixed number.
  function fitBars(grid, room) {
    // Every day is measured before any is changed: the window lays the month out once,
    // not once for every bar left out.
    const days = [...grid.children].map((cell) => ({ cell, bars: [...cell.querySelectorAll(".mg-pill")], more: cell.querySelector(".mg-more") }));
    for (const { more } of days) {
      more.hidden = false;
      more.textContent = "1 more";
    }
    const tall = (x) => x.getBoundingClientRect().height + 2; // with the gap above it
    for (const d of days) {
      const { cell, bars, more } = d;
      d.hid = 0;
      if (!cell.clientHeight) {
        d.hid = Math.max(0, bars.length - room);
        continue;
      }
      let over = cell.scrollHeight - cell.clientHeight - 1;
      if (over <= tall(more)) continue; // all fit, without the "more" line
      while (d.hid < bars.length && over > 0) over -= tall(bars[bars.length - 1 - d.hid++]);
    }
    for (const { bars, more, hid } of days) {
      for (let i = 0; i < hid; i++) bars[bars.length - 1 - i].hidden = true;
      more.hidden = !hid;
      more.textContent = `${hid} more`;
    }
  }

  function renderAgenda(main) {
    const list = visible();
    const box = el("div", "ag");
    const [a] = rangeOf();
    for (let i = 0; i < 21; i++) {
      const d = addDays(a, i);
      const items = onDay(list, d).sort(dayOrder);
      if (!items.length) continue;
      const row = dropOn(el("div", "ag-day"), d);
      const isToday = sameDay(d, today());
      const date = el("div", "ag-date" + (isToday ? " today" : ""), fmt(d, { weekday: "long" }));
      date.append(el("span", "muted", fmt(d, { day: "numeric", month: "long" }) + (isToday ? " · today" : "")));
      const evs = el("div", "ag-list");
      for (const e of items) {
        const r = tag(el("div", evClass(e, "ag-ev")), e);
        r.style.setProperty("--cal", colorOf(calOf(e)));
        const info = el("div");
        info.append(isTask(e) ? taskWords(e) : el("div", "tx", e.title));
        if (isTask(e)) r.classList.add("task", ...(taskDone(e) ? ["done"] : [])), carry(r, e);
        if (e.location) info.append(el("div", "where", e.location));
        r.append(el("span", "h", isTask(e) ? taskSince(e) || "Task" : e.all_day ? "All day" : `${hm(e.s)} – ${hm(e.e)}`), isTask(e) ? taskBox(e) : el("span", "dot"), info);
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

  // ---------- search ----------
  /// Words compared without case or accents.
  const fold = (s) => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const searchWords = () => fold($("cal-search")?.value).split(/\s+/).filter(Boolean);
  /// Whether every word is in the event's title or description.
  const matches = (e, words) => {
    const text = fold(`${e.title}\n${e.notes}`);
    return words.every((w) => text.includes(w));
  };
  /// Every event of the local copy, not only the shown span (read once per search).
  const found = { all: null, loading: null };
  const SEARCH_YEARS = 3;
  function loadAll() {
    if (found.all) return Promise.resolve(found.all);
    if (!found.loading) {
      const from = addDays(today(), -SEARCH_YEARS * 366);
      const to = addDays(today(), SEARCH_YEARS * 366);
      found.loading = invoke("calendar_cached", { from: secs(from), to: secs(to) })
        .then((snap) => (found.all = snap.events.map(norm)))
        .catch(() => (found.all = C.events))
        .finally(() => (found.loading = null));
    }
    return found.loading;
  }
  /// The same events as the views show: hidden calendars and others' events left out.
  const shownOf = (list) =>
    list.filter((e) => {
      const c = calOf(e);
      if (!c || pref(c).hidden) return false;
      return !(involvement(e) === "others" && (pref(c).rule?.others || "hide") === "hide");
    });

  /// A piece of the description around the first word found there, with the words marked.
  function snippet(e, words) {
    const notes = (e.notes || "").replace(/\s+/g, " ").trim();
    const f = fold(notes);
    const at = Math.min(...words.map((w) => f.indexOf(w)).filter((i) => i >= 0));
    if (!isFinite(at) || words.every((w) => fold(e.title).includes(w))) return null;
    const from = Math.max(0, at - 30);
    const text = (from ? "…" : "") + notes.slice(from, from + 120) + (from + 120 < notes.length ? "…" : "");
    return marked(text, words, "snip");
  }
  /// Text with the words found marked (the folded text keeps the same length for Latin letters).
  function marked(text, words, cls) {
    const box = el("div", cls);
    const f = fold(text);
    if (f.length !== text.length) return (box.textContent = text), box;
    const hits = [];
    for (const w of words) for (let i = f.indexOf(w); i >= 0; i = f.indexOf(w, i + 1)) hits.push([i, i + w.length]);
    hits.sort((a, b) => a[0] - b[0]);
    let pos = 0;
    for (const [a, b] of hits) {
      if (a < pos) continue;
      box.append(document.createTextNode(text.slice(pos, a)), el("mark", null, text.slice(a, b)));
      pos = b;
    }
    box.append(document.createTextNode(text.slice(pos)));
    return box;
  }

  function renderSearch(main) {
    const words = searchWords();
    const box = el("div", "ag cal-results");
    if (!found.all) {
      box.append(el("p", "muted cal-none", "Searching…"));
      main.replaceChildren(box);
      loadAll().then(() => searchWords().length && renderMain());
      return;
    }
    const hits = shownOf(found.all).filter((e) => matches(e, words));
    const now = new Date();
    const coming = hits.filter((e) => e.e > now).sort((a, b) => a.s - b.s);
    const past = hits.filter((e) => e.e <= now).sort((a, b) => b.s - a.s);
    const text = $("cal-search").value.trim();
    if (!hits.length) box.append(el("p", "muted cal-none", `No event has “${text}” in the title or the description.`));
    const section = (title, list) => {
      if (!list.length) return;
      box.append(el("div", "cs-head", `${title} · ${list.length}`));
      const evs = el("div", "ag-list");
      evs.style.padding = "0 20px";
      for (const e of list) {
        const r = tag(el("div", evClass(e, "ag-ev cs-ev")), e);
        r.style.setProperty("--cal", colorOf(calOf(e)));
        const day = fmt(e.s, { weekday: "short", day: "numeric", month: "short", ...(e.s.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
        const info = el("div");
        info.append(marked(e.title, words, "cs-title"));
        const snip = snippet(e, words);
        if (snip) info.append(snip);
        else if (e.location) info.append(el("div", "where", e.location));
        r.append(el("span", "h", e.all_day ? day : `${day} · ${hm(e.s)}`), el("span", "dot"), info);
        if (e.meet_url && e.e > now) {
          const j = el("button", "join", "Join");
          j.onclick = (ev) => {
            ev.stopPropagation();
            openUrl(e.meet_url);
          };
          r.append(j);
        } else r.append(el("span"));
        r.title = `${whenText(e)}\nDouble-click to show it in the calendar`;
        r.onclick = () => openPeek(e, r);
        r.ondblclick = () => showInCalendar(e);
        evs.append(r);
      }
      box.append(evs);
    };
    section("Coming", coming);
    section("Past", past);
    main.replaceChildren(box);
  }

  /// Leaves the search for the event's own day in the calendar, with its details open.
  function showInCalendar(e) {
    $("cal-search").value = "";
    showEvent(e);
  }

  // ---------- right click on an event ----------
  const boxEvent = new WeakMap();
  const tag = (node, e) => (boxEvent.set(node, e), node);
  document.addEventListener("contextmenu", (ev) => {
    let n = ev.target;
    while (n && !boxEvent.has(n)) n = n.parentElement;
    if (!n) return;
    ev.preventDefault();
    ev.stopPropagation();
    openEventMenu(boxEvent.get(n), ev.clientX, ev.clientY, n);
  });

  function openEventMenu(e, x, y, anchor) {
    const run = (fn) => () => {
      closeConvMenu();
      fn();
    };
    popMenuAt(x, y, (m) => {
      m.classList.add("ev-menu");
      const c = calOf(e);
      const canEdit = c && !c.read_only;
      m.append(menuButton("calendar", "Details", run(() => openPeek(e, anchor))));
      if (canEdit) m.append(menuButton("compose", "Edit", run(() => openEditor(e))));
      if (writable().length) m.append(menuButton("copy", "Copy to a calendar…", run(() => copyEvent(e))));
      if (searchWords().length && $("cal-main").contains(anchor)) m.append(menuButton("forward", "Show in the calendar", run(() => showInCalendar(e))));
      if (e.meet_url) {
        m.append(
          el("div", "menu-sep"),
          menuButton("video", `Join ${meetName(e)}`, run(() => openUrl(e.meet_url))),
          menuButton("link", "Copy the link", run(() => copyEventLink(e).then(() => toast("Link copied, named after the event", "info")))),
          menuButton("envelope", "Open the email with the link", run(() => openLinkThread(e, x, y))),
        );
      }
      if (canEdit) m.append(el("div", "menu-sep"), menuButton("trash", "Delete", run(() => deleteEvent(e))));
    });
    // Which card the menu is about, while it is open.
    if (anchor?.classList.contains("ev") && !anchor.classList.contains("selected")) {
      anchor.classList.add("selected");
      const off = () => {
        if (ui.selected !== e) anchor.classList.remove("selected");
        document.removeEventListener("pointerdown", off, true);
        document.removeEventListener("keydown", off, true);
      };
      setTimeout(() => {
        document.addEventListener("pointerdown", off, true);
        document.addEventListener("keydown", off, true);
      });
    }
  }

  /// Distinctive words of a meeting link, as the text of an email holds them: the
  /// meeting's number or code rather than the whole address, which emails often break.
  function linkWords(url) {
    let u;
    try {
      u = new URL(url);
    } catch (_) {
      return [];
    }
    const host = u.hostname.toLowerCase();
    const path = u.pathname;
    let m;
    if (host.endsWith("zoom.us") && (m = path.match(/\/(?:j|w|my)\/(\d{6,})/))) return [m[1]];
    if (host === "meet.google.com" && (m = path.match(/^\/([a-z]{3}-[a-z]{4}-[a-z]{3})\b/i))) return [m[1].toLowerCase()];
    if (host.endsWith("teams.microsoft.com") || host.endsWith("teams.live.com")) {
      if ((m = path.match(/meeting_([A-Za-z0-9]{8,})/))) return [m[1].slice(0, 24)];
      if ((m = path.match(/\/meet\/(\d{6,})/))) return [m[1]];
    }
    // Any other link: its longest code, in the address or its query.
    const codes = (path + " " + u.search).match(/[A-Za-z0-9]{6,}/g) || [];
    const best = codes.filter((c) => /\d/.test(c)).sort((a, b) => b.length - a.length)[0];
    return best ? [best.slice(0, 32)] : [];
  }

  /// The newest email of each conversation among those found, newest first.
  function byConversation(entries) {
    const key = (c) => (c.thread_refs?.[0] || c.message_id || "").toLowerCase() || c.uid + "";
    const best = new Map();
    for (const en of entries) {
      const k = key(en.card);
      if (!best.has(k) || en.card.date > best.get(k).card.date) best.set(k, en);
    }
    return [...best.values()].sort((a, b) => b.card.date - a.card.date);
  }

  /// Finds the emails where the meeting's link was written (on this computer first, then
  /// on the server) and opens that conversation; with several, the user picks one.
  async function openLinkThread(e, x, y) {
    const words = linkWords(e.meet_url);
    if (!words.length) return noLinkThread(e);
    const query = { words };
    toast(`Looking for the email with the link of “${e.title}”…`, "info");
    let entries = await invoke("search_local", { query }).catch(() => []);
    if (!entries.length) {
      const folders = typeof state !== "undefined" ? (state.columns || []).map((c) => c.folder) : [];
      try {
        entries = await invoke("search_emails", { query, inBody: true, folders, scope: "main" });
        if (!entries.length) entries = await invoke("search_emails", { query, inBody: true, folders, scope: "rest" });
      } catch (err) {
        $("toast").hidden = true;
        return toast("Could not search the emails: " + err);
      }
    }
    $("toast").hidden = true;
    const threads = byConversation(entries);
    if (!threads.length) return noLinkThread(e);
    if (threads.length === 1) return openThread(threads[0]);
    popMenuAt(x, y, (m) => {
      m.classList.add("ev-menu");
      m.append(el("div", "menu-head", "Emails with the link"));
      for (const t of threads.slice(0, 8)) {
        const b = menuButton("envelope", t.card.subject || "(no subject)", () => {
          closeConvMenu();
          openThread(t);
        });
        const when = new Date(t.card.date * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
        b.querySelector("span").append(el("span", "menu-sub", `${t.card.from || t.card.from_address} · ${when}`));
        m.append(b);
      }
    });
  }

  function noLinkThread(e) {
    toast(`No email holds the link of “${e.title}”`, "info", {
      label: "Search the title",
      run: () => {
        closePeek();
        closeCalendar();
        if (typeof renderFolders === "function") renderFolders();
        $("search").value = e.title;
        startSearch(e.title);
      },
    });
  }

  /// Back to the email, with the conversation open.
  function openThread(t) {
    closePeek();
    closeCalendar();
    if (typeof renderFolders === "function") renderFolders();
    openReader(t.folder, t.card);
  }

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

  const sameAddress = (a, b) => (a || "").toLowerCase() === (b || "").toLowerCase();
  /// Google often gives only an address: the name is in the address book, or on other events.
  function nameOf(email) {
    const known = (p) => p.name && sameAddress(p.email, email);
    const c = (state.contacts || []).find(known);
    if (c) return c.name;
    for (const e of C.events) {
      const a = (e.attendees || []).find(known);
      if (a) return a.name;
    }
    return email;
  }
  /// Who wrote the event, for its details; nothing for my own events on my own calendar.
  function creatorText(e) {
    if (!e.creator) return "";
    if (sameAddress(e.creator, addressOf(e.conn))) return e.i_organize ? "" : "Created by you";
    return "Created by " + (e.creator_name || nameOf(e.creator));
  }

  function openPeek(e, anchor) {
    const c = calOf(e);
    ui.selected = e;
    document.querySelectorAll("#cal-main .selected").forEach((x) => x.classList.remove("selected"));
    if (anchor.classList.contains("ev")) anchor.classList.add("selected");
    const p = $("cal-peek");
    p.style.setProperty("--cal", colorOf(c));
    p.replaceChildren();
    if (isTask(e)) {
      taskPeek(e, anchor, p);
      return placePeek(p, anchor);
    }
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
    const when = line("clock", whenText(e), e.series ? "Repeats" : null);
    if (e.series)
      seriesOf(e)
        .then((S) => S.r && when.lastElementChild.replaceChildren(repeatRules.label(S.r)))
        .catch(() => {});
    const cal = line("calendar", c?.name || "", `${serviceOf(e.conn)} · ${addressOf(e.conn)}${c?.read_only ? " · read only" : ""}`);
    const creator = creatorText(e);
    if (creator) {
      const by = el("div", "muted pk-creator", creator);
      by.title = e.creator;
      cal.append(by);
    }
    const rule = pref(c).rule;
    if (rule) {
      const i = involvement(e);
      const invited = guestOf(e);
      line(
        "people",
        i === "mine" ? (invited && !new RegExp(rule.mine || "^$").test(e.title) ? "Involves you: you are among the guests" : `Involves you: [${rule.letter}] in the title`) : i === "maybe" ? `You may be needed: [${rule.letter.toLowerCase()}] in the title` : `Not yours: no [${rule.letter}] in the title`,
        i === "maybe" ? "Counts as busy when you offer times, unless you turn it off" : i === "others" ? "Never counts when you offer times" : null,
      );
    }
    // The meeting's link is on the Join button: the place shows without it.
    const place = e.meet_url ? e.location.replace(e.meet_url, "").replace(/[\s·,;|–-]+$|^[\s·,;|–-]+/g, "") : e.location;
    if (place) line("place", place);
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
    } else if (e.organizer && !e.i_organize && !(creator && (sameAddress(e.organizer, e.calendar) || sameAddress(e.organizer, e.creator)))) line("people", "Organizer: " + (e.organizer_name || e.organizer));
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
      cp.onclick = () => copyEventLink(e).then(() => toast("Link copied, named after the event", "info"));
      j.append(b, cp);
      p.append(j);
    }
    // Writing an email: the event's link, or its guests, from here.
    if (!$("composer").hidden) {
      const w = el("div", "pk-email");
      if (e.meet_url) {
        const b = el("button", null);
        b.append(icon("link"), document.createTextNode("Put the link in the email"));
        b.title = `Written as “${e.title}”, pointing to the ${meetName(e)} link`;
        b.onclick = async () => {
          closePeek();
          await putLinkInEmail(e);
          toast("The link is in the email", "info");
        };
        w.append(b);
      }
      const have = new Set((e.attendees || []).map((a) => a.email.toLowerCase()));
      const missing = recipientsAsGuests().filter((g) => !have.has(g.email.toLowerCase()));
      if (c && !c.read_only && e.i_organize && missing.length) {
        const b = el("button", null);
        b.append(icon("people"), document.createTextNode(`Invite ${missing.length === 1 ? missing[0].name || missing[0].email : missing.length + " recipients"}`));
        b.title = "Add the email's recipients to this event's guests: the service sends them the invitation";
        b.onclick = () => inviteRecipients(e);
        w.append(b);
      }
      if (w.children.length) p.append(w);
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
    if (writable().length) {
      const cp = el("button", null, "Copy to a calendar…");
      cp.title = "A new event with the same time, place, notes and meeting link, in a calendar you choose";
      cp.onclick = () => copyEvent(e);
      acts.append(cp);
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
    placePeek(p, anchor);
  }
  function placePeek(p, anchor) {
    p.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = 340;
    let left = r.right + 10;
    if (left + w > innerWidth - 10) left = Math.max(10, r.left - w - 10);
    p.style.left = left + "px";
    p.style.top = Math.min(Math.max(10, r.top), innerHeight - p.offsetHeight - 10) + "px";
    // Opened from the keyboard: the keys go on in the popup, and come back to the card.
    peekFrom = anchor;
    if (anchor === document.activeElement) {
      p.tabIndex = -1;
      p.focus();
    }
  }
  let peekFrom = null;

  function closePeek() {
    const p = $("cal-peek");
    if (!p) return;
    const was = !p.hidden;
    const back = was && p.contains(document.activeElement) && peekFrom?.isConnected ? peekFrom : null;
    p.hidden = true;
    ui.selected = null;
    back?.focus();
    if (was && C.stale) {
      C.stale = false;
      setTimeout(renderMain);
    }
    if (was && avail.stale) setTimeout(() => !panelBusy() && renderAvail());
    document.querySelectorAll("#cal-main .selected").forEach((x) => x.classList.remove("selected"));
  }
  document.addEventListener("pointerdown", (ev) => {
    const p = $("cal-peek");
    if (!p.hidden && !p.contains(ev.target) && !ev.target.closest(".ev, .ev-allday, .task, .mg-pill, .ag-ev")) closePeek();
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
        try {
          const at = { conn: e.conn, calendar: e.calendar };
          let all = scope === "all";
          const S = scope === "following" ? await seriesOf(e, true) : null;
          if (S && repeatRules.isFirst(e, S)) all = true;
          if (S && !all) await invoke("calendar_end_series", { ...at, id: e.series, rule: repeatRules.endBefore(S, e) });
          else await invoke("calendar_delete_event", { ...at, id: all && e.series ? e.series : e.id });
          seriesKnown.clear();
          await loadCached();
          renderMain();
          toast(`Deleted “${isTask(e) ? taskText(e) : e.title}”${!e.series || scope === "one" ? "" : all ? " and the rest of the series" : " and the following events"}`, "info");
        } catch (err) {
          toast(saveProblem(err, calOf(e), "delete the event"));
        }
      },
      null,
      "Delete recurring event",
    );
  }

  // ---------- which events of a series ----------
  /// As in Google Calendar: this event, this and the following, or all. Another
  /// repetition (`ruleChanged`) cannot be of one event only.
  function askSeries(e, then, cancel, title = "Edit recurring event", ruleChanged = false) {
    if (!e.series) return then("one");
    const box = $("cal-series");
    const radios = [...box.querySelectorAll("[name=cal-scope]")];
    $("cal-series-q").textContent = title;
    $("cal-series-one").hidden = radios[0].disabled = ruleChanged;
    const first = radios[ruleChanged ? 1 : 0];
    first.checked = true;
    box.hidden = false;
    const done = (scope) => {
      box.hidden = true;
      $("cal-series-form").onsubmit = $("cal-series-cancel").onclick = null;
      scope ? then(scope) : cancel?.();
    };
    $("cal-series-form").onsubmit = (ev) => {
      ev.preventDefault();
      done(radios.find((r) => r.checked).value);
    };
    $("cal-series-cancel").onclick = () => done(null);
    first.focus();
  }

  // ---------- editor ----------
  let editing = null; // the event changed, null for a new one
  let editingDone = null;
  let editingSaved = null; // told of a new event once it is saved
  let invite = null; // a new event from an invitation: { uid, organizer }
  let copying = null; // the event a new one is copied from
  const draft = { cal: "", meet: "none", guests: [], link: "" };
  const calByKey = (k) => C.calendars.find((c) => keyOf(c) === k);
  const defaultCal = () => {
    const k = local.get("cal-default") || C.settings?.default_calendar;
    const c = calByKey(k);
    return c && !c.read_only ? c : writable().find((c) => c.primary) || writable()[0];
  };

  /// A new event like `e`, in the calendar copies went to last (not `e`'s own): its
  /// title is ready to change. Guests are left out, so nobody is invited again.
  function copyEvent(e) {
    const from = keyOf(calOf(e) || {});
    const others = writable().filter((c) => keyOf(c) !== from);
    const to = calByKey(local.get("cal-copy-to"));
    const target = to && !to.read_only && keyOf(to) !== from ? to : others[0] || writable()[0];
    openEditor(null, { s: e.s, e: e.e }, null, {
      title: e.title,
      location: e.location || "",
      notes: e.notes || "",
      all_day: e.all_day,
      meet_url: e.meet_url || "",
      meet_kind: e.meet_kind || "",
      copy: e,
      calendar: target,
    });
  }

  /// `e` an event to change; else a new one with `times` ({ s, e }) and `values`.
  function openEditor(e, times, onClose, values = {}) {
    closePeek();
    if (!e && !writable().length) return toast("None of your calendars can take new events", "info");
    editing = e;
    editingDone = onClose || null;
    editingSaved = values.onSaved || null;
    invite = values.invite || null;
    copying = values.copy || null;
    const c = e ? calOf(e) : values.calendar || defaultCal();
    const src = e || { title: "", location: "", notes: "", attendees: [], all_day: false, ...times, ...values };
    draft.cal = keyOf(c);
    draft.guests = (src.attendees || []).filter((a) => !a.me).map((a) => ({ name: a.name, email: a.email }));
    draft.link = src.meet_url || "";
    const own = src.meet_url && !invite && !copying && ((c.meet === "teams" && src.meet_kind === "teams") || (c.meet === "meet" && src.meet_kind === "meet"));
    draft.meet = !src.meet_url ? (values.meet && c.meet ? values.meet : "none") : own ? "auto" : "link";
    draft.orig = { notes: src.notes || "", guests: JSON.stringify(draft.guests), link: draft.link, meet: draft.meet, cal: draft.cal, title: src.title, location: src.location || "" };
    $("ev-heading").textContent = e ? "Edit event" : invite ? "Add the invitation" : copying ? "Copy the event" : "New event";
    $("ev-title").value = src.title || "";
    $("ev-date").value = dayKey(src.s);
    $("ev-start").value = hm(src.s);
    $("ev-end").value = src.all_day ? hm(src.s) : hm(src.e);
    $("ev-date-end").value = dayKey(src.all_day ? addDays(src.e, -1) : src.e);
    $("ev-allday").checked = !!src.all_day;
    openRepeat(e);
    $("ev-where").value = src.location || "";
    $("ev-link").value = draft.meet === "link" ? draft.link : "";
    $("ev-notes").value = src.notes || "";
    $("ev-delete").hidden = !e;
    $("ev-invite-note").hidden = !invite;
    $("ev-copy-note").hidden = !copying;
    if (copying) {
      const from = calOf(copying);
      $("ev-copy-note").textContent = `Copied from ${from?.name || "another calendar"} · ${serviceOf(copying.conn)}. Guests are not copied, so nobody gets a new invitation.`;
    }
    renderCalPick();
    renderMeet();
    renderGuests();
    paintAllDay();
    checkConflict();
    tagHint();
    $("cal-editor").hidden = false;
    $("ev-title").focus();
    if (copying) $("ev-title").setSelectionRange($("ev-title").value.length, $("ev-title").value.length);
  }

  // ---------- how the event repeats ----------
  const formDay = () => repeatRules.dayNo(fromKey($("ev-date").value || dayKey(today())));

  /// `draft.rep`: { r: the rule or null, day: the day it was written for, changed: by
  /// hand, raw: a rule that is only kept, loading }.
  function openRepeat(e) {
    const rep = (draft.rep = { r: null, day: formDay(), changed: false, loading: !!e?.series });
    renderRepeat();
    if (!e?.series) return;
    seriesOf(e, true)
      .then((S) => {
        if (draft.rep !== rep) return;
        Object.assign(rep, { r: S.r, raw: S.r ? "" : S.raw, loading: false });
        // The date may have been changed meanwhile.
        rep.day = repeatRules.dayNo(e.s);
        repeatFollowsDate();
      })
      .catch(() => {
        if (draft.rep !== rep) return;
        $("ev-repeat").title = "How it repeats could not be read: try again when the connection is back";
      });
  }

  function renderRepeat() {
    const sel = $("ev-repeat");
    const { r, raw, loading } = draft.rep;
    sel.replaceChildren();
    const add = (text, value) => {
      const o = el("option", null, text);
      o.value = value;
      sel.append(o);
      return o;
    };
    sel.title = "";
    sel.disabled = !!loading;
    if (loading) return add("Repeats", "kept");
    add("Does not repeat", "");
    const list = repeatRules.presets(formDay());
    list.forEach((p, i) => add(p.text, String(i)));
    const at = r ? list.findIndex((p) => repeatRules.same(p.r, r)) : -1;
    if (raw || (r && at < 0)) add(raw ? "Custom, set on the calendar's own page" : repeatRules.label(r), "kept");
    add("Custom…", "custom");
    sel.value = raw ? "kept" : !r ? "" : at < 0 ? "kept" : String(at);
  }

  /// "Weekly on Wednesday" becomes "Weekly on Thursday" when the date does.
  function repeatFollowsDate() {
    const rep = draft.rep;
    const day = formDay();
    if (rep.r && day !== rep.day) rep.r = repeatRules.move(rep.r, rep.day, day);
    rep.day = day;
    renderRepeat();
  }

  function pickRepeat() {
    const v = $("ev-repeat").value;
    if (v === "kept") return;
    if (v === "custom") return openCustomRepeat();
    setRepeat(v === "" ? null : repeatRules.presets(formDay())[v].r);
  }
  function setRepeat(r) {
    Object.assign(draft.rep, { r, raw: "", changed: true });
    renderRepeat();
  }

  let custom = null; // { days, month: the ways to say the day of the month }
  function openCustomRepeat() {
    const { NAMES, NTH, dateOf, key } = repeatRules;
    const day = formDay();
    const { d, w } = dateOf(day);
    const r = draft.rep.r || { freq: "WEEKLY", interval: 1, days: [w] };
    custom = { days: new Set(r.days || [w]), month: [{ monthday: d }] };
    if (repeatRules.nthOf(day) < 5) custom.month.push({ nth: repeatRules.nthOf(day), wd: w });
    if (repeatRules.isLast(day)) custom.month.push({ nth: -1, wd: w });
    $("rep-interval").value = r.interval;
    $("rep-freq").value = r.freq;
    $("rep-month").replaceChildren(
      ...custom.month.map((m, i) => {
        const o = el("option", null, `Monthly on ${m.nth ? `the ${NTH[m.nth]} ${NAMES[m.wd]}` : `day ${m.monthday}`}`);
        o.value = i;
        return o;
      }),
    );
    $("rep-month").value = Math.max(0, r.freq === "MONTHLY" ? custom.month.findIndex((m) => m.nth === r.nth) : 0);
    const end = r.count ? "count" : r.until !== undefined ? "until" : "never";
    document.querySelector(`[name=rep-end][value=${end}]`).checked = true;
    $("rep-until").min = key(day);
    $("rep-until").value = r.until !== undefined ? key(r.until) : "";
    $("rep-count").value = r.count || "";
    paintCustomRepeat();
    $("cal-repeat").hidden = false;
    $("rep-interval").select();
  }

  function paintCustomRepeat() {
    const n = Number($("rep-interval").value) || 1;
    const freq = $("rep-freq").value;
    for (const o of $("rep-freq").options) o.textContent = o.textContent.replace(/s$/, "") + (n === 1 ? "" : "s");
    $("rep-week").hidden = freq !== "WEEKLY";
    $("rep-month").hidden = freq !== "MONTHLY";
    $("rep-days").replaceChildren(
      ...[1, 2, 3, 4, 5, 6, 0].map((d) => {
        const b = el("button", null, repeatRules.NAMES[d][0]);
        b.type = "button";
        b.title = repeatRules.NAMES[d];
        b.dataset.day = d;
        b.setAttribute("aria-label", repeatRules.NAMES[d]);
        b.setAttribute("aria-pressed", String(custom.days.has(d)));
        b.onclick = () => {
          // At least one day stays.
          if (custom.days.has(d) && custom.days.size > 1) custom.days.delete(d);
          else custom.days.add(d);
          b.setAttribute("aria-pressed", String(custom.days.has(d)));
        };
        return b;
      }),
    );
    // The ends Google proposes, until one is written.
    const day = fromKey($("ev-date").value || dayKey(today()));
    const [months, times] = { DAILY: [1, 30], WEEKLY: [3, 13], MONTHLY: [12, 12], YEARLY: [60, 5] }[freq];
    if (!$("rep-until").value || $("rep-until").dataset.proposed === $("rep-until").value) {
      $("rep-until").value = $("rep-until").dataset.proposed = dayKey(new Date(day.getFullYear(), day.getMonth() + months, day.getDate()));
    }
    if (!$("rep-count").value || $("rep-count").dataset.proposed === $("rep-count").value) $("rep-count").value = $("rep-count").dataset.proposed = String(times);
    const end = document.querySelector("[name=rep-end]:checked").value;
    $("rep-until").disabled = end !== "until";
    $("rep-count").disabled = end !== "count";
    $("rep-until").required = end === "until";
    $("rep-count").required = end === "count";
  }

  function closeCustomRepeat() {
    $("cal-repeat").hidden = true;
    renderRepeat();
    $("ev-repeat").focus();
  }
  function saveCustomRepeat(ev) {
    ev.preventDefault();
    const { m, d } = repeatRules.dateOf(formDay());
    const freq = $("rep-freq").value;
    const r = { freq, interval: Math.max(1, Math.round(Number($("rep-interval").value) || 1)) };
    if (freq === "WEEKLY") r.days = repeatRules.inOrder([...custom.days]);
    if (freq === "MONTHLY") Object.assign(r, custom.month[$("rep-month").value]);
    if (freq === "YEARLY") Object.assign(r, { month: m, monthday: d });
    const end = document.querySelector("[name=rep-end]:checked").value;
    if (end === "count") r.count = Math.max(1, Math.round(Number($("rep-count").value) || 1));
    if (end === "until") r.until = repeatRules.dayNo(fromKey($("rep-until").value));
    setRepeat(r);
    closeCustomRepeat();
  }

  function closeEditor() {
    $("cal-editor").hidden = true;
    if (C.stale) setTimeout(() => ((C.stale = false), renderMain()));
    $("ev-suggest").hidden = true;
    editingDone?.();
    editingDone = null;
    editingSaved = null;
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
    // Saying what Save does: a change of calendar moves the event.
    const c = calByKey(draft.cal);
    const moving = editing && draft.cal !== draft.orig.cal;
    $("ev-move-note").hidden = !moving;
    if (moving)
      $("ev-move-note").firstElementChild.textContent = draft.guests.length
        ? `Moves the event to ${c.name}: the guests get a new invitation, and a cancellation of the old one.`
        : `Moves the event to ${c.name}: it leaves ${calOf(editing)?.name || "its calendar"}.`;
    $("ev-save").textContent = moving ? `Move to ${c.name}` : copying ? `Copy to ${c.name}` : "Save";
  }

  /// From "move" to "copy", keeping what was typed: the original stays where it is.
  function makeCopyInstead() {
    copying = editing;
    editing = null;
    draft.guests = [];
    if (draft.meet === "auto" && draft.link) draft.meet = "link";
    $("ev-heading").textContent = "Copy the event";
    $("ev-copy-note").hidden = false;
    $("ev-copy-note").textContent = `Copied from ${calOf(copying)?.name || "another calendar"} · ${serviceOf(copying.conn)}. Guests are not copied, so nobody gets a new invitation.`;
    renderCalPick();
    renderMeet();
    renderGuests();
    checkConflict();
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
    const hits = visible().filter((x) => x !== copying && !(editing && x.id === editing.id && x.conn === editing.conn) && busyFor(x) && !x.all_day && x.s < t.e && x.e > t.s);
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
      meet: editing && draft.meet === "link" && link === draft.orig.link && draft.orig.meet === "link" && !moved ? "keep" : draft.meet,
      link: draft.meet === "link" ? link : "",
      repeat: null,
      ical_uid: invite?.uid || null,
      organizer: invite?.organizer || null,
      has_meet: !!editing && !moved && draft.orig.meet === "auto",
    };
    const where = `${c.name} · ${serviceOf(c.conn)}`;
    const wasCopy = !!copying;
    const { r, changed } = draft.rep;
    const chosen = changed ? r : undefined;
    const run = async (scope) => {
      $("ev-save").disabled = true;
      try {
        let created = null;
        if (!editing || moved) {
          created = await invoke("calendar_save_event", { conn: c.conn, calendar: c.id, change: {}, input: { ...input, ...repeatRules.fresh(t, r) } });
          if (moved) await invoke("calendar_delete_event", { conn: editing.conn, calendar: editing.calendar, id: editing.id });
          if (copying) local.set("cal-copy-to", draft.cal);
          else if (!editing) local.set("cal-default", draft.cal);
        } else {
          await saveChange(editing, t, scope, input, chosen);
        }
        const saved = !editing && editingSaved;
        closeEditor();
        await loadCached();
        if (saved) return saved(created, c);
        if (isOpen()) {
          ui.cursor = t.s;
          render();
        }
        if (wasCopy && created?.id)
          toast(`Copied to ${where}`, "info", {
            label: "Undo",
            run: async () => {
              await invoke("calendar_delete_event", { conn: c.conn, calendar: c.id, id: created.id }).catch((err) => toast(saveProblem(err, c, "remove the copy")));
              await loadCached();
              if (isOpen()) render();
            },
          });
        else toast(moved ? `Moved to ${where}` : `${wasCopy ? "Copied to" : "Saved in"} ${where}${input.meet === "auto" && !input.has_meet ? ` with a ${meetShort(c)} link` : ""}`, "info");
        refreshInvite();
      } catch (err) {
        toast(saveProblem(err, c, "save the event") + " Your event is still here.");
      } finally {
        $("ev-save").disabled = false;
      }
    };
    if (editing && !moved) askSeries(editing, run, null, undefined, changed);
    else run("one");
  }

  /// What went wrong, in words, with what to do next.
  function saveProblem(err, c, what) {
    // Said here, not by the service.
    if (err instanceof Error) return `Could not ${what}: ${err.message}.`;
    const text = String(err);
    const service = serviceOf(c?.conn || "");
    if (/network|offline|connect|timed? ?out|dns|resolve/i.test(text)) return `Could not ${what}: you seem to be offline. Try again when the connection is back.`;
    if (/401|unauthori[sz]ed|invalid_grant|sign in|expired|token/i.test(text)) return `Could not ${what}: ${service} asks you to sign in again, in Settings → Calendar.`;
    if (/403|forbidden|permission|access denied|read.?only/i.test(text)) return `Could not ${what}: ${service} does not let you change this calendar.`;
    return `Could not ${what}. ${service} said: ${text}`;
  }

  // ---------- one calendar's settings: color, and which events involve you ----------
  let rulesCal = null;
  let rulesDraft = {};
  let colorDraft = "";
  /// Colors to pick from, readable on light and dark; "" keeps the service's.
  const CAL_COLORS = ["", "#4f8fd6", "#3e9bb0", "#43a07a", "#8ba83a", "#d08a2c", "#d0574f", "#c45f9b", "#8a6fd1", "#8a8f98"];
  function paintColors() {
    const box = $("cal-color-list");
    box.replaceChildren();
    for (const col of CAL_COLORS) {
      const b = el("button", "cal-color" + (col ? "" : " service"));
      b.type = "button";
      b.setAttribute("role", "radio");
      const on = col === colorDraft;
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on ? 0 : -1;
      b.style.setProperty("--cal", col || rulesCal.color || "#4f8fd6");
      const name = col ? col : `As in ${serviceOf(rulesCal.conn)}`;
      b.title = name;
      b.setAttribute("aria-label", name);
      b.append(el("span", "dot"));
      if (!col) b.append(el("span", null, `As in ${serviceOf(rulesCal.conn)}`));
      b.onclick = () => {
        colorDraft = col;
        paintColors();
        box.querySelector('[aria-checked="true"]').focus();
      };
      b.onkeydown = (ev) => {
        const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[ev.key];
        if (!d) return;
        ev.preventDefault();
        const i = (CAL_COLORS.indexOf(colorDraft) + d + CAL_COLORS.length) % CAL_COLORS.length;
        colorDraft = CAL_COLORS[i];
        paintColors();
        box.querySelector('[aria-checked="true"]').focus();
      };
      box.append(b);
    }
  }
  function openRules(c) {
    rulesCal = c;
    rulesDraft = structuredClone(pref(c).rule || { letter: "", mine: "", maybe: "", invited: true, others: "hide" });
    colorDraft = CAL_COLORS.includes(pref(c).color || "") ? pref(c).color || "" : "";
    if (pref(c).color && !colorDraft) CAL_COLORS.push(pref(c).color), (colorDraft = pref(c).color);
    $("rules-title").textContent = `${c.name} settings`;
    $("rules-on").checked = !!pref(c).rule;
    paintColors();
    $("rules-letter").value = rulesDraft.letter;
    $("rules-mine").value = rulesDraft.mine;
    $("rules-maybe").value = rulesDraft.maybe;
    $("rules-invited").checked = rulesDraft.invited;
    for (const r of document.querySelectorAll("[name=rules-others]")) r.checked = r.value === (rulesDraft.others || "hide");
    $("rules-advanced").open = false;
    paintRules();
    $("cal-rules").hidden = false;
    $("cal-color-list").querySelector('[aria-checked="true"]').focus();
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
    const on = $("rules-on").checked;
    $("rules-fields").hidden = !on;
    $("rules-save").disabled = on && (!!bad || !rulesDraft.mine);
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
        if (k === "mine" && rulesDraft.invited && guestOf(e)) r.append(el("span", "rp-why", "guest"));
        col.append(r);
      }
      if (!groups[k].length) col.append(el("div", "rp-none", "None"));
      box.append(col);
    }
  }

  // ---------- toolbar and keys ----------
  function toggleWeekends() {
    C.settings.hide_weekends = showWeekends();
    saveSettings();
    render();
  }
  function setView(v) {
    $("cal-search").value = "";
    ui.view = v;
    local.set("cal-view", v);
    render();
  }
  function go(d) {
    $("cal-search").value = "";
    ui.cursor = startOfDay(d);
    miniMonth = new Date(d.getFullYear(), d.getMonth(), 1);
    render();
  }
  function step(n) {
    const c = ui.cursor;
    go(ui.view === "month" ? new Date(c.getFullYear(), c.getMonth() + n, 1) : addDays(c, n * (ui.view === "day" ? 1 : ui.view === "agenda" ? 21 : ui.view === "2weeks" ? 14 : 7)));
  }
  function newEvent() {
    const s = new Date();
    s.setMinutes(s.getMinutes() < 30 ? 30 : 60, 0, 0);
    const start = ui.view === "day" && !sameDay(ui.cursor, today()) ? at(ui.cursor, C.settings?.work_from || "09:00") : s;
    openEditor(null, { s: start, e: new Date(+start + 3600000) });
  }
  const dialogOpen = () => !$("cal-editor").hidden || !$("cal-rules").hidden || !$("cal-series").hidden || !$("cal-repeat").hidden;

  // ---------- the composer: when you are free ----------
  const avail = { len: 0, picked: [], counted: null, weekends: new Set(), span: 0, stale: false };
  function countedDefault() {
    return new Set(C.calendars.filter((c) => !pref(c).not_busy && (!c.read_only || pref(c).rule)).map(keyOf));
  }
  /// The panel sits beside the email being written, or beside the one being read
  /// (`inReader`): there it shows the days without answering, and offers the times
  /// in the quick reply or in a new reply.
  const availInReader = () => $("avail").parentElement === $("reader-article");
  async function showAvail(on, inReader = false) {
    const host = $(inReader ? "reader-article" : "compose-form");
    if (on && $("avail").parentElement !== host) host.append($("avail"));
    $("avail").hidden = !on;
    $("compose-form").classList.toggle("with-avail", on && !inReader);
    $("reader-article").classList.toggle("with-avail", on && inReader);
    $("avail-toggle").setAttribute("aria-pressed", String(on && !inReader));
    $("reader-avail").setAttribute("aria-pressed", String(on && inReader));
    $("quick-reply-avail").setAttribute("aria-pressed", String(on && inReader));
    if (!inReader) local.set("avail-open", on ? "1" : "");
    if (!on) return closeAvailMenu();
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
  const toggleReaderAvail = () => showAvail(!availInReader() || $("avail").hidden, true);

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

  /// Working hours of the panel, in minutes.
  function workSpan() {
    const [fh, fm] = $("wh-from").value.split(":").map(Number);
    const [th, tm] = $("wh-to").value.split(":").map(Number);
    return [fh * 60 + fm, Math.max(fh * 60 + fm + 60, th * 60 + tm)];
  }
  const PANEL_HOUR = 40; // px per working hour beside the email
  const pickKey = (day, a, b) => `${dayKey(day)} ${a} ${b}`;
  const pickOf = (k) => {
    const [d, a, b] = k.split(" ");
    return { day: fromKey(d), a: +a, b: +b };
  };
  /// The panel is busy under the user's hands: a drag, a menu or the peek.
  const panelBusy = () => !!document.querySelector("#avail-days .dragging, #avail-days .ad-pick.ghost, .avail-menu") || !$("cal-peek").hidden;

  /// The calendar beside the email: one day at a time, like the Day view, the days
  /// following each other going down; the weekend folds into a line.
  function renderAvail() {
    if (!connected()) return renderAvailEmpty();
    for (const b of document.querySelectorAll("[data-len]")) {
      b.classList.toggle("active", +b.dataset.len === avail.len);
      b.setAttribute("aria-checked", String(+b.dataset.len === avail.len));
    }
    const counting = C.calendars.filter((c) => !c.read_only || pref(c).rule).length;
    $("avail-more").textContent = `Working hours ${$("wh-from").value.replace(/^0/, "")}–${$("wh-to").value.replace(/^0/, "")} · ${avail.counted.size === counting ? "all calendars count" : avail.counted.size + " of " + counting + " calendars count"}`;
    if (!$("avail-settings").hidden) renderAvailCals();
    avail.stale = false;
    const [from, to] = workSpan();
    const box = $("avail-days");
    const keepScroll = box.scrollTop;
    box.replaceChildren();
    const list = visible();
    const now = new Date();
    const first = today();
    avail.span ||= 42;
    for (let i = 0; i < avail.span; i++) {
      const d = addDays(first, i);
      if (!isWorkday(d) && !avail.weekends.has(dayKey(d))) {
        // Days off in a row: one line, opened with a click.
        if (i > 0 && !isWorkday(addDays(d, -1)) && !avail.weekends.has(dayKey(addDays(d, -1)))) continue;
        let last = d;
        while (!isWorkday(addDays(last, 1)) && !avail.weekends.has(dayKey(addDays(last, 1))) && i + Math.round((addDays(last, 1) - d) / DAY) < avail.span) last = addDays(last, 1);
        const span = [];
        for (let x = d; x <= last; x = addDays(x, 1)) span.push(x);
        const titles = [...new Set(span.flatMap((x) => onDay(list, x).map((e) => e.title)))];
        const fold = el("button", "ad-fold");
        fold.type = "button";
        const dayName = (x) => `${fmt(x, { weekday: "short" })} ${x.getDate()}`;
        const label = (span.length > 1 ? `${dayName(d)} – ${dayName(last)}` : dayName(d)) + " " + fmt(last, { month: "short" });
        fold.append(icon("chevron"), el("span", null, label), el("span", "muted", titles.length ? titles.join(" · ") : "nothing"));
        fold.title = "Open these days";
        fold.dataset.day = dayKey(d);
        fold.onclick = () => {
          span.forEach((x) => avail.weekends.add(dayKey(x)));
          renderAvail();
        };
        box.append(fold);
        continue;
      }
      box.append(availDay(d, list, from, to, now));
    }
    const more = el("button", "ad-more link-btn", "Show more days");
    more.type = "button";
    more.onclick = () => {
      avail.span += 28;
      renderAvail();
    };
    box.append(more);
    box.scrollTop = keepScroll;
    renderOffered();
  }

  /// One day beside the email: its name, its all-day events, and its hours.
  function availDay(d, list, from, to, now) {
    const row = el("section", "ad");
    row.dataset.day = dayKey(d);
    const head = el("div", "ad-head");
    head.append(el("span", "ad-name" + (sameDay(d, now) ? " today" : ""), (sameDay(d, now) ? "Today · " : "") + fmt(d, { weekday: "short", day: "numeric", month: "short" })));
    const timed = list.filter((e) => !e.all_day && e.s < addDays(d, 1) && e.e > d);
    const allDay = onDay(list, d).filter((e) => e.all_day && !isTask(e));
    const holiday = allDay.find((e) => isHolidayCal(calOf(e)));
    if (!isWorkday(d)) {
      const fold = el("button", "icon-btn ad-refold");
      fold.type = "button";
      fold.title = "Fold the days off again";
      fold.append(icon("chevron"));
      fold.onclick = () => {
        for (let x = d; !isWorkday(x); x = addDays(x, -1)) avail.weekends.delete(dayKey(x));
        for (let x = addDays(d, 1); !isWorkday(x); x = addDays(x, 1)) avail.weekends.delete(dayKey(x));
        renderAvail();
      };
      head.append(fold);
    }
    // The free working time left, as a quick read.
    let busy = 0;
    for (const e of timed.filter((e) => avail.counted.has(keyOf(calOf(e) || {})) && busyFor(e))) {
      const a = Math.max(from, e.s < d ? 0 : minutes(e.s));
      const b = Math.min(to, e.e >= addDays(d, 1) ? 24 * 60 : minutes(e.e));
      if (b > a) busy += b - a;
    }
    const start = sameDay(d, now) ? Math.max(from, Math.min(to, minutes(now))) : from;
    const free = Math.max(0, to - start - busy);
    head.append(el("span", "ad-free", holiday ? holiday.title : free ? `${free >= 60 ? Math.floor(free / 60) + " h" : ""}${free % 60 ? (free >= 60 ? " " : "") + (free % 60) + " min" : ""} free` : "no free time"));
    row.append(head);
    if (allDay.length) {
      const a = el("div", "ad-allday");
      for (const e of allDay) {
        const p = tag(el("div", evClass(e, "ev-allday"), e.title), e);
        p.style.setProperty("--cal", colorOf(calOf(e)));
        p.onclick = (ev) => openPeek(e, ev.currentTarget);
        a.append(p);
      }
      row.append(a);
    }
    const sc = makeScale([d], list, from, to, PANEL_HOUR);
    const grid = el("div", "ad-grid");
    const hours = el("div", "tg-hours");
    for (let h = 0; h < 24; h++) {
      const lbl = el("div", "tg-hour" + (sc.full[h] ? "" : " small"), h && sc.full[h] ? `${pad(h)}:00` : "");
      lbl.style.height = sc.size[h] + "px";
      hours.append(lbl);
    }
    for (let h = 0; h < 24; h++) {
      if (sc.full[h] || (h && !sc.full[h - 1])) continue;
      let end = h;
      while (end < 24 && !sc.full[end]) end++;
      if (end - h < 2) continue;
      const band = el("div", "tg-band", `${pad(h)}–${pad(end % 24)}`);
      band.style.cssText = `top:${sc.tops[h]}px;height:${sc.tops[end] - sc.tops[h]}px`;
      hours.append(band);
    }
    const col = el("div", "tg-col");
    col.style.height = sc.tops[24] + "px";
    const offA = el("div", "off");
    offA.style.cssText = `top:0;height:${sc.y(from)}px`;
    const offB = el("div", "off");
    offB.style.cssText = `top:${sc.y(to)}px;bottom:0`;
    col.append(offA, offB);
    for (let h = 1; h < 24; h++) {
      if (!sc.full[h] && !sc.full[h - 1]) continue;
      const line = el("div", "tg-line");
      line.style.top = sc.tops[h] + "px";
      col.append(line);
    }
    if (sameDay(d, now)) {
      const past = el("div", "ad-past");
      past.style.height = sc.y(minutes(now)) + "px";
      const line = el("div", "now-line");
      line.style.top = sc.y(minutes(now)) + "px";
      col.append(past, line);
    }
    for (const spot of placeEvents(timed, d, sc)) {
      const { e } = spot;
      const c = calOf(e);
      const box = eventBox(spot);
      const canMove = c && !c.read_only && sameDay(e.s, d) && sameDay(e.s, new Date(+e.e - 1));
      if (canMove) {
        const grip = el("div", "grip");
        box.append(grip);
        grip.addEventListener("pointerdown", (ev) => startDrag(ev, e, box, "resize", [d], { cols: [col], sc }));
      }
      box.addEventListener("pointerdown", (ev) => {
        if (ev.target.classList.contains("grip")) return;
        startDrag(ev, e, box, canMove ? "move" : "none", [d], { cols: [col], sc });
      });
      col.append(box);
    }
    for (const k of avail.picked.filter((k) => k.startsWith(dayKey(d) + " "))) {
      const p = pickOf(k);
      const blk = el("button", "ad-pick", `${minText(p.a)}–${minText(p.b)}`);
      blk.type = "button";
      blk.style.top = sc.y(p.a) + "px";
      blk.style.height = Math.max(14, sc.y(p.b) - sc.y(p.a) - 2) + "px";
      blk.append(el("span", "ad-tag", "offered"));
      blk.title = "Offered in the email: click to leave it out";
      blk.onclick = (ev) => {
        ev.stopPropagation();
        avail.picked = avail.picked.filter((x) => x !== k);
        renderAvail();
      };
      col.append(blk);
    }
    col.addEventListener("pointerdown", (ev) => {
      if (ev.target !== col && !ev.target.matches(".off, .tg-line, .ad-past")) return;
      pickOnDay(ev, col, d, sc);
    });
    grid.append(hours, col);
    row.append(grid);
    return row;
  }

  /// Dragging on an empty part of a day: a time, and what to do with it.
  function pickOnDay(ev, col, day, sc) {
    if (ev.button !== 0) return;
    ev.preventDefault();
    closePeek();
    closeAvailMenu();
    const at = (y) => Math.max(0, Math.min(24 * 60, snap(sc.min(y - col.getBoundingClientRect().top))));
    const a0 = Math.min(24 * 60 - 15, Math.floor(sc.min(ev.clientY - col.getBoundingClientRect().top) / 15) * 15);
    let a = a0;
    let b = Math.min(24 * 60, a0 + avail.len);
    let dragged = false;
    const ghost = el("div", "ad-pick ghost");
    col.append(ghost);
    const paint = () => {
      ghost.style.top = sc.y(a) + "px";
      ghost.style.height = Math.max(14, sc.y(b) - sc.y(a) - 2) + "px";
      ghost.textContent = `${minText(a)}–${minText(b)}`;
    };
    paint();
    const move = (m) => {
      if (!dragged && Math.abs(m.clientY - ev.clientY) < 4) return;
      dragged = true;
      const y = at(m.clientY);
      [a, b] = y >= a0 ? [a0, Math.max(y, a0 + 15)] : [y, a0 + 15];
      paint();
    };
    const drop = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
    };
    holdPointer(() => (drop(), ghost.remove()));
    const up = () => {
      drop();
      pickMenu(ghost, day, a, b);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  }

  function closeAvailMenu() {
    document.querySelectorAll(".avail-menu").forEach((m) => m.remove());
    document.querySelectorAll("#avail-days .ad-pick.ghost").forEach((g) => g.remove());
    if (avail.stale) renderAvail();
  }

  /// A small menu by the panel, at the height of what it is about.
  function availMenu(anchor, title, sub) {
    const m = el("div", "avail-menu");
    m.setAttribute("role", "menu");
    const head = el("div", "am-head");
    head.append(el("b", null, title), el("span", null, sub));
    m.append(head);
    document.body.append(m);
    const r = anchor.getBoundingClientRect();
    const side = $("avail").getBoundingClientRect();
    m.style.left = Math.max(10, side.left - m.offsetWidth - 8) + "px";
    m.style.top = Math.min(Math.max(10, r.top), innerHeight - m.offsetHeight - 10) + "px";
    const item = (ic, label, hint, run) => {
      const b = el("button", "am-item");
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.append(icon(ic), el("span", null, label));
      if (hint) b.append(el("small", null, hint));
      b.onclick = run;
      m.append(b);
      m.style.top = Math.min(Math.max(10, r.top), innerHeight - m.offsetHeight - 10) + "px";
      return b;
    };
    return { m, item };
  }

  function pickMenu(ghost, day, a, b) {
    const clash = busyCount(day, a, b);
    const { m, item } = availMenu(ghost, `${fmt(day, { weekday: "short", day: "numeric", month: "short" })}, ${minText(a)}–${minText(b)}`, +day + a * 60000 < Date.now() ? "This time has already passed" : clash ? `Overlaps ${clash} of your events` : "Free in the calendars that count");
    item("plus", "Offer this time", "listed below", () => {
      avail.picked = [...avail.picked.filter((k) => k !== pickKey(day, a, b)), pickKey(day, a, b)];
      closeAvailMenu();
      renderAvail();
    });
    const c = defaultCal();
    item("video", `Create event${c && meetShort(c) ? " with " + meetShort(c) : ""}…`, recipientsAsGuests().length ? "recipients invited" : "", () => {
      closeAvailMenu();
      eventAt(new Date(+day + a * 60000), new Date(+day + b * 60000));
    }).disabled = !writable().length;
    item("clock", "Hold it as tentative", "no one invited", () => {
      closeAvailMenu();
      holdTimes([pickKey(day, a, b)]);
    }).disabled = !c;
    m.append(el("div", "menu-sep"));
    item("close", "Cancel", "Esc", closeAvailMenu);
    m.querySelector(".am-item")?.focus();
  }
  const busyCount = (day, a, b) => {
    const s = new Date(+day + a * 60000);
    const e = new Date(+day + b * 60000);
    return C.events.filter((x) => avail.counted.has(keyOf(calOf(x) || {})) && busyFor(x) && !x.all_day && x.s < e && x.e > s).length;
  };
  document.addEventListener("pointerdown", (ev) => {
    if (document.querySelector(".avail-menu") && !ev.target.closest(".avail-menu")) closeAvailMenu();
  });

  /// The times offered, under the days.
  function renderOffered() {
    const box = $("avail-chips");
    box.replaceChildren();
    for (const k of [...avail.picked].sort()) {
      const p = pickOf(k);
      const chip = el("button", "chip-btn", `${fmt(p.day, { weekday: "short", day: "numeric" })} · ${minText(p.a)}–${minText(p.b)}`);
      chip.type = "button";
      chip.append(icon("close"));
      chip.title = "Leave it out";
      chip.onclick = () => {
        avail.picked = avail.picked.filter((x) => x !== k);
        renderAvail();
      };
      box.append(chip);
    }
    const n = avail.picked.length;
    $("avail-tray-label").textContent = n ? `${n} time${n === 1 ? "" : "s"} offered` : "Drag on a free part of a day to offer it or make an event (the right edge of a day takes busy times too)";
    $("avail-insert").disabled = !n;
    const where = !availInReader() ? "the email" : $("quick-reply").hidden ? null : "the reply";
    $("avail-insert").textContent = !where ? (n ? `Reply with ${n === 1 ? "it" : "them"}` : "Reply with them") : n ? `Put ${n === 1 ? "it" : "them"} in ${where}` : `Put in ${where}`;
    $("avail-hold").disabled = !defaultCal();
  }

  /// The email's recipients, as guests of an event.
  function recipientsAsGuests() {
    if (typeof splitAddresses !== "function" || $("composer").hidden) return [];
    const out = [];
    for (const { name, email } of splitAddresses([recipientValue("compose-to"), recipientValue("compose-cc")].join(",")))
      if (email.includes("@") && !out.some((g) => g.email.toLowerCase() === email.toLowerCase())) out.push({ name, email });
    return out;
  }

  /// Puts text in the email where the cursor is.
  function putInEmail(text) {
    if (compose.rich) {
      restoreRich();
      document.execCommand("insertText", false, text);
    } else {
      const b = $("compose-body");
      const before = b.value.slice(0, b.selectionStart ?? b.value.length);
      insertText(b, (before && !before.endsWith("\n") ? "\n\n" : "") + text);
    }
  }

  /// An event's link in the email, written as the event's title. Plain text cannot hold
  /// a named link, so the email turns to rich text first; Markdown writes [title](link).
  async function putLinkInEmail(e, before = "") {
    if (!e.meet_url) return;
    if (compose.markdown) return putInEmail(`${before}[${e.title.replace(/[[\]]/g, "")}](${e.meet_url})\n`);
    let switched = false;
    if (!compose.rich) {
      // Only this email: the format chosen for new emails stays.
      const usual = local.get("composeFormat");
      await setFormat("rich");
      if (usual == null) localStorage.removeItem("composeFormat");
      else local.set("composeFormat", usual);
      switched = true;
    }
    restoreRich();
    const a = document.createElement("a");
    a.href = e.meet_url;
    a.textContent = e.title;
    const lead = document.createElement("span");
    lead.textContent = before;
    document.execCommand("insertHTML", false, lead.innerHTML + a.outerHTML + "<br>");
    if (switched) toast("The email is now rich text, so the link can show the event's title", "info");
  }

  /// The link on the clipboard, named after the event where the paste allows it.
  async function copyEventLink(e) {
    const a = document.createElement("a");
    a.href = e.meet_url;
    a.textContent = e.title;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([a.outerHTML], { type: "text/html" }), "text/plain": new Blob([e.meet_url], { type: "text/plain" }) })]);
    } catch (_) {
      await navigator.clipboard?.writeText(e.meet_url).catch(() => {});
    }
  }

  /// A new event at a time picked beside the email: the editor opens with the email's
  /// subject and recipients and a meeting link; once saved, its link goes in the email.
  function eventAt(s, e) {
    openEditor(null, { s, e }, null, {
      title: $("compose-subject").value.replace(/^\s*((re|fwd?|r|i)\s*:\s*)+/i, "").trim(),
      attendees: recipientsAsGuests(),
      meet: "auto",
      onSaved: async (ev, c) => {
        const when = `${fmt(s, { weekday: "long", day: "numeric", month: "long" })}, ${hm(s)}–${hm(e)} (${zoneName()} time)`;
        if (ev?.meet_url) {
          await putLinkInEmail(ev, `I've sent you an invitation for ${when}: `);
          await copyEventLink(ev);
        } else putInEmail(`I've sent you an invitation for ${when}.\n`);
        renderAvail();
        toast(ev?.meet_url ? `Event created in ${c.name}: its link is in the email and copied` : `Event created in ${c.name}: its time is in the email`, "info");
      },
    });
  }

  /// The email's recipients added to an event's guests.
  async function inviteRecipients(e) {
    const have = new Set((e.attendees || []).map((a) => a.email.toLowerCase()));
    const add = recipientsAsGuests().filter((g) => !have.has(g.email.toLowerCase()));
    if (!add.length) return toast("The recipients are already invited", "info");
    const guests = [...(e.attendees || []).filter((a) => !a.me).map((a) => ({ name: a.name, email: a.email })), ...add];
    closePeek();
    askSeries(e, async (scope) => {
      try {
        await saveChange(e, { s: e.s, e: e.e, all_day: e.all_day }, scope, { ...inputOf(e, { s: e.s, e: e.e }), attendees: guests });
        await loadCached();
        toast(`${add.map((g) => g.name || g.email).join(", ")} invited to “${e.title}”`, "info");
      } catch (err) {
        toast("Could not invite them: " + err);
      }
    });
  }

  /// Tentative events for times offered, so nothing else takes them meanwhile.
  async function holdTimes(keys) {
    const c = defaultCal();
    if (!c) return;
    const subject = $("compose-subject").value.replace(/^\s*((re|fwd?|r|i)\s*:\s*)+/i, "").trim() || "meeting";
    let held = 0;
    for (const k of keys) {
      const p = pickOf(k);
      const s = new Date(+p.day + p.a * 60000);
      const input = { ...inputOf({ title: `Held: ${subject}`, all_day: false, location: "" }, { s, e: new Date(+p.day + p.b * 60000) }), meet: "none", notes: "Held while waiting for an answer: delete the other times once one is chosen." };
      try {
        await invoke("calendar_save_event", { conn: c.conn, calendar: c.id, change: {}, input });
        held++;
      } catch (err) {
        toast("Could not hold the time: " + err);
        break;
      }
    }
    await loadCached().catch(() => {});
    if (held) toast(`${held} time${held === 1 ? "" : "s"} held in ${c.name} · ${serviceOf(c.conn)}`, "info");
  }

  /// Jumping to a day: a small month under the button.
  function jumpMenu() {
    if (document.querySelector(".avail-month")) return closeAvailMenu();
    closeAvailMenu();
    let month = new Date(today().getFullYear(), today().getMonth(), 1);
    const m = el("div", "avail-menu avail-month");
    const paint = () => {
      m.replaceChildren();
      const head = el("div", "mini-head");
      const prev = el("button", "icon-btn");
      prev.type = "button";
      prev.append(icon("back"));
      prev.onclick = () => ((month = new Date(month.getFullYear(), month.getMonth() - 1, 1)), paint());
      const next = el("button", "icon-btn");
      next.type = "button";
      next.append(icon("chevron"));
      next.onclick = () => ((month = new Date(month.getFullYear(), month.getMonth() + 1, 1)), paint());
      head.append(prev, el("span", null, fmt(month, { month: "long", year: "numeric" })), next);
      const grid = el("div", "mini-grid");
      const start = mondayOf(month);
      for (let i = 0; i < 7; i++) grid.append(el("span", "dow", fmt(addDays(start, i), { weekday: "narrow" })));
      for (let i = 0; i < 42; i++) {
        const d = addDays(start, i);
        const b = el("button", (d.getMonth() !== month.getMonth() ? "out " : "") + (sameDay(d, today()) ? "today" : ""), String(d.getDate()));
        b.type = "button";
        b.disabled = d < today();
        b.onclick = () => {
          m.remove();
          showDay(d);
        };
        grid.append(b);
      }
      m.append(head, grid);
    };
    paint();
    document.body.append(m);
    const r = $("avail-jump").getBoundingClientRect();
    m.style.left = Math.max(10, r.right - m.offsetWidth) + "px";
    m.style.top = r.bottom + 6 + "px";
  }
  /// Brings a day to the top of the panel.
  function showDay(d) {
    const need = Math.round((startOfDay(d) - today()) / DAY) + 1;
    if (need > avail.span) avail.span = need + 7;
    if (!isWorkday(d)) avail.weekends.add(dayKey(d));
    renderAvail();
    const row = $("avail-days").querySelector(`[data-day="${dayKey(d)}"]`);
    if (row) $("avail-days").scrollTop = row.offsetTop;
    if (C.loaded && +addDays(d, 1) > C.loaded[1]) loadCached([today(), addDays(d, 14)]).then(renderAvail);
  }

  async function insertAvail() {
    const picked = [...avail.picked].sort();
    // Beside an email being read: in the quick reply when it is open, else in a new reply.
    if (availInReader() && $("quick-reply").hidden) {
      avail.carry = picked;
      $("reader-reply").click();
      return;
    }
    const lines = picked.map((k) => {
      const p = pickOf(k);
      return `• ${fmt(p.day, { weekday: "long", day: "numeric", month: "long" })}, ${minText(p.a)}–${minText(p.b)}`;
    });
    const text = `I'm free at these times (${zoneName()} time):\n${lines.join("\n")}\n\nLet me know which one works for you.\n`;
    if (availInReader()) {
      const q = $("quick-reply-text");
      insertText(q, (q.value.trim() ? "\n\n" : "") + text);
      q.focus();
    } else putInEmail(text);
    const hold = $("avail-hold").checked;
    avail.picked = [];
    renderAvail();
    if (hold) await holdTimes(picked);
    else toast(`${picked.length} time${picked.length === 1 ? "" : "s"} put in the email`, "info");
  }


  // ---------- invitations in the reader ----------
  let readerInvite = null;
  /// Shows, under an invitation, whether it is already in a connected calendar.
  async function showInvite(inv) {
    readerInvite = inv;
    const box = $("invite-cal");
    box.hidden = true;
    box.replaceChildren();
    $("invite-day").hidden = true;
    if (!inv || !inv.uid || inv.method === "REPLY") return;
    if (!C.settings) await loadSettings().catch(() => {});
    if (!connected() || readerInvite !== inv) return;
    const found = await invoke("calendar_by_uid", { uid: inv.uid }).catch(() => []);
    if (readerInvite !== inv) return;
    inv.inCalendar = found.map(norm);
    paintInvite(inv);
    await paintInviteDay(inv);
    // What is shown is the copy on this computer: an old one is brought up to date.
    const v = inviteValues(inv);
    if (v && inv.method !== "CANCEL" && Date.now() - C.lastSync > 2 * 60 * 1000) sync([startOfDay(v.s), addDays(startOfDay(v.s), 1)]).then(() => readerInvite === inv && paintInviteDay(inv));
  }

  /// The day of an invitation, around its time: what else is on, before answering.
  async function paintInviteDay(inv) {
    const v = inv.method === "CANCEL" ? null : inviteValues(inv);
    if (!v || !connected()) return;
    const d = startOfDay(v.s);
    const snap = await invoke("calendar_cached", { from: secs(d), to: secs(addDays(d, 1)) }).catch(() => null);
    if (!snap || readerInvite !== inv) return;
    if (!C.calendars.length) C.calendars = snap.calendars;
    const others = visible(snap.events.map(norm)).filter((e) => e.ical_uid !== inv.uid && e.s < addDays(d, 1) && e.e > d);
    const timed = others.filter((e) => !e.all_day);
    const box = $("invite-day");
    box.replaceChildren();

    const head = el("div", "inv-head");
    const clash = timed.filter((e) => busyFor(e) && e.s < v.e && e.e > v.s);
    const nth = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
    const say = C.lastSync || C.synced || snap.synced
      ? v.all_day
        ? timed.length ? `${nth(timed.length, "event")} on that day` : "Nothing else on that day"
        : clash.length
          ? `At the same time: ${clash[0].title}, ${hm(clash[0].s)} – ${hm(clash[0].e)}${clash.length > 1 ? ` and ${clash.length - 1} more` : ""}`
          : "You are free at that time"
      : "Reading your calendar…";
    const status = el("span", "inv-say" + (!v.all_day && clash.length ? " busy" : ""));
    status.append(icon(!v.all_day && clash.length ? "alert" : "calendar"), el("span", null, say));
    const open = el("button", "link-btn", "Open that day");
    open.type = "button";
    open.onclick = async () => {
      closeReader();
      ui.cursor = d;
      ui.view = "day";
      await openCalendar();
    };
    head.append(status, open);
    box.append(head);
    if (C.errors.length) box.append(el("div", "muted small", "Your calendar could not be updated: this may be out of date."));

    const allDay = others.filter((e) => e.all_day && !isTask(e));
    if (allDay.length) {
      const row = el("div", "inv-allday");
      for (const e of allDay) {
        const p = tag(el("div", evClass(e, "ev-allday"), e.title), e);
        p.style.setProperty("--cal", colorOf(calOf(e)));
        p.onclick = (ev) => openPeek(e, ev.currentTarget);
        row.append(p);
      }
      box.append(row);
    }

    // From about an hour and a half before to as much after; the working hours for a whole day.
    const [workFrom, workTo] = workMinutes();
    const start = v.all_day ? workFrom : minutes(v.s);
    const end = v.all_day ? workTo : v.e >= addDays(d, 1) ? 24 * 60 : minutes(v.e);
    const min = v.all_day ? start : Math.max(0, Math.floor((start - 90) / 60) * 60);
    const max = v.all_day ? end : Math.min(24 * 60, Math.ceil((end + 90) / 60) * 60);
    const px = Math.max(22, Math.min(40, 260 / ((max - min) / 60))) / 60;
    const sc = { y: (m) => (m - min) * px };
    const grid = el("div", "inv-grid");
    grid.style.height = sc.y(max) + "px";
    for (let m = min; m < max; m += 60) {
      const line = el("div", "inv-hour", `${pad(Math.floor(m / 60))}:${pad(m % 60)}`);
      line.style.top = sc.y(m) + "px";
      grid.append(line);
    }
    const col = el("div", "inv-col");
    const own = { title: inv.summary || "This invitation", s: v.s, e: v.e, own: true };
    const shown = timed.filter((e) => e.e > +d + min * 60000 && e.s < +d + max * 60000);
    for (const spot of placeEvents(v.all_day ? shown : [...shown, own], d, sc, [min, max])) {
      // The invitation always says its time, even when it is too short for a second line.
      const label = spot.height < 24 ? `${hm(v.s)} ${own.title}` : own.title;
      const b = spot.e.own ? eventBox({ ...spot, e: { ...own, title: label, conn: "", attendees: [] } }, 0) : eventBox(spot, 0);
      if (spot.e.own) {
        b.classList.add("inv-own");
        b.title = `This invitation\n${hm(v.s)} – ${hm(v.e)}`;
        boxEvent.delete(b);
      } else b.onclick = () => openPeek(spot.e, b);
      col.append(b);
    }
    grid.append(col);
    box.append(grid);
    box.hidden = false;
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
    const start = icsDate(inv.start);
    if (!start) return null;
    const s = { d: start.date, all: start.allDay };
    const end = icsDate(inv.end)?.date;
    const e = { d: end > s.d ? end : s.all ? addDays(s.d, 1) : new Date(+s.d + 3600000) };
    return {
      title: inv.summary || "Calendar event",
      location: inv.location || "",
      notes: inv.description || "",
      meet_url: inv.meet_url || "",
      meet_kind: inv.meet_kind || "",
      all_day: s.all,
      s: s.d,
      e: e.d,
      invite: { uid: inv.uid, organizer: inv.organizer ? { name: inv.organizer_name || "", email: inv.organizer } : null },
    };
  }

  async function showEvent(ev) {
    if (typeof closeReader === "function") closeReader();
    ui.cursor = startOfDay(ev.s);
    if (ui.view !== "day") ui.view = "week";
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
        const choice = await ask(`Remove the calendars of ${conn.email} from Pigeonhole? Nothing is deleted from the calendar itself.`, [
          { label: "Cancel", value: null },
          { label: "Remove", value: "yes", kind: "danger" },
        ]);
        if (choice !== "yes") return;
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
    if (!C.calendars.length) await loadCached().catch(() => {});
    const pick = $("cal-set-tasks");
    pick.replaceChildren(new Option("Off", ""), ...writable().map((c) => new Option(`${c.name} · ${addressOf(c.conn)}`, keyOf(c))));
    pick.value = taskCal() ? C.settings.tasks_calendar : "";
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
  $("cal-set-tasks").addEventListener("change", async () => {
    C.settings.tasks_calendar = $("cal-set-tasks").value;
    await saveSettings();
    // Its older events are read too: a task can have been left behind long ago.
    sync();
    if (isOpen()) render();
  });
  $("cal-set-maybe").addEventListener("change", () => {
    C.settings.count_maybe = $("cal-set-maybe").checked;
    saveSettings();
  });
  document.querySelector('.tabs .tab[data-tab="calendar"]').addEventListener("click", renderCalendarSettings);

  // ---------- wiring ----------
  $("nav-calendar").addEventListener("click", showCalendarSection);
  $("nav-mail").addEventListener("click", showMail);
  // ⌘1 the mail, ⌘2 the calendar, from anywhere but a dialog.
  addEventListener("keydown", (ev) => {
    if (!(ev.metaKey || ev.ctrlKey) || ev.altKey || ev.shiftKey || (ev.key !== "1" && ev.key !== "2")) return;
    if ($("board-screen").hidden || dialogOpen() || !$("settings").hidden || !$("reader").hidden) return;
    if (ev.key === "2" && $("nav-calendar").hidden) return;
    ev.preventDefault();
    (ev.key === "1" ? showMail : showCalendarSection)();
  });
  // With an email open, the top bar's other controls first put it aside: a search
  // typed there would filter a board nobody sees.
  document.querySelector(".topbar").addEventListener(
    "click",
    (ev) => {
      if (!composerUp() || ev.target.closest("#sections, #toggle-sidebar, #open-security, #open-settings")) return;
      draftLeft = false;
      minimizeComposer(true);
    },
    true,
  );
  // The email sits under the top bar: its height is where the email starts.
  new ResizeObserver(() => document.body.style.setProperty("--topbar-h", document.querySelector(".topbar").offsetHeight + "px")).observe(document.querySelector(".topbar"));
  // A dot on Mail says an email is being written.
  new MutationObserver(() => {
    $("draft-dot").hidden = $("composer").hidden;
    $("nav-mail").setAttribute("aria-label", $("composer").hidden ? "Mail" : "Mail, an email is being written");
  }).observe($("composer"), { attributes: true, attributeFilter: ["hidden"] });
  // Anything else in the sidebar goes back to the mail.
  for (const id of ["nav-board", "nav-all", "folder-list", "task-list"]) $(id).addEventListener("click", closeCalendar, true);
  $("cal-view-menu").onclick = openViewMenu;
  // Without a calendar for the tasks, the button leads to where one is chosen.
  $("cal-tasks-toggle").onclick = async () => {
    if (taskCal()) return toggleTaskList();
    if (!(await openSettings())) return;
    showSettingsTab("calendar");
    await renderCalendarSettings();
    $("cal-set-tasks").scrollIntoView({ block: "center" });
    $("cal-set-tasks").focus();
  };
  // The grid follows the window's size.
  let resizing = null;
  addEventListener("resize", () => {
    clearTimeout(resizing);
    resizing = setTimeout(() => isOpen() && ui.view !== "agenda" && !dialogOpen() && $("cal-peek").hidden && renderMain(), 120);
  });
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
  $("ev-repeat").onchange = pickRepeat;
  $("ev-date").addEventListener("change", repeatFollowsDate);
  $("cal-repeat-form").addEventListener("submit", saveCustomRepeat);
  $("rep-cancel").onclick = closeCustomRepeat;
  for (const x of [$("rep-interval"), $("rep-freq"), ...document.querySelectorAll("[name=rep-end]")]) x.addEventListener("input", paintCustomRepeat);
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
  $("ev-make-copy").onclick = makeCopyInstead;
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
  $("rules-on").onchange = () => {
    paintRules();
    if ($("rules-on").checked) $("rules-letter").focus();
  };
  $("rules-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const had = !!pref(rulesCal).rule;
    const on = $("rules-on").checked;
    if (on && !rulesDraft.letter) rulesDraft.letter = "?";
    setPref(rulesCal, { color: colorDraft || null, rule: on ? structuredClone(rulesDraft) : null });
    $("cal-rules").hidden = true;
    renderCalList();
    renderMain();
    toast(on ? `${rulesCal.name}: only the events with [${rulesDraft.letter}] are yours` : had ? `${rulesCal.name}: every event is yours again` : `${rulesCal.name}: saved`, "info");
  });

  $("avail-toggle").onclick = toggleAvail;
  // From the quick reply under an email: on to the full editor, with the free times open.
  $("quick-reply-avail").onclick = () => showAvail(true, true);
  $("reader-avail").onclick = toggleReaderAvail;
  $("avail-hide").onclick = () => showAvail(false, availInReader());
  $("avail-more").onclick = () => {
    $("avail-settings").hidden = !$("avail-settings").hidden;
    renderAvail();
  };
  for (const b of document.querySelectorAll("[data-len]"))
    b.onclick = () => {
      avail.len = +b.dataset.len;
      C.settings.slot_minutes = avail.len;
      saveSettings();
      renderAvail();
    };
  for (const id of ["wh-from", "wh-to"]) $(id).addEventListener("change", () => ((avail.picked = []), renderAvail()));
  $("avail-insert").onclick = insertAvail;
  $("avail-jump").onclick = (ev) => {
    ev.stopPropagation();
    jumpMenu();
  };
  $("avail-today").onclick = () => ($("avail-days").scrollTop = 0);

  // The composer opens with the panel as it was left; a new email starts with no times picked.
  // Times picked beside an email being read go with its reply.
  new MutationObserver(() => {
    if ($("composer").hidden) return;
    const carry = avail.carry;
    avail.carry = null;
    avail.picked = carry || [];
    if (carry) showAvail(true).then(insertAvail);
    else if (local.get("avail-open") === "1" && ($("avail").hidden || availInReader())) showAvail(true);
    else if (availInReader()) showAvail(false, true);
    else if (!$("avail").hidden) renderAvail();
  }).observe($("composer"), { attributes: true, attributeFilter: ["hidden"] });
  // Closing the email closes the panel beside it; the quick reply changes its button.
  new MutationObserver(() => $("reader").hidden && availInReader() && !$("avail").hidden && showAvail(false, true)).observe($("reader"), { attributes: true, attributeFilter: ["hidden"] });
  new MutationObserver(() => availInReader() && !$("avail").hidden && renderAvail()).observe($("quick-reply"), { attributes: true, attributeFilter: ["hidden"] });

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
      if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === "a" && (!$("composer").hidden || (!$("reader").hidden && connected()))) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return $("composer").hidden ? toggleReaderAvail() : toggleAvail();
      }
      if (ev.key === "Escape") {
        const close = document.querySelector(".avail-menu")
          ? closeAvailMenu
          : !$("cal-series").hidden
          ? () => $("cal-series-cancel").click()
          : !$("cal-repeat").hidden
          ? closeCustomRepeat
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
      if (!isOpen() || dialogOpen() || composerUp() || !$("settings").hidden) return;
      const typing = ev.target.closest?.("input, textarea, select, [contenteditable='true']");
      if (typing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const k = ev.key.toLowerCase();
      const run = { "/": () => $("cal-search").focus(), t: () => $("cal-today").click(), n: newEvent, arrowleft: () => step(-1), arrowright: () => step(1), d: () => setView("day"), w: () => setView("week"), 2: () => setView("2weeks"), x: () => setView("2weeks"), e: toggleWeekends, l: () => taskCal() && toggleTaskList(), m: () => setView("month"), a: () => setView("agenda") }[k];
      if (!run && k.length !== 1) return;
      // The board's own keys do nothing here.
      ev.preventDefault();
      ev.stopImmediatePropagation();
      run?.();
    },
    true,
  );

  // The search field: the results follow the typing; Esc empties it.
  let searchTimer = null;
  $("cal-search").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderMain, 120);
  });
  $("cal-search").addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!$("cal-search").value) return $("cal-search").blur();
    $("cal-search").value = "";
    renderMain();
  });
  $("cal-search").addEventListener("search", () => !$("cal-search").value && renderMain());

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
