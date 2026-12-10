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

function fakeCalendar(day) {
  const at = (h) => Math.floor(+day / 1000) + h * 3600;
  const ev = (id, title, from, to) => ({ conn: CONN, calendar: SHARED, id, title, location: "", notes: "", start: at(from), end: at(to), all_day: false, start_date: "", end_date: "", status: "confirmed", free: false, meet_url: "", meet_kind: "", attendees: [], organizer: "office@studio.example", organizer_name: "", i_organize: false, my_response: "", series: null, ical_uid: id + "@x", web_link: "" });
  const events = [ev("a", "[M] Offer review", 10, 11), ev("b", "[L] Supplier call", 11, 12), ev("c", "[am] Maybe meeting", 14, 15)];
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
  const show = app.run(`[...document.querySelectorAll(".cal-rule .link-btn")][0]`);
  assert.match(show.textContent, /1 others hidden/);
  show.click();
  await wait(20);
  assert.deepEqual(titles().sort(), ["[L] Supplier call", "[M] Offer review", "[am] Maybe meeting"]);
  assert.equal(app.get(`document.querySelector("#cal-main .ev.others .t span").textContent`), "[L] Supplier call");
});

test("the free times offered leave out my events and the maybes, never the others'", async () => {
  const day = nextWorkday();
  const app = await openApp({ handlers: fakeCalendar(day) });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.$("compose").click();
  await wait(20);
  app.$("avail-toggle").click();
  await app.until(() => app.$("avail-days").querySelector(".ad"), "the free days");
  const label = day.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  const slots = app.get(`[...document.querySelectorAll("#avail-days .ad")].find((d) => d.querySelector(".ad-name span").textContent === ${JSON.stringify(label)})?.querySelectorAll(".slot").length ?? -1`);
  assert.ok(slots > 0, "the day is offered");
  const starts = app.get(`[...[...document.querySelectorAll("#avail-days .ad")].find((d) => d.querySelector(".ad-name span").textContent === ${JSON.stringify(label)}).querySelectorAll(".slot")].map((b) => b.textContent.slice(0, 5))`);
  assert.ok(!starts.includes("10:00"), "10–11 is mine: " + starts);
  assert.ok(!starts.includes("14:00"), "14–15 may be mine: " + starts);
  assert.ok(starts.includes("11:00"), "11–12 is someone else's: " + starts);
  // Free times are picked and written in the email.
  app.run(`[...document.querySelectorAll("#avail-days .slot")][0].click()`);
  app.$("avail-insert").click();
  await wait(20);
  assert.match(app.$("compose-body").value, /I'm free at these times \(.+ time\):\n• /);
});
