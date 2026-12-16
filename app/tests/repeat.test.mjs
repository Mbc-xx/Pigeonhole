// Repeating events: the rules offered and said as in Google Calendar, and what a change
// of one event asks of its series.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const CONN = "calendar:google:me@studio.example";
const CAL = "me@studio.example";
const pad = (n) => String(n).padStart(2, "0");
const key = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const at = (y, m, d, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi);
const unix = (d) => Math.floor(+d / 1000);

const app0 = openApp({});
/// Runs the rules' own code in the app.
async function rules(code) {
  const app = await app0;
  return app.get(`(() => { const R = repeatRules; const day = (y, m, d) => Date.UTC(y, m - 1, d) / 864e5; return ${code}; })()`);
}

test("the repetitions offered are those of Google Calendar for that day", async () => {
  // 16 December 2026 is the third Wednesday; the 30th the last one, and the fifth.
  assert.deepEqual(await rules(`R.presets(day(2026, 12, 16)).map((p) => [p.text, R.format(p.r)])`), [
    ["Daily", "FREQ=DAILY"],
    ["Weekly on Wednesday", "FREQ=WEEKLY;BYDAY=WE"],
    ["Monthly on the third Wednesday", "FREQ=MONTHLY;BYDAY=3WE"],
    ["Annually on December 16", "FREQ=YEARLY"],
    ["Every weekday (Monday to Friday)", "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"],
  ]);
  assert.deepEqual(await rules(`R.presets(day(2026, 12, 30)).map((p) => p.text).slice(2, 3)`), ["Monthly on the last Wednesday"]);
  assert.deepEqual(await rules(`R.presets(day(2026, 2, 25)).map((p) => p.text).slice(2, 4)`), ["Monthly on the fourth Wednesday", "Monthly on the last Wednesday"]);
});

test("rules are read, said and written back", async () => {
  const say = (rule) => rules(`(() => { const r = R.parse(${JSON.stringify(rule)}, day(2026, 12, 16), 540); return r && [R.label(r), R.format(r)]; })()`);
  assert.deepEqual(await say("FREQ=WEEKLY;WKST=SU;INTERVAL=2;BYDAY=WE,MO;COUNT=13"), ["Every 2 weeks on Monday, Wednesday, 13 times", "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=SU;COUNT=13"]);
  assert.deepEqual(await say("FREQ=MONTHLY;BYDAY=WE;BYSETPOS=-1"), ["Monthly on the last Wednesday", "FREQ=MONTHLY;BYDAY=-1WE"]);
  assert.deepEqual(await say("FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=16"), ["Annually on December 16", "FREQ=YEARLY"]);
  assert.deepEqual(await say("FREQ=DAILY;UNTIL=20261231"), ["Daily, until Dec 31, 2026", "FREQ=DAILY;UNTIL=20261231"]);
  assert.equal(await say("FREQ=MONTHLY;BYMONTHDAY=1,15"), null, "kept as it is, not guessed");
  // An end at the hour of the last event leaves it in; a minute before, out.
  const until = (d) => d.toISOString().replace(/[-:]|\.\d+/g, "");
  assert.match((await say("FREQ=DAILY;UNTIL=" + until(at(2026, 12, 31, 9, 0))))[0], /Dec 31/);
  assert.match((await say("FREQ=DAILY;UNTIL=" + until(at(2026, 12, 31, 8, 59))))[0], /Dec 30/);
});

/// What is asked for a change of one event of a series.
function ask({ rule, first = [2026, 12, 2], event = [2026, 12, 16], to = event, h = 9, toH = 9, original, scope, chosen }) {
  const t = (d, hh) => `new Date(${d[0]}, ${d[1] - 1}, ${d[2]}, ${hh})`;
  return rules(`(() => {
    const S = R.series({ first: { start: +${t(first, 9)} / 1000, end: +${t(first, 10)} / 1000, all_day: false }, rule: ${JSON.stringify(rule)} });
    const e = { id: "i", series: "s", s: ${t(event, h)}, e: ${t(event, h + 1)}, original: ${original ? `+${t(original, 9)} / 1000` : "null"} };
    try { return R.change(S, e, { s: ${t(to, toH)}, e: ${t(to, toH + 1)}, all_day: false }, ${JSON.stringify(scope)}, ${chosen === undefined ? "undefined" : chosen === null ? "null" : `R.parse(${JSON.stringify(chosen)}, R.dayNo(${t(to, 9)}))`}); }
    catch (err) { return "error: " + err.message; }
  })()`);
}

test("all events moved to another day take their rule along", async () => {
  let p = await ask({ rule: "FREQ=WEEKLY;BYDAY=WE", to: [2026, 12, 17], toH: 11, scope: "all" });
  assert.equal(p.repeat.rule, "FREQ=WEEKLY;BYDAY=TH");
  assert.deepEqual(p.change.first, { start: "2026-12-03T11:00:00", end: "2026-12-03T12:00:00" });
  // Of Mondays and Wednesdays only the Wednesdays move: the first Monday stays.
  p = await ask({ rule: "FREQ=WEEKLY;BYDAY=MO,WE", first: [2026, 11, 30], to: [2026, 12, 17], scope: "all" });
  assert.equal(p.repeat.rule, "FREQ=WEEKLY;BYDAY=MO,TH");
  assert.equal(p.change.first.start, "2026-11-30T09:00:00");
  // The third Wednesday to the third Thursday, though the first one is 6 days earlier in January.
  p = await ask({ rule: "FREQ=MONTHLY;BYDAY=3WE", first: [2026, 1, 21], event: [2026, 3, 18], to: [2026, 3, 19], scope: "all" });
  assert.equal(p.repeat.rule, "FREQ=MONTHLY;BYDAY=3TH");
  assert.equal(p.change.first.start, "2026-01-15T09:00:00");
  // Across summer time the hour on the clock stays.
  p = await ask({ rule: "FREQ=WEEKLY;BYDAY=SA", first: [2026, 3, 28], event: [2026, 3, 28], to: [2026, 3, 30], scope: "all" });
  assert.equal(p.change.first.start, "2026-03-30T09:00:00");
  // Only the title changed: neither the rule nor the times are written.
  p = await ask({ rule: "FREQ=WEEKLY;BYDAY=WE", scope: "all" });
  assert.equal(p.repeat, null);
  assert.equal(p.change.first, undefined);
});

test("this and the following split the series", async () => {
  let p = await ask({ rule: "FREQ=WEEKLY;BYDAY=WE;COUNT=10", scope: "following" });
  assert.equal(p.change.scope, "following");
  assert.equal(p.change.before.rule, "FREQ=WEEKLY;BYDAY=WE;UNTIL=20261215");
  assert.match(p.change.before.until, /^2026121[56]T\d{6}Z$/);
  assert.equal(p.repeat.rule, "FREQ=WEEKLY;BYDAY=WE;COUNT=8", "two were before");
  assert.equal(p.start, "2026-12-16T09:00:00");
  // From the first event on it is the whole series.
  p = await ask({ rule: "FREQ=WEEKLY;BYDAY=WE", event: [2026, 12, 2], to: [2026, 12, 2], toH: 10, scope: "following" });
  assert.equal(p.change.scope, "all");
  // An event moved alone, from Wednesday to Tuesday, still splits at its Wednesday.
  p = await ask({ rule: "FREQ=WEEKLY;BYDAY=WE", event: [2026, 12, 15], original: [2026, 12, 16], scope: "following" });
  assert.equal(p.change.before.rule, "FREQ=WEEKLY;BYDAY=WE;UNTIL=20261215");
  assert.equal(p.start, "2026-12-16T09:00:00");
});

test("another repetition, or none, for the following or for all", async () => {
  let p = await ask({ rule: "FREQ=WEEKLY;BYDAY=WE", scope: "all", chosen: "FREQ=WEEKLY;BYDAY=FR;COUNT=4" });
  assert.equal(p.repeat.rule, "FREQ=WEEKLY;BYDAY=FR;COUNT=4");
  assert.equal(p.change.first.start, "2026-12-04T09:00:00", "the first Friday");
  p = await ask({ rule: "FREQ=WEEKLY;BYDAY=WE", scope: "following", chosen: "FREQ=MONTHLY;BYMONTHDAY=16" });
  assert.equal(p.repeat.rule, "FREQ=MONTHLY;BYMONTHDAY=16");
  p = await ask({ rule: "FREQ=WEEKLY;BYDAY=WE", scope: "all", chosen: null });
  assert.deepEqual([p.repeat.rule, p.start], ["", "2026-12-16T09:00:00"]);
  assert.match(await ask({ rule: "FREQ=WEEKLY;BYDAY=WE", scope: "following", chosen: "FREQ=DAILY;UNTIL=20261201" }), /ends before it starts/);
});

test("a rule that is not understood is kept, and never guessed", async () => {
  const rule = "FREQ=MONTHLY;BYMONTHDAY=2,16;COUNT=9";
  let p = await ask({ rule, toH: 10, scope: "all" });
  assert.equal(p.repeat.rule, rule);
  assert.match(await ask({ rule, to: [2026, 12, 17], scope: "all" }), /^error: .*calendar's own page/);
  assert.match(await ask({ rule, scope: "following" }), /^error: /);
  p = await ask({ rule: "FREQ=MONTHLY;BYMONTHDAY=2,16", scope: "following" });
  assert.equal(p.change.before.rule, "FREQ=MONTHLY;BYMONTHDAY=2,16;UNTIL=20261215");
});

test("the times before a day are counted with the interval", async () => {
  const n = (rule, from, to) => rules(`R.timesBefore(R.parse("${rule}", day(${from})), day(${from}), day(${to}))`);
  assert.equal(await n("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE", "2026,12,2", "2026,12,30"), 4, "2, 14, 16 and 28 December");
});

// ---------- in the window ----------

/// A weekly event of which the first was two weeks ago, and what the app asks.
async function withSeries(rule) {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  const first = new Date(day.getFullYear(), day.getMonth(), day.getDate() - 14, 9);
  const s = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9);
  const ev = (id, d, more) => ({ conn: CONN, calendar: CAL, id, title: "Weekly sync", location: "", notes: "", start: unix(d), end: unix(d) + 3600, all_day: false, start_date: "", end_date: "", status: "confirmed", free: false, meet_url: "", meet_kind: "", attendees: [], organizer: CAL, organizer_name: "", i_organize: true, my_response: "", series: null, original: null, ical_uid: "x", web_link: "", ...more });
  const asked = [];
  const note = (cmd, result) => (a) => (asked.push([cmd, structuredClone(a)]), result);
  const snap = () => ({ calendars: [{ conn: CONN, id: CAL, name: "Work", color: "#4f8fd6", read_only: false, primary: true, meet: "meet", meet_provider: "hangoutsMeet" }], events: [ev("s_3", s, { series: "s" })], errors: [], synced: 1 });
  const settings = { connections: [{ provider: "gmail", email: "me@studio.example" }], calendars: {}, default_calendar: "", work_from: "09:00", work_to: "18:00", work_days: [1, 2, 3, 4, 5, 6, 7], reminder_minutes: 0, count_maybe: true, slot_minutes: 60 };
  const app = await openApp({
    handlers: {
      calendar_providers: () => ["gmail"],
      calendar_settings: () => structuredClone(settings),
      save_calendar_settings: () => null,
      calendar_cached: snap,
      calendar_sync: snap,
      calendar_by_uid: () => [],
      calendar_series: () => ({ first: ev("s", first), rule: rule(s) }),
      calendar_save_event: note("save", null),
      calendar_delete_event: note("delete", null),
      calendar_end_series: note("end", null),
    },
  });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.run(`local.set("cal-view", "day")`);
  app.$("nav-calendar").click();
  await wait(60);
  const doc = app.$("nav-calendar").ownerDocument;
  const peek = async () => {
    const box = doc.querySelector("#cal-main .ev");
    const M = doc.defaultView.MouseEvent;
    for (const [type, on] of [["pointerdown", box], ["pointerup", doc.defaultView]]) on.dispatchEvent(new M(type, { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
    await wait(40);
  };
  const button = (text) => [...doc.querySelectorAll("#cal-peek button")].find((b) => b.textContent.trim() === text || b.title === text);
  const choose = async (scope) => {
    doc.querySelector(`[name=cal-scope][value=${scope}]`).checked = true;
    doc.querySelector("#cal-series-form [type=submit]").click();
    await wait(60);
  };
  return { app, doc, asked, s, peek, button, choose };
}
const CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const weekly = (s) => `FREQ=WEEKLY;BYDAY=${CODES[s.getDay()]}`;

test("the popup says how an event repeats, and Delete asks which ones", async () => {
  const w = await withSeries(weekly);
  await w.peek();
  assert.match(w.app.$("cal-peek").textContent, new RegExp(`Weekly on ${NAMES[w.s.getDay()]}`));
  w.button("Delete").click();
  assert.equal(w.app.$("cal-series-q").textContent, "Delete recurring event");
  assert.deepEqual([...w.doc.querySelectorAll("#cal-series label")].map((l) => l.textContent.trim()), ["This event", "This and following events", "All events"]);
  await w.choose("following");
  const [cmd, a] = w.asked[0];
  assert.deepEqual([cmd, a.id], ["end", "s"]);
  const before = new Date(w.s.getFullYear(), w.s.getMonth(), w.s.getDate() - 1);
  assert.equal(a.rule.rule, `${weekly(w.s)};UNTIL=${key(before).replace(/-/g, "")}`);
});

test("the editor changes how a series repeats, for the following or for all", async () => {
  const w = await withSeries(weekly);
  await w.peek();
  w.button("Edit").click();
  await wait(40);
  const sel = w.app.$("ev-repeat");
  assert.equal(sel.disabled, false);
  assert.equal(sel.selectedOptions[0].textContent, `Weekly on ${NAMES[w.s.getDay()]}`);
  sel.value = "custom";
  sel.onchange();
  assert.equal(w.app.$("cal-repeat").hidden, false);
  const set = (id, v) => ((w.app.$(id).value = v), w.app.$(id).dispatchEvent(new w.doc.defaultView.Event("input", { bubbles: true })));
  set("rep-interval", "2");
  assert.equal(w.app.$("rep-freq").selectedOptions[0].textContent, "weeks");
  const count = w.doc.querySelector("[name=rep-end][value=count]");
  count.checked = true;
  count.dispatchEvent(new w.doc.defaultView.Event("input", { bubbles: true }));
  assert.equal(w.app.$("rep-count").value, "13");
  w.doc.querySelector("#cal-repeat-form [type=submit]").click();
  assert.equal(sel.selectedOptions[0].textContent, `Every 2 weeks on ${NAMES[w.s.getDay()]}, 13 times`);
  w.app.$("ev-save").click();
  await wait(30);
  assert.equal(w.app.$("cal-series-one").hidden, true, "a repetition is never of one event");
  await w.choose("all");
  const [cmd, a] = w.asked[0];
  assert.equal(cmd, "save");
  assert.equal(a.change.scope, "all");
  assert.equal(a.input.repeat.rule, `FREQ=WEEKLY;INTERVAL=2;BYDAY=${CODES[w.s.getDay()]};COUNT=13`);
});

test("a new event repeats as chosen, and its repetition follows the date", async () => {
  const w = await withSeries(weekly);
  w.app.$("cal-new")?.click();
  if (w.app.$("cal-editor").hidden) w.doc.dispatchEvent(new w.doc.defaultView.KeyboardEvent("keydown", { key: "n", bubbles: true }));
  await wait(30);
  assert.equal(w.app.$("cal-editor").hidden, false);
  const change = (id, v) => ((w.app.$(id).value = v), w.app.$(id).dispatchEvent(new w.doc.defaultView.Event("change", { bubbles: true })));
  change("ev-date", "2026-12-16");
  const pick = [...w.app.$("ev-repeat").options].find((o) => o.textContent === "Weekly on Wednesday");
  change("ev-repeat", pick.value);
  change("ev-date", "2026-12-17");
  assert.equal(w.app.$("ev-repeat").selectedOptions[0].textContent, "Weekly on Thursday");
  w.app.$("ev-save").click();
  await wait(60);
  const [, a] = w.asked[0];
  assert.deepEqual(a.change, {});
  assert.equal(a.input.repeat.rule, "FREQ=WEEKLY;BYDAY=TH");
  assert.match(a.input.start, /^2026-12-17T/);
});
