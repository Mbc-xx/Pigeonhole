// The calendar: a shared calendar shows only the events tagged with my letter, and
// the free times offered in an email leave out what is mine, never what is others'.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const CONN = "calendar:google:me@studio.example";
const SHARED = "office@group.calendar.google.com";

/// The next working day, at midnight.
function nextWorkday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  do d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6);
  return d;
}

function fakeCalendar(day, extra = []) {
  const at = (h) => Math.floor(+day / 1000) + h * 3600;
  const ev = (id, title, from, to) => ({ conn: CONN, calendar: SHARED, id, title, location: "", notes: "", start: at(from), end: at(to), all_day: false, start_date: "", end_date: "", status: "confirmed", free: false, meet_url: "", meet_kind: "", attendees: [], organizer: "office@studio.example", organizer_name: "", i_organize: false, my_response: "", series: null, ical_uid: id + "@x", web_link: "" });
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const next = new Date(day);
  next.setDate(next.getDate() + 1);
  // All-day notes I typed myself: being their organizer does not make them mine.
  const allDay = (id, title) => ({ ...ev(id, title, 0, 0), all_day: true, start_date: key(day), end_date: key(next), i_organize: true, organizer: "me@studio.example" });
  const events = [ev("a", "[M] Offer review", 10, 11), ev("b", "[L] Supplier call", 11, 12), ev("c", "[am] Maybe meeting", 14, 15), allDay("d", "[M] Trade fair"), allDay("e", "Luca: holiday")];
  for (const [id, title, from, to] of extra) events.push(ev(id, title, from, to));
  const settings = {
    connections: [{ provider: "gmail", email: "me@studio.example" }],
    calendars: { [`${CONN}|${SHARED}`]: { hidden: false, not_busy: false, rule: { letter: "M", mine: "\\[[A-Za-z]*M[A-Za-z]*\\]", maybe: "\\[[A-Za-z]*m[A-Za-z]*\\]", invited: true, others: "hide" } } },
    default_calendar: "",
    work_from: "09:00",
    work_to: "18:00",
    work_days: [1, 2, 3, 4, 5],
    reminder_minutes: 10,
    count_maybe: true,
    slot_minutes: 60,
  };
  const snap = () => ({ calendars: [{ conn: CONN, id: SHARED, name: "Studio", color: "#d4558a", read_only: false, primary: false, meet: "meet", meet_provider: "hangoutsMeet" }], events, errors: [], synced: 1 });
  return {
    calendar_providers: () => ["gmail"],
    calendar_settings: () => structuredClone(settings),
    save_calendar_settings: () => null,
    calendar_cached: snap,
    calendar_sync: snap,
    calendar_by_uid: () => [],
  };
}

test("a shared calendar shows only my events; the others come back faded on request", async () => {
  const day = nextWorkday();
  const app = await openApp({ handlers: fakeCalendar(day) });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.run(`local.set("cal-view", "week")`);
  app.$("nav-calendar").click();
  await wait(50);
  // The week of that day, from the small month.
  const name = day.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
  app.run(`[...document.querySelectorAll("#mini-month .mini-grid button")].find((b) => b.title === ${JSON.stringify(name)}).click()`);
  await wait(20);
  const titles = () => app.get(`[...document.querySelectorAll("#cal-main .ev .t span")].map((s) => s.textContent)`);
  assert.deepEqual(titles().sort(), ["[M] Offer review", "[am] Maybe meeting"]);
  assert.equal(app.get(`document.querySelector("#cal-main .ev.maybe .t span").textContent`), "[am] Maybe meeting");
  const allDayTitles = () => app.get(`[...document.querySelectorAll("#cal-main .ev-allday")].map((s) => s.textContent)`);
  assert.deepEqual(allDayTitles(), ["[M] Trade fair"]);
  const show = app.run(`[...document.querySelectorAll(".cal-rule .link-btn")][0]`);
  assert.match(show.textContent, /2 others hidden/);
  show.click();
  await wait(20);
  assert.deepEqual(titles().sort(), ["[L] Supplier call", "[M] Offer review", "[am] Maybe meeting"]);
  assert.equal(app.get(`document.querySelector("#cal-main .ev.others .t span").textContent`), "[L] Supplier call");
  assert.deepEqual(allDayTitles().sort(), ["Luca: holiday", "[M] Trade fair"]);
});

test("the calendar beside the email shows my events and the maybes, never the others', and a time offered goes in the email", async () => {
  const day = nextWorkday();
  const app = await openApp({ handlers: fakeCalendar(day) });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.$("compose").click();
  await wait(20);
  app.$("avail-toggle").click();
  await app.until(() => app.$("avail-days").querySelector(".ad"), "the days ahead");
  const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  const row = `document.querySelector('#avail-days .ad[data-day="${key}"]')`;
  assert.ok(app.get(`!!${row}`), "the day is shown");
  const titles = app.get(`[...${row}.querySelectorAll(".ev .t span")].map((s) => s.textContent).sort()`);
  assert.deepEqual(titles, ["[M] Offer review", "[am] Maybe meeting"], "mine and maybe, not someone else's");
  // 00–09 squeezed to 8 px an hour, then 40 px an hour: 11:00 is 72 + 80 px down.
  app.run(`(() => {
    const col = ${row}.querySelector(".tg-col");
    col.getBoundingClientRect = () => ({ left: 0, width: 300, top: 0, height: 1000, right: 300, bottom: 1000 });
    col.dispatchEvent(new MouseEvent("pointerdown", { clientY: 152, button: 0, bubbles: true }));
    window.dispatchEvent(new MouseEvent("pointerup", { clientY: 152 }));
  })()`);
  await wait(10);
  assert.match(app.get(`document.querySelector(".avail-menu .am-head b").textContent`), /11:00–12:00/);
  app.run(`document.querySelector(".avail-menu .am-item").click()`);
  await wait(10);
  assert.match(app.get(`${row}.querySelector(".ad-pick").textContent`), /^11:00–12:00/);
  app.$("avail-insert").click();
  await wait(20);
  assert.match(app.$("compose-body").value, /I'm free at these times \(.+ time\):\n• .+, 11:00–12:00/);
});

test("an event at odd minutes, such as 10:00–10:25, can be saved", async () => {
  const day = nextWorkday();
  const saved = [];
  const app = await openApp({ handlers: { ...fakeCalendar(day), calendar_save_event: (args) => (saved.push(args), null) } });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.$("nav-calendar").click();
  await wait(20);
  app.$("cal-new").click();
  await app.until(() => !app.$("cal-editor").hidden, "the editor");
  app.$("ev-title").value = "Short call";
  app.$("ev-start").value = "10:00";
  app.$("ev-end").value = "10:25";
  for (const id of ["ev-title", "ev-start", "ev-end"]) app.$(id).dispatchEvent(new app.window.Event("input", { bubbles: true }));
  assert.ok(app.get(`document.getElementById("ev-form").checkValidity()`), "the form accepts 10:25");
  app.run(`document.getElementById("ev-form").requestSubmit()`);
  await app.until(() => saved.length, "the event saved");
  const { start, end } = saved[0].input;
  assert.match(String(start), /10:00/);
  assert.match(String(end), /10:25/);
});

test("a short event before work keeps its minimum height and is set beside the next, not over it", async () => {
  const day = nextWorkday();
  const app = await openApp({ handlers: fakeCalendar(day, [["s1", "[M] Quick check", 7, 7 + 5 / 60], ["s2", "[M] Early call", 7 + 5 / 60, 8]]) });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.$("nav-calendar").click();
  await wait(20);
  app.run(`document.querySelector('[data-view="day"]')?.click()`);
  await app.until(() => app.get(`[...document.querySelectorAll(".tg-col .ev")].some((b) => b.textContent.includes("Quick check"))`) || (app.$("cal-next").click(), false), "the day with the early events");
  const lefts = app.get(`["Quick check", "Early call"].map((t) => [...document.querySelectorAll(".tg-col .ev")].find((b) => b.textContent.includes(t)).style.left)`);
  assert.notEqual(lefts[0], lefts[1], "side by side");
});
