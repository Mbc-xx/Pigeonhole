// Small tasks: the all-day events of one chosen calendar, written as in Jira's checklist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const CONN = "calendar:google:me@studio.example";
const key = (n) => {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/// A calendar service with the tasks `list` ([title, days from today, calendar, days long, guests]).
async function open(list, { chosen = `${CONN}|tasks`, fails = () => false, task_days = {}, local = {} } = {}) {
  const ev = (id, title, day, calendar = "tasks", days = 1) => ({ conn: CONN, calendar, id, title, location: "", notes: "", start: Math.floor(+new Date(key(day) + "T00:00:00") / 1000), end: Math.floor(+new Date(key(day + days) + "T00:00:00") / 1000), all_day: true, start_date: key(day), end_date: key(day + days), status: "confirmed", free: true, meet_url: "", meet_kind: "", attendees: [], organizer: "", organizer_name: "", i_organize: true, my_response: "", series: null, ical_uid: id, web_link: "" });
  const events = list.map(([title, day, calendar, days, attendees = []], i) => ({ ...ev("t" + i, title, day, calendar, days), attendees }));
  const cal = (id) => ({ conn: CONN, id, name: id, color: "#8b5cf6", read_only: false, primary: false, meet: "", meet_provider: "" });
  const settings = { connections: [{ provider: "gmail", email: "me@studio.example" }], calendars: {}, default_calendar: "", tasks_calendar: chosen, task_days, work_from: "09:00", work_to: "18:00", work_days: [1, 2, 3, 4, 5], reminder_minutes: 0, count_maybe: true, slot_minutes: 60 };
  const snap = () => structuredClone({ calendars: [cal("tasks"), cal("other")], events, errors: [], synced: 1 });
  const saves = [];
  const kept = [];
  const app = await openApp({
    local,
    handlers: {
      calendar_providers: () => ["gmail"],
      calendar_settings: () => structuredClone(settings),
      save_calendar_settings: (a) => (kept.push(structuredClone(a.settings)), null),
      calendar_cached: snap,
      calendar_sync: snap,
      calendar_by_uid: () => [],
      calendar_save_event: (a) => {
        const no = fails();
        if (no) throw no === true ? "offline" : no;
        saves.push(structuredClone(a));
        const { change, input } = a;
        if (!change.id) return events.push({ ...ev("n" + events.length, input.title, 0, a.calendar), start_date: input.start, end_date: input.end }), null;
        Object.assign(events.find((e) => e.id === change.id), { title: input.title, start_date: input.start, end_date: input.end });
        return null;
      },
    },
  });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.run(`local.set("cal-view", "day")`);
  app.$("nav-calendar").click();
  await wait(80);
  const rows = () => app.get(`[...document.querySelectorAll(".tg-tasks .task")].map((r) => r.querySelector(".task-box").dataset.mark + " " + [...r.querySelector(".task-t").children].map((x) => x.textContent).join(" | "))`);
  const sync = async () => (app.$("cal-refresh").click(), await wait(150));
  const row = (text) => app.run(`[...document.querySelectorAll(".tg-tasks .task")].find((r) => r.textContent.includes(${JSON.stringify(text)}))`);
  return { app, events, saves, kept, rows, sync, row };
}

test("the marks of a Jira checklist are read, in the chosen calendar only", async () => {
  const { app, rows } = await open([["- plain", 0], ["+ finished", 0], ["~ started", 0], ["x left out", 0], ["-! must", 0], ["- [waiting for Ann] form", 0], ["- **bold** and _slanted_ but snake_case_name", 0], ["- elsewhere", 0, "other"], ["-dash without space", 0], ["X Factor tickets", 0]]);
  app.run(`document.querySelector(".tg-tasks .allday-toggle")`).click();
  assert.deepEqual(rows(), ["- ! must", "- plain", "~ started", "- waiting for Ann form", "- bold and slanted but snake_case_name", "+ finished", "x left out"]);
  assert.equal(app.get(`document.querySelector(".task strong").textContent + "/" + document.querySelector(".task em").textContent`), "bold/slanted");
  app.run(`document.querySelector(".tg-allday:not(.tg-tasks) .allday-toggle")`).click();
  assert.deepEqual(app.get(`[...document.querySelectorAll(".ev-allday")].map((e) => e.textContent)`).sort(), ["- elsewhere", "-dash without space", "X Factor tickets"]);
});

test("without a calendar for tasks nothing changes", async () => {
  const { app, saves, sync } = await open([["- plain", -1]], { chosen: "" });
  await sync();
  assert.equal(app.get(`document.querySelectorAll(".tg-tasks, .task").length`), 0);
  assert.equal(saves.length, 0);
});

test("tasks left behind move to today in the calendar, once; done ones and other events stay", async () => {
  const { events, saves, kept, rows, sync } = await open([["- old", -3], ["~ started", -1], ["+ done", -2], ["x skipped", -2], ["- tomorrow", 1], ["- elsewhere", -2, "other"], ["- still going", -1, "tasks", 3]]);
  await sync();
  assert.deepEqual(events.map((e) => e.start_date), [key(0), key(0), key(-2), key(-2), key(1), key(-2), key(-1)]);
  assert.equal(events[0].end_date, key(1));
  assert.equal(saves.length, 2);
  assert.ok(rows().includes("- old | waiting 3 days"), rows().join());
  assert.deepEqual({ ...kept.at(-1).task_days }, { t0: key(-3), t1: key(-1) }, "since when they wait is in the settings, and in their backup");
  await sync();
  assert.equal(saves.length, 2, "not moved again");
  assert.equal(kept.length, 1);
});

test("a move that fails still shows the task on today, and is tried again", async () => {
  let offline = true;
  const { events, rows, sync } = await open([["- old", -2]], { fails: () => offline });
  await sync();
  assert.equal(events[0].start_date, key(-2));
  assert.deepEqual(rows(), ["- old | waiting 2 days"]);
  offline = false;
  await sync();
  assert.equal(events[0].start_date, key(0));
});

test("the box ticks a task and gives back what it was", async () => {
  const { events, row } = await open([["-! [waiting] form", 0], ["~ started", 0]]);
  row("form").querySelector(".task-box").click();
  await wait(80);
  assert.equal(events[0].title, "+! form");
  row("form").querySelector(".task-box").click();
  await wait(80);
  assert.equal(events[0].title, "-! [waiting] form");
  // Two quick clicks arrive in their order.
  row("started").querySelector(".task-box").click();
  row("started").querySelector(".task-box").click();
  await wait(120);
  assert.equal(events[1].title, "~ started");
});

test("a new task is written as to do, free and private, in the chosen calendar", async () => {
  const { app, saves, rows } = await open([]);
  const add = async (text) => {
    app.run(`document.querySelector(".task-add")`).click();
    const i = app.run(`document.querySelector(".task-new")`);
    i.value = text;
    i.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await wait(80);
    app.run(`document.querySelector(".task-new")`)?.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  };
  await add("Call the printer");
  await add("~ Already started");
  assert.deepEqual(saves.map((s) => [s.calendar, s.input.title, s.input.task, s.input.start]), [["tasks", "- Call the printer", true, key(0)], ["tasks", "~ Already started", true, key(0)]]);
  assert.deepEqual(rows(), ["- Call the printer", "~ Already started"]);
});

test("a title starting with x is a new task, not a skipped one; the text survives a failed save", async () => {
  let offline = true;
  const { app, saves } = await open([], { fails: () => offline });
  app.run(`document.querySelector(".task-add")`).click();
  const i = app.run(`document.querySelector(".task-new")`);
  i.value = "x factor tickets";
  const enter = () => i.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  enter();
  await wait(80);
  assert.equal(i.value, "x factor tickets");
  assert.equal(i.readOnly, false, "it can be tried again");
  assert.match(app.$("toast").textContent, /x factor tickets/);
  offline = false;
  enter();
  await wait(80);
  assert.equal(saves[0].input.title, "- x factor tickets");
});

test("an event with guests is never a task: moving it would write to them", async () => {
  const guest = { name: "Ann", email: "ann@studio.example", response: "", me: false, organizer: false, optional: false };
  const { app, saves, sync } = await open([["- with guests", -2, "tasks", 1, [guest]]]);
  await sync();
  assert.equal(saves.length, 0);
  assert.equal(app.get(`document.querySelectorAll(".task").length`), 0);
});

test("the popup changes a task's state, text and day, and a longer task keeps its length", async () => {
  const { app, events, kept, row, sync } = await open([["- long one", 0, "tasks", 3], ["- moved before", 0]], { task_days: { t1: key(-4) } });
  await sync();
  const press = async (name) => (app.run(`[...document.querySelectorAll("#cal-peek button")].find((b) => b.textContent === ${JSON.stringify(name)})`).click(), await wait(80));
  const open2 = (text) => row(text).querySelector(".task-t").click();
  open2("long one");
  await press("In progress");
  open2("long one");
  await press("Mandatory");
  assert.deepEqual([events[0].title, events[0].end_date], ["~! long one", key(3)]);
  open2("long one");
  await press("Edit");
  const i = app.run(`document.querySelector("#cal-peek .task-new")`);
  assert.equal(i.value, "~! long one");
  i.value = "- [waiting] short one";
  i.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await wait(80);
  assert.equal(events[0].title, "- [waiting] short one");
  assert.equal(app.$("cal-peek").hidden, true);
  assert.match(row("moved before").textContent, /waiting 4 days/);
  open2("moved before");
  await press("Tomorrow");
  assert.equal(events[1].start_date, key(1));
  assert.deepEqual({ ...kept.at(-1).task_days }, {}, "a day chosen by hand starts again");
});

test("ticking with the keyboard leaves the keyboard on the box", async () => {
  const { app, row } = await open([["- one", 0], ["- two", 0]]);
  row("one").querySelector(".task-box").focus();
  row("one").querySelector(".task-box").click();
  await wait(80);
  assert.match(app.get(`document.activeElement.getAttribute("aria-label")`), /^one, Done$/);
});

test("the choices older versions kept in the window move to the settings once", async () => {
  const { app, kept } = await open([], { local: { "cal-layout": "lane", "cal-weekends": "0" } });
  assert.equal(kept.length, 1);
  assert.deepEqual([kept[0].others_lane, kept[0].hide_weekends], [true, true]);
  assert.equal(app.get(`(local.get("cal-layout") || "") + (local.get("cal-weekends") || "")`), "");
});

test("the row keeps three tasks a day and says how many more; the column lists every one", async () => {
  const { app, kept } = await open([["- a", 0], ["- b", 0], ["- c", 0], ["- d", 0], ["+ e", 0], ["- tomorrow", 1], ["- far", 90], ["- late", -60], ["x old", -5], ["+ ancient", -80]]);
  const rows = () => app.get(`document.querySelectorAll(".tg-tasks .cell.today .task").length`);
  assert.equal(rows(), 3);
  assert.equal(app.get(`document.querySelector(".tg-tasks .allday-more").textContent`), "+2 more");
  app.run(`document.querySelector(".tg-tasks .allday-more")`).click();
  assert.equal(rows(), 6);
  app.run(`document.querySelector(".tg-tasks .allday-toggle")`).click();
  assert.equal(rows(), 3);
  const list = () => app.get(`[...document.querySelectorAll("#cal-tasks .tl-list > :not(.task-add)")].map((n) => n.matches(".task") ? n.querySelector(".tx").textContent : n.textContent)`);
  assert.deepEqual(list().slice(0, 8), ["Today5", "late", "a", "b", "c", "d", "Tomorrow1", "tomorrow"]);
  assert.deepEqual(list().slice(-3), ["Later1", "far", "Done · 2"]);
  assert.equal(app.get(`document.querySelector("#cal-tasks .tl-head .muted").textContent`), "7");
  app.run(`document.querySelector("#cal-tasks .tl-done")`).click();
  assert.deepEqual(list().slice(-2), ["e", "old"], "the last 30 days, newest first");
  // Closed, and kept closed with the settings; the L key opens it again.
  app.run(`document.querySelector("#cal-tasks .tl-head button")`).click();
  assert.equal(app.$("cal-tasks").hidden, true);
  assert.equal(kept.at(-1).hide_task_list, true);
  app.run(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }))`);
  assert.equal(app.$("cal-tasks").hidden, false);
  // The button in the top bar does the same, with how many are to do: the same number as the column.
  assert.equal(app.$("cal-tasks-count").textContent, "7");
  app.$("cal-tasks-toggle").click();
  assert.equal(app.$("cal-tasks").hidden, true);
  assert.equal(app.$("cal-tasks-toggle").getAttribute("aria-pressed"), "false");
});

test("without a calendar for tasks, the button opens the setting that chooses it", async () => {
  const { app } = await open([], { chosen: "" });
  app.$("cal-tasks-toggle").click();
  await app.until(() => !app.$("settings").hidden && app.document.activeElement === app.$("cal-set-tasks"), "the setting");
  assert.equal(app.get(`document.querySelector('.tab-panel[data-panel="calendar"]').hidden`), false);
});

test("a task is dragged to another day, never back in time, and a drag opens nothing", async () => {
  const { app, saves, row } = await open([["- carry me", 0], ["+ over", 0]]);
  const fire = (target, type, x, y = 10) => target.dispatchEvent(new app.window.MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true }));
  let under = null;
  app.document.elementFromPoint = () => under;
  const at = (n) => app.document.querySelector(`#mini-month [data-drop="${key(n)}"]`);
  const drag = async (text, n) => {
    const r = row(text);
    under = at(n);
    assert.ok(under, "a day of the small month");
    fire(r, "pointerdown", 10);
    fire(app.window, "pointermove", 80);
    const shown = !!app.document.querySelector(".drop-here");
    fire(app.window, "pointerup", 80);
    fire(r.querySelector(".task-t"), "click", 80);
    await wait(60);
    assert.equal(app.document.querySelector(".task-ghost, .drop-here"), null);
    assert.equal(app.$("cal-peek").hidden, true);
    return shown;
  };
  // Some day of the small month ahead and behind, whatever today is.
  assert.equal(await drag("carry me", 1), true);
  assert.equal(saves.length, 1);
  assert.deepEqual([saves[0].input.start, saves[0].input.end], [key(1), key(2)]);
  app.run(`document.querySelector("#toast button")`).click();
  await wait(60);
  assert.equal(saves.at(-1).input.start, key(0));
  assert.equal(await drag("carry me", 0), true, "its own day");
  const before = at(-1);
  if (before) {
    assert.equal(await drag("carry me", -1), false);
    assert.equal(saves.length, 2);
    await drag("over", -1);
    assert.equal(saves.at(-1).input.start, key(-1), "one that is done can");
  }
  // A simple click still opens it.
  const t = app.run(`document.querySelector(".tg-tasks .task-t")`);
  fire(t, "pointerdown", 10);
  fire(app.window, "pointerup", 10);
  t.click();
  assert.equal(app.$("cal-peek").hidden, false);
});

test("a late task the service refuses to move is said once", async () => {
  let no = true;
  const { app, sync } = await open([["- stuck", -1]], { fails: () => no && "refused" });
  const said = () => app.$("toast").textContent;
  await sync();
  assert.match(said(), /Could not move “stuck” to today/);
  app.$("toast").hidden = true;
  await sync();
  assert.equal(app.$("toast").hidden, true, "not at every reading");
});
