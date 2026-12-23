// The calendar: a shared calendar shows only the events tagged with my letter, and
// the free times offered in an email leave out what is mine, never what is others'.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp, card } from "./harness.mjs";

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

function fakeCalendar(day, extra = [], choices = {}) {
  const at = (h) => Math.floor(+day / 1000) + h * 3600;
  const ev = (id, title, from, to) => ({ conn: CONN, calendar: SHARED, id, title, location: "", notes: "", start: at(from), end: at(to), all_day: false, start_date: "", end_date: "", status: "confirmed", free: false, meet_url: "", meet_kind: "", attendees: [], organizer: "office@studio.example", organizer_name: "", i_organize: false, my_response: "", series: null, ical_uid: id + "@x", web_link: "" });
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const next = new Date(day);
  next.setDate(next.getDate() + 1);
  // All-day notes I typed myself: being their organizer does not make them mine.
  const allDay = (id, title) => ({ ...ev(id, title, 0, 0), all_day: true, start_date: key(day), end_date: key(next), i_organize: true, organizer: "me@studio.example" });
  const events = [ev("a", "[M] Offer review", 10, 11), ev("b", "[L] Supplier call", 11, 12), ev("c", "[am] Maybe meeting", 14, 15), allDay("d", "[M] Trade fair"), allDay("e", "Luca: holiday")];
  for (const [id, title, from, to, fields] of extra) events.push({ ...ev(id, title, from, to), ...fields });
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
    ...choices,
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
  const titles = () => app.get(`[...document.querySelectorAll("#cal-main .ev .t")].map((s) => s.textContent)`);
  assert.deepEqual(titles().sort(), ["[M] Offer review", "[am] Maybe meeting"]);
  assert.equal(app.get(`document.querySelector("#cal-main .ev.maybe .t").textContent`), "[am] Maybe meeting");
  const allDayTitles = () => app.get(`[...document.querySelectorAll("#cal-main .ev-allday")].map((s) => s.textContent)`);
  assert.deepEqual(allDayTitles(), ["[M] Trade fair"]);
  const show = app.run(`[...document.querySelectorAll(".cal-rule .link-btn")][0]`);
  assert.match(show.textContent, /2 others hidden/);
  show.click();
  await wait(20);
  assert.deepEqual(titles().sort(), ["[L] Supplier call", "[M] Offer review", "[am] Maybe meeting"]);
  assert.equal(app.get(`document.querySelector("#cal-main .ev.others .t").textContent`), "[L] Supplier call");
  assert.deepEqual(allDayTitles().sort(), ["Luca: holiday", "[M] Trade fair"]);
});

test("a calendar's settings pick its color, only in Pigeonhole, and turning the rule off makes every event yours", async () => {
  const day = nextWorkday();
  const saved = [];
  const app = await openApp({ handlers: { ...fakeCalendar(day), save_calendar_settings: (a) => (saved.push(structuredClone(a.settings)), null) } });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.$("nav-calendar").click();
  await wait(50);
  const item = () => app.run(`document.querySelector("#cal-list .cal-item")`);
  assert.equal(item().style.getPropertyValue("--cal"), "#d4558a");
  app.run(`document.querySelector("#cal-list .cal-gear")`).click();
  await wait(20);
  assert.equal(app.$("rules-title").textContent, "Studio settings");
  assert.equal(app.$("rules-on").checked, true);
  assert.equal(app.$("rules-fields").hidden, false);
  // The service's color first, chosen; then the palette.
  const swatches = () => app.get(`[...document.querySelectorAll("#cal-color-list .cal-color")].map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-checked")])`);
  assert.deepEqual(swatches()[0], ["As in Google", "true"]);
  app.run(`[...document.querySelectorAll("#cal-color-list .cal-color")].find((b) => b.getAttribute("aria-label") === "#43a07a")`).click();
  // The rule off: the save stays possible without a letter.
  app.$("rules-on").click();
  await wait(10);
  assert.equal(app.$("rules-fields").hidden, true);
  assert.equal(app.$("rules-save").disabled, false);
  app.$("rules-save").click();
  await wait(20);
  const pref = saved.at(-1).calendars[`${CONN}|${SHARED}`];
  assert.equal(pref.color, "#43a07a");
  assert.equal(pref.rule, null);
  assert.equal(item().style.getPropertyValue("--cal"), "#43a07a");
  // Back to the service's color.
  app.run(`document.querySelector("#cal-list .cal-gear")`).click();
  await wait(20);
  assert.deepEqual(swatches().find((s) => s[1] === "true"), ["#43a07a", "true"]);
  assert.equal(app.$("rules-on").checked, false);
  app.run(`document.querySelector("#cal-color-list .cal-color.service")`).click();
  app.$("rules-save").click();
  await wait(20);
  assert.equal(saved.at(-1).calendars[`${CONN}|${SHARED}`].color, null);
  assert.equal(item().style.getPropertyValue("--cal"), "#d4558a");
});

test("the calendar beside the email shows my events and the maybes, never the others', and a time offered goes in the email", async () => {
  const day = nextWorkday();
  const app = await openApp({ handlers: fakeCalendar(day) });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.$("compose").click();
  await wait(20);
  assert.equal(app.$("avail").hidden, true);
  app.$("avail-toggle").click();
  await app.until(() => app.$("avail-days").querySelector(".ad"), "the days ahead");
  const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  const row = `document.querySelector('#avail-days .ad[data-day="${key}"]')`;
  assert.ok(app.get(`!!${row}`), "the day is shown");
  const titles = app.get(`[...${row}.querySelectorAll(".ev .t")].map((s) => s.textContent).sort()`);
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

test("the free times open beside any email, without answering, and go in a reply or the quick reply", async () => {
  const day = nextWorkday();
  const c = card(1, { from_address: "client@acme.example", date: 1_000_000 });
  const read_message = () => ({
    from: "Client", reply_address: "client@acme.example", to: "me@studio.example", all_recipients: ["me@studio.example"], cc: "", bcc: "",
    message_id: "<m1@example.com>", in_reply_to: null, references: [], subject: "Next meeting", date: c.date,
    text: "When are you free?", html: null, has_remote_content: false, invite: null, attachments: [],
  });
  const app = await openApp({ data: { INBOX: [c] }, handlers: { ...fakeCalendar(day), read_message, load_thread: () => [{ folder: "INBOX", card: c }] } });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  await app.run(`openReader("INBOX", ${JSON.stringify(c)})`);
  await wait(30);
  assert.equal(app.$("reader-avail").hidden, false, "on every email");
  app.$("reader-avail").click();
  await app.until(() => app.$("avail-days").querySelector(".ad"), "the days ahead");
  assert.equal(app.$("composer").hidden, true, "nothing written yet");
  assert.ok(app.$("reader-article").classList.contains("with-avail"));
  assert.equal(app.$("reader-avail").getAttribute("aria-pressed"), "true");
  const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  const pick = async () => {
    app.run(`(() => {
      const col = document.querySelector('#avail-days .ad[data-day="${key}"] .tg-col');
      col.getBoundingClientRect = () => ({ left: 0, width: 300, top: 0, height: 1000, right: 300, bottom: 1000 });
      col.dispatchEvent(new MouseEvent("pointerdown", { clientY: 152, button: 0, bubbles: true }));
      window.dispatchEvent(new MouseEvent("pointerup", { clientY: 152 }));
    })()`);
    await wait(10);
    app.run(`document.querySelector(".avail-menu .am-item").click()`);
    await wait(10);
  };
  await pick();
  assert.equal(app.$("avail-insert").textContent, "Reply with it");
  // In the quick reply, when it is open.
  app.$("reader-quick").click();
  await wait(20);
  assert.equal(app.$("avail-insert").textContent, "Put it in the reply");
  app.$("quick-reply-text").value = "Hello,";
  app.$("avail-insert").click();
  await wait(20);
  assert.match(app.$("quick-reply-text").value, /^Hello,\n\nI'm free at these times .+\n• .+, 11:00–12:00/);
  assert.equal(app.$("composer").hidden, true);
  // Otherwise a reply opens with them, the panel beside it.
  app.$("quick-reply-text").value = "";
  app.$("quick-reply").hidden = true;
  await pick();
  app.$("avail-insert").click();
  await app.until(() => !app.$("composer").hidden && /11:00–12:00/.test(app.$("compose-body").value), "the reply with the times");
  assert.match(app.$("compose-body").value, /^I'm free at these times/);
  assert.ok(app.$("compose-form").classList.contains("with-avail"));
  assert.ok(!app.$("reader-article").classList.contains("with-avail"));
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

/// Opens the calendar on the week of `title`; returns where events are drawn.
async function openWeekOf(app, title) {
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.run(`local.set("cal-view", "week")`);
  app.$("nav-calendar").click();
  await wait(20);
  const find = (t) => `[...document.querySelectorAll("#cal-main .tg-col .ev")].find((b) => b.textContent.includes(${JSON.stringify(t)}))`;
  await app.until(() => app.get(`!!${find(title)}`) || (app.$("cal-next").click(), false), title);
  return (t) => app.get(`(() => { const b = ${find(t)}; const n = (v) => Number(/([\\d.]+) \\* \\(/.exec(v)[1]); return { x: n(b.style.left), w: n(b.style.width), top: parseFloat(b.style.top), height: parseFloat(b.style.height), room: parseFloat(b.querySelector(".in").style.height) }; })()`);
}

const r2 = (v) => Math.round(v * 100) / 100;
const zOf = (app, t) => Number(app.get(`[...document.querySelectorAll("#cal-main .tg-col .ev")].find((b) => b.textContent.includes(${JSON.stringify(t)})).style.zIndex`));
const cardOf = (t) => `[...document.querySelectorAll("#cal-main .tg-col .ev")].find((b) => b.textContent.includes(${JSON.stringify(t)}))`;

test("events over each other lie like cards: the later one on top, a step in, the covered title moves below", async () => {
  const app = await openApp({ handlers: fakeCalendar(nextWorkday(), [["l", "[M] Long one", 15, 20], ["p", "[M] Parallel", 15.1, 16], ["r", "[M] Alone", 21, 22]]) });
  const at = await openWeekOf(app, "Long one");
  const [long, parallel, alone] = ["Long one", "Parallel", "Alone"].map(at);
  assert.deepEqual([long.x, long.w, r2(parallel.x), r2(parallel.w), alone.x, alone.w], [0, 1, 0.12, 0.88, 0, 1]);
  assert.ok(zOf(app, "Parallel") > zOf(app, "Long one"), "the later one on top");
  assert.ok(app.get(`${cardOf("Long one")}.classList.contains("text-below")`), "the long one's title below the one on it");
  assert.ok(parseFloat(app.get(`${cardOf("Long one")}.querySelector(".in").style.top`)) > 0);
  assert.ok(!app.get(`${cardOf("Alone")}.classList.contains("stacked")`), "alone, as usual");
});

test("events that start together lie on each other, each a step further in", async () => {
  const app = await openApp({ handlers: fakeCalendar(nextWorkday(), [["a", "[M] Call with Daniel", 12, 15], ["b", "[M] Lunch order", 12, 13], ["c", "[M] Print proofs", 12, 12.75], ["d", "[M] Quick note", 12.25, 13]]) });
  const at = await openWeekOf(app, "Call with Daniel");
  const [a, b, c, d] = ["Call with Daniel", "Lunch order", "Print proofs", "Quick note"].map(at);
  assert.deepEqual([a, b, c, d].map((p) => r2(p.x)), [0, 0.12, 0.24, 0.36]);
  assert.ok(a.top === b.top && b.top === c.top, "the same start, the same top");
  assert.ok(zOf(app, "Call with Daniel") < zOf(app, "Lunch order") && zOf(app, "Lunch order") < zOf(app, "Print proofs") && zOf(app, "Print proofs") < zOf(app, "Quick note"));
});

test("a short event keeps its minimum height and lies on the next, whose title moves below it", async () => {
  const app = await openApp({ handlers: fakeCalendar(nextWorkday(), [["s1", "[M] Quick check", 7, 7 + 5 / 60], ["s2", "[M] Early call", 7 + 5 / 60, 8]]) });
  const at = await openWeekOf(app, "Quick check");
  const [a, b] = [at("Quick check"), at("Early call")];
  assert.ok(a.height >= 15 && b.top < a.top + a.height, "the next starts at its time, under the short one");
  assert.ok(app.get(`${cardOf("Quick check")}.classList.contains("over")`));
  assert.ok(zOf(app, "Quick check") > zOf(app, "Early call"), "the short one lies on top");
  assert.ok(parseFloat(app.get(`${cardOf("Early call")}.querySelector(".in").style.top`)) >= a.top + a.height - b.top, "the title of the next moves below it");
});

test("yours hang from the left, someone else's from the right, and what starts later lies on top", async () => {
  const app = await openApp({ handlers: fakeCalendar(nextWorkday(), [["l", "[L] Release check", 12, 12.5], ["m", "[M] Call the printer", 12.25, 12.75], ["r", "[R] Room booking", 12, 13]]) });
  const at = await openWeekOf(app, "Call the printer");
  app.run(`[...document.querySelectorAll(".cal-rule .link-btn")][0].click()`);
  await wait(20);
  const [m, l, r] = ["Call the printer", "Release check", "Room booking"].map(at);
  assert.deepEqual([m.x, m.w], [0, 0.75], "yours from the left");
  assert.deepEqual([r2(l.x), r2(l.w), r2(r.x), r2(r.w)], [0.25, 0.63, 0.25, 0.75], "theirs from the right, the later a step in");
  assert.ok(zOf(app, "Room booking") < zOf(app, "Release check") && zOf(app, "Release check") < zOf(app, "Call the printer"), "by start; the longer below");
  assert.ok(!app.get(`!!document.querySelector("#cal-main .ev.fold")`), "every event its own card");
});

test("with the lane chosen, in the week someone else's events beside yours keep a lane at the right with their titles", async () => {
  const app = await openApp({ handlers: fakeCalendar(nextWorkday(), [["l", "[L] Release check", 12, 12.5], ["m", "[M] Call the printer", 12.25, 12.75], ["r", "[R] Room booking", 12, 12.5], ["p", "[P] Parking slot", 12.6, 13]], { others_lane: true }) });
  const at = await openWeekOf(app, "Call the printer");
  app.run(`[...document.querySelectorAll(".cal-rule .link-btn")][0].click()`);
  await wait(20);
  const m = at("Call the printer");
  assert.deepEqual([m.x, m.w], [0, 0.78], "yours keep the width, never covered");
  // Alone, theirs is a card of its own, its words first.
  const lone = `[...document.querySelectorAll("#cal-main .tg-col .ev.lane")].find((b) => b.textContent.includes("Parking slot"))`;
  assert.ok(app.get(`!!${lone} && !${lone}.classList.contains("fold")`), "its own card");
  assert.equal(app.get(`${lone}.querySelector(".lt").textContent`), "[P] ", "the letters apart, hidden in the lane");
  assert.match(app.get(`${lone}.style.left`), /0\.78/);
  // Two that meet each other share one strip: the first title and how many more.
  const strip = `document.querySelector("#cal-main .tg-col .ev.fold")`;
  assert.equal(app.get(`${strip}.querySelector(".n").textContent`), "+1");
  assert.match(app.get(`${strip}.querySelector(".ft").textContent`), /^\[[LR]\] (Release check|Room booking)$/);
  const rows = app.get(`[...${strip}.querySelectorAll(".fold-row")].map((r) => r.textContent)`);
  assert.deepEqual([...rows].sort(), ["12:00–12:30 [L] Release check", "12:00–12:30 [R] Room booking"], "each with its time");
  assert.match(app.get(`${strip}.getAttribute("aria-label")`), /^2 events not yours: .*Release check.*Room booking|^2 events not yours: .*Room booking.*Release check/);
  assert.match(app.get(`${strip}.style.left`), /0\.78/);
});

test("with the lane chosen, in the day someone else's events beside yours keep their titles in a lane at the right", async () => {
  const day = nextWorkday();
  const app = await openApp({ handlers: fakeCalendar(day, [["l", "[L] Release check", 12, 12.5], ["m", "[M] Call the printer", 12, 12.75]], { others_lane: true }) });
  await openWeekOf(app, "Call the printer");
  app.run(`[...document.querySelectorAll(".cal-rule .link-btn")][0].click()`);
  await wait(20);
  app.run(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true }))`);
  await wait(20);
  // Straight to that day, from the small month: stepping could go past it while it loads.
  const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  app.run(`document.querySelector('#mini-month [data-drop="${key}"]') || document.querySelector('#mini-month .mini-head button:last-child').click()`);
  app.run(`document.querySelector('#mini-month [data-drop="${key}"]').click()`);
  await app.until(() => app.get(`[...document.querySelectorAll("#cal-main .tg-col .ev")].some((b) => b.textContent.includes("Call the printer"))`), "the day");
  const left = (t) => app.get(`[...document.querySelectorAll("#cal-main .tg-col .ev")].find((b) => b.textContent.includes(${JSON.stringify(t)})).style.left`);
  assert.match(left("Release check"), /0\.7/, "the lane at the right");
  assert.ok(!app.get(`!!document.querySelector("#cal-main .ev.fold")`), "not folded");
});

test("the View menu chooses how events that meet lie, in the day and the week", async () => {
  const saved = [];
  const app = await openApp({ handlers: { ...fakeCalendar(nextWorkday(), [["l", "[L] Release check", 12, 12.5], ["m", "[M] Call the printer", 12.25, 12.75]]), save_calendar_settings: (a) => (saved.push(structuredClone(a.settings)), null) } });
  await openWeekOf(app, "Call the printer");
  app.run(`[...document.querySelectorAll(".cal-rule .link-btn")][0].click()`);
  await wait(20);
  const items = () => app.get(`[...document.querySelectorAll(".view-menu button")].filter((b) => /over each other|in a lane/.test(b.textContent)).map((b) => b.textContent.trim() + ":" + b.getAttribute("aria-checked"))`);
  app.$("cal-view-menu").click();
  assert.deepEqual([...items()], ["Events over each other:true", "Others' events in a lane:false"]);
  app.run(`[...document.querySelectorAll(".view-menu button")].find((b) => /in a lane/.test(b.textContent)).click()`);
  await wait(20);
  assert.equal(saved.at(-1).others_lane, true, "kept with the settings, so in the backup");
  assert.ok(app.get(`!!document.querySelector("#cal-main .ev.lane, #cal-main .ev.fold")`), "theirs in the lane");
  app.$("cal-view-menu").click();
  app.run(`[...document.querySelectorAll(".view-menu button")].find((b) => /over each other/.test(b.textContent)).click()`);
  await wait(20);
  assert.ok(!app.get(`!!document.querySelector("#cal-main .ev.lane, #cal-main .ev.fold")`), "back to cards over each other");
});

test("an invitation shows its day before answering, and is added with the organizer's link", async () => {
  const day = nextWorkday();
  const iso = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  const LINK = "https://teams.microsoft.com/l/meetup-join/abc";
  const invite = (from, to) => ({ method: "REQUEST", uid: "new@example.com", summary: "Project kick-off", location: "Riunione di Microsoft Teams", description: "Agenda", meet_url: LINK, meet_kind: "teams", start: { date: iso, time: from, utc: false, zone: "" }, end: { date: iso, time: to, utc: false, zone: "" }, organizer: "ann@acme.example", organizer_name: "Ann", ics: "" });
  const saved = [];
  const app = await openApp({
    handlers: {
      ...fakeCalendar(day),
      // A calendar that could make Teams meetings of its own.
      calendar_cached: () => {
        const snap = fakeCalendar(day).calendar_cached();
        snap.calendars[0].meet = "teams";
        return snap;
      },
      calendar_save_event: (a) => void saved.push(a),
    },
  });
  const show = async (inv) => {
    app.run(`renderInvite(${JSON.stringify(inv)})`);
    await wait(30);
  };
  await show(invite("10:30", "11:00"));
  assert.ok(!app.$("invite-day").hidden);
  assert.match(app.$("invite-day").textContent, /At the same time: \[M\] Offer review, 10:00 – 11:00/);
  assert.match(app.get(`document.querySelector("#invite-day .inv-own").textContent`), /Project kick-off/);
  assert.ok(app.get(`(() => { const own = document.querySelector("#invite-day .inv-own"); return [...own.parentNode.children].indexOf(own) === own.parentNode.children.length - 1; })()`), "the invitation lies on the rest");
  assert.ok(!/Supplier call/.test(app.$("invite-day").textContent), "others' events stay out");
  await show(invite("12:00", "13:00"));
  assert.match(app.$("invite-day").textContent, /You are free at that time/);

  app.$("invite-add").click();
  await wait(30);
  assert.equal(app.$("ev-link").value, LINK);
  app.run(`document.getElementById("ev-form").requestSubmit()`);
  await app.until(() => saved.length, "the event saved");
  const { meet, link, location, notes, ical_uid } = saved[0].input;
  assert.deepEqual([meet, link, location, notes, ical_uid], ["link", LINK, "Riunione di Microsoft Teams", "Agenda", "new@example.com"]);

  await show({ ...invite("10:30", "11:00"), method: "CANCEL" });
  assert.ok(app.$("invite-day").hidden, "nothing to answer");
  await show(null);
  assert.ok(app.$("invite-day").hidden);
});

test("an invitation's time is read in the organizer's time zone", async () => {
  const app = await openApp();
  const at = (zone) => app.run(`icsDate({ date: "2026-07-01", time: "09:00", utc: false, zone: ${JSON.stringify(zone)} }).date.toISOString()`);
  assert.equal(at("America/New_York"), "2026-07-01T13:00:00.000Z");
  assert.equal(at("Eastern Standard Time"), "2026-07-01T13:00:00.000Z");
  assert.equal(at("/example.org/Europe/Rome"), "2026-07-01T07:00:00.000Z");
  assert.equal(app.run(`icsDate({ date: "2026-07-01", time: "09:00", utc: false, zone: "Odd Time" }).unknownZone`), "Odd Time");
  assert.match(app.run(`describeWhen({ start: { date: "2026-07-01", time: "09:00", zone: "Odd Time" } })`), /organizer's time, Odd Time/);
});

test("the search finds events by their title or their description, without minding accents, and leaves out others' events", async () => {
  const day = nextWorkday();
  const app = await openApp({ handlers: fakeCalendar(day, [["n1", "[M] Budget", 15, 16, { notes: "We talk about the Café plans for next year" }]]) });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.$("nav-calendar").click();
  await wait(20);
  const search = async (text) => {
    app.$("cal-search").value = text;
    app.$("cal-search").dispatchEvent(new app.window.Event("input", { bubbles: true }));
    await wait(200);
    return app.get(`[...document.querySelectorAll("#cal-main .cs-ev")].map((r) => r.querySelector(".cs-title").textContent)`);
  };
  assert.deepEqual(await search("offer"), ["[M] Offer review"], "by the title");
  assert.deepEqual(await search("cafe plans"), ["[M] Budget"], "by the description, every word, accents aside");
  assert.match(app.get(`document.querySelector("#cal-main .cs-ev .snip").textContent`), /Café plans/);
  assert.deepEqual(await search("supplier"), [], "not an event of someone else's");
  assert.match(app.$("cal-main").textContent, /No event has “supplier”/);
  // A double click leaves the search for the event's day.
  await search("budget");
  app.run(`document.querySelector("#cal-main .cs-ev").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
  await app.until(() => app.get(`!!document.querySelector("#cal-main .tg-col")`), "the week again");
  assert.equal(app.$("cal-search").value, "");
});

test("a right click on an event opens the conversation where its meeting link was written", async () => {
  const day = nextWorkday();
  const mail = card(7, { subject: "Design review: the link", preview: "Join at https://meet.google.com/abc-defg-hij" });
  const searched = [];
  const app = await openApp({
    data: { INBOX: [mail] },
    handlers: {
      ...fakeCalendar(day, [["m1", "[M] Design review", 9, 10, { meet_url: "https://meet.google.com/abc-defg-hij", meet_kind: "meet" }], ["m2", "[M] Other call", 16, 17, { meet_url: "https://zoom.us/j/98765432100", meet_kind: "zoom" }]]),
      search_local: () => [],
      search_emails: ({ query, inBody }) => (searched.push([query.words, inBody]), query.words[0] === "abc-defg-hij" ? [{ folder: "INBOX", card: mail }] : []),
    },
  });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.run(`local.set("cal-view", "week")`);
  app.$("nav-calendar").click();
  await wait(20);
  await app.until(() => app.get(`[...document.querySelectorAll(".tg-col .ev")].some((b) => b.textContent.includes("Design review"))`) || (app.$("cal-next").click(), false), "the week of the event");
  const rightClick = (title) =>
    app.run(`[...document.querySelectorAll(".tg-col .ev")].find((b) => b.textContent.includes(${JSON.stringify(title)})).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }))`);
  const choose = (text) => app.run(`[...document.querySelectorAll(".ev-menu button")].find((b) => b.textContent === ${JSON.stringify(text)}).click()`);

  // No email holds the Zoom link: the title can be searched instead.
  rightClick("Other call");
  choose("Open the email with the link");
  await app.until(() => /No email holds the link/.test(app.$("toast").textContent), "the toast");
  assert.deepEqual(searched.map(([w]) => w[0]), ["98765432100", "98765432100"], "the meeting's number, in the main folders then the rest");

  rightClick("Design review");
  assert.ok(app.get(`!!document.querySelector(".ev-menu")`), "the menu");
  choose("Open the email with the link");
  await app.until(() => app.$("reader-subject").textContent === "Design review: the link", "the conversation open");
  assert.ok(searched.at(-1)[1], "the text of the emails is searched");
  assert.ok(!app.$("board-screen").classList.contains("calendar-mode"), "back to the email");
});

test("a calendar account is removed from the settings, after the app's own question", async () => {
  const fake = fakeCalendar(nextWorkday());
  const left = { ...fake.calendar_settings(), connections: [] };
  const app = await openApp({ handlers: { ...fake, calendar_disconnect: () => left } });
  app.document.querySelector('.tabs .tab[data-tab="calendar"]').click();
  await app.until(() => app.document.querySelector("#cal-conns button"), "the account");
  const remove = () => app.document.querySelector("#cal-conns button").click();
  const answer = (label) => [...app.document.querySelectorAll("#dialog-buttons button")].find((b) => b.textContent === label).click();
  remove();
  answer("Cancel");
  await wait(20);
  assert.equal(app.called("calendar_disconnect").length, 0);
  remove();
  assert.match(app.$("dialog-message").textContent, /me@studio\.example/);
  answer("Remove");
  await app.until(() => !app.document.querySelector("#cal-conns .cal-conn"), "the account gone");
  assert.equal(app.called("calendar_disconnect")[0].conn, CONN);
});

test("an event is copied to another calendar with its time, place, notes and meeting link, not its guests", async () => {
  const day = nextWorkday();
  const LINK = "https://teams.microsoft.com/l/meetup-join/abc";
  const MINE = "calendar:microsoft:me@work.example";
  const fake = fakeCalendar(day, [["t", "[M] Supplier visit", 9, 10, { location: "Room 4", notes: "Bring the samples", meet_url: LINK, meet_kind: "teams", attendees: [{ name: "Ann", email: "ann@acme.example", response: "accepted", me: false, organizer: false, optional: false }] }]]);
  const withMine = () => {
    const snap = fake.calendar_cached();
    snap.calendars.push({ conn: MINE, id: "work", name: "Work", color: "#3b7be0", read_only: false, primary: true, meet: "teams", meet_provider: "teamsForBusiness" });
    // My own event lives in my Microsoft calendar; the shared one is Google's.
    const t = snap.events.find((e) => e.id === "t");
    Object.assign(t, { conn: MINE, calendar: "work" });
    return snap;
  };
  const saved = [];
  const app = await openApp({ handlers: { ...fake, calendar_cached: withMine, calendar_sync: withMine, calendar_save_event: (a) => void saved.push(a) } });
  await openWeekOf(app, "Supplier visit");
  app.run(`[...document.querySelectorAll("#cal-main .tg-col .ev")].find((b) => b.textContent.includes("Supplier visit")).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }))`);
  app.run(`[...document.querySelectorAll(".ev-menu button")].find((b) => b.textContent === "Copy to a calendar…").click()`);
  await wait(20);
  assert.equal(app.$("ev-heading").textContent, "Copy the event");
  assert.ok(!app.$("ev-copy-note").hidden);
  assert.ok(!/Overlaps/.test(app.$("cal-editor").textContent), "not with the event it is copied from");
  const title = app.$("ev-title");
  assert.equal(app.document.activeElement, title);
  assert.equal([title.selectionStart, title.selectionEnd].join(), `${title.value.length},${title.value.length}`, "the caret at the end of the title");
  assert.match(app.$("ev-copy-note").textContent, /^Copied from Work · Microsoft 365\./);
  assert.match(app.$("ev-save").textContent, /^Copy to /);
  title.value = "[M] Visit from the supplier";
  app.run(`document.getElementById("ev-form").requestSubmit()`);
  await app.until(() => saved.length && app.$("cal-editor").hidden, "the copy saved");
  const { conn, calendar, change, input } = saved[0];
  assert.deepEqual([conn, calendar, JSON.stringify(change)], [CONN, SHARED, "{}"], "into the other calendar, as a new event");
  assert.deepEqual([input.title, input.location, input.notes, input.meet, input.link], ["[M] Visit from the supplier", "Room 4", "Bring the samples", "link", LINK]);
  assert.equal(JSON.stringify(input.attendees), "[]");
  assert.match(String(input.start), /T09:00/);
  assert.match(String(input.end), /T10:00/);
  assert.equal(app.run(`local.get("cal-copy-to")`), `${CONN}|${SHARED}`);
});

test("changing the calendar of an event says it moves it, and can make a copy instead; a copy can be undone", async () => {
  const day = nextWorkday();
  const fake = fakeCalendar(day, [["t", "[M] Supplier visit", 9, 10, { attendees: [{ name: "Ann", email: "ann@acme.example", response: "accepted", me: false, organizer: false, optional: false }] }]]);
  const withTwo = () => {
    const snap = fake.calendar_cached();
    snap.calendars.push({ conn: CONN, id: "second", name: "Second", color: "#3b7be0", read_only: false, primary: false, meet: "" });
    return snap;
  };
  const saved = [];
  const deleted = [];
  const app = await openApp({
    handlers: { ...fake, calendar_cached: withTwo, calendar_sync: withTwo, calendar_save_event: (a) => (saved.push(a), { id: "new1" }), calendar_delete_event: (a) => void deleted.push(a) },
  });
  await openWeekOf(app, "Supplier visit");
  app.run(`[...document.querySelectorAll("#cal-main .tg-col .ev")].find((b) => b.textContent.includes("Supplier visit")).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }))`);
  assert.deepEqual(app.get(`[...document.querySelectorAll(".ev-menu button")].map((b) => b.textContent)`), ["Details", "Edit", "Copy to a calendar…", "Delete"]);
  assert.ok(app.get(`[...document.querySelectorAll("#cal-main .ev.selected")].some((b) => b.textContent.includes("Supplier visit"))`), "the card the menu is about");
  app.run(`[...document.querySelectorAll(".ev-menu button")].find((b) => b.textContent === "Edit").click()`);
  await wait(20);
  assert.ok(app.$("ev-move-note").hidden);
  assert.equal(app.$("ev-save").textContent, "Save");
  app.run(`[...document.querySelectorAll("#ev-cal-pick .cal-opt")].find((b) => b.textContent.startsWith("Second")).click()`);
  assert.ok(!app.$("ev-move-note").hidden);
  assert.match(app.$("ev-move-note").textContent, /guests get a new invitation/);
  assert.equal(app.$("ev-save").textContent, "Move to Second");
  app.$("ev-make-copy").click();
  assert.equal(app.$("ev-heading").textContent, "Copy the event");
  assert.ok(app.$("ev-move-note").hidden);
  assert.equal(app.$("ev-save").textContent, "Copy to Second");
  app.run(`document.getElementById("ev-form").requestSubmit()`);
  await app.until(() => saved.length && app.$("cal-editor").hidden, "the copy saved");
  assert.equal(deleted.length, 0, "the original stays");
  assert.equal(JSON.stringify(saved[0].change), "{}");
  assert.equal(JSON.stringify(saved[0].input.attendees), "[]");
  assert.match(app.$("toast").textContent, /Copied to Second/);
  app.run(`[...document.querySelectorAll("#toast button")].find((b) => b.textContent === "Undo").click()`);
  await app.until(() => deleted.length, "the copy removed");
  assert.deepEqual([deleted[0].calendar, deleted[0].id], ["second", "new1"]);
});

test("a failed save says why in plain words and keeps the editor open", async () => {
  const app = await openApp({ handlers: { ...fakeCalendar(nextWorkday()), calendar_save_event: () => Promise.reject("HTTP 401 Unauthorized: token expired") } });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.$("nav-calendar").click();
  await wait(20);
  app.run(`document.getElementById("cal-new").click()`);
  await wait(20);
  app.$("ev-title").value = "Plan";
  app.run(`document.getElementById("ev-form").requestSubmit()`);
  await app.until(() => /sign in again/.test(app.$("toast").textContent), "the reason");
  assert.match(app.$("toast").textContent, /Your event is still here/);
  assert.ok(!app.$("cal-editor").hidden);
});

test("the details show the place without the meeting link, which is on the Join button", async () => {
  const LINK = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=x";
  const app = await openApp({ handlers: fakeCalendar(nextWorkday(), [["t", "[M] Weekly sync", 9, 10, { location: `Riunione di Microsoft Teams ${LINK}`, meet_url: LINK, meet_kind: "teams" }]]) });
  await openWeekOf(app, "Weekly sync");
  app.run(`[...document.querySelectorAll("#cal-main .tg-col .ev")].find((b) => b.textContent.includes("Weekly sync")).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }))`);
  app.run(`[...document.querySelectorAll(".ev-menu button")].find((b) => b.textContent === "Details").click()`);
  await wait(20);
  const lines = app.get(`[...document.querySelectorAll("#cal-peek .pk-line")].map((l) => l.textContent)`);
  assert.ok(lines.includes("Riunione di Microsoft Teams"), lines.join(" | "));
  assert.ok(!lines.some((l) => l.includes(LINK)));
});

test("an event opens with the keyboard and the focus comes back to it", async () => {
  const app = await openApp({ handlers: fakeCalendar(nextWorkday(), [["k", "[M] Keyboard check", 10, 11]]) });
  await openWeekOf(app, "Keyboard check");
  app.run(`window.__box = [...document.querySelectorAll("#cal-main .tg-col .ev")].find((b) => b.textContent.includes("Keyboard check")); __box.focus(); __box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
  assert.equal(app.get(`__box.getAttribute("role") + " " + __box.tabIndex`), "button 0");
  assert.ok(!app.$("cal-peek").hidden);
  assert.ok(app.get(`document.getElementById("cal-peek").contains(document.activeElement)`), "the keys go on in the popup");
  app.run(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await wait(10);
  assert.ok(app.$("cal-peek").hidden);
  assert.ok(app.get(`document.activeElement === __box || document.activeElement.textContent.includes("Keyboard check")`), "back on the card");
});

test("Mail and Calendar are two sections: an email being written is put aside and opens again on the way back", async () => {
  const day = nextWorkday();
  const app = await openApp({ handlers: fakeCalendar(day) });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  const section = () => app.get(`document.getElementById("board-screen").classList.contains("calendar-mode") ? "calendar" : "mail"`);
  assert.equal(app.$("nav-mail").getAttribute("aria-current"), "page", "the mail is the section shown");
  // Writing an email, then the calendar: the email goes aside, nothing is closed.
  app.$("compose").click();
  await wait(20);
  app.$("compose-subject").value = "Workshop dates";
  assert.equal(app.$("draft-dot").hidden, false, "a dot on Mail says an email is being written");
  app.$("nav-calendar").click();
  await wait(30);
  assert.equal(section(), "calendar");
  assert.equal(app.$("nav-calendar").getAttribute("aria-current"), "page");
  assert.ok(app.$("composer").classList.contains("minimized") && !app.$("composer").hidden, "the email is put aside, not closed");
  assert.equal(app.$("compose-title").textContent, "Workshop dates", "the tab shows its subject");
  // Back to the mail: the email opens again where it was, and the board is as it was.
  app.$("nav-mail").click();
  await wait(20);
  assert.equal(section(), "mail");
  assert.ok(!app.$("composer").classList.contains("minimized"), "the email opens again");
  assert.ok(app.$("nav-board").classList.contains("active"), "the board is still the mail's view");
  // ⌘2 and ⌘1 do the same from the keyboard.
  const key = (k) => app.run(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "${k}", metaKey: true, bubbles: true }))`);
  key("2");
  await wait(30);
  assert.equal(section(), "calendar");
  assert.ok(app.$("composer").classList.contains("minimized"));
  key("1");
  await wait(20);
  assert.equal(section(), "mail");
  assert.ok(!app.$("composer").classList.contains("minimized"));
  // An email put aside by hand stays aside when coming back.
  app.$("compose-minimize").click();
  key("2");
  await wait(30);
  key("1");
  await wait(20);
  assert.ok(app.$("composer").classList.contains("minimized"), "it was already aside: it stays a tab");
});

test("with an email open, the top bar's search first puts the email aside", async () => {
  const day = nextWorkday();
  const app = await openApp({ handlers: fakeCalendar(day) });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.$("compose").click();
  await wait(20);
  app.$("search").click();
  assert.ok(app.$("composer").classList.contains("minimized"), "the search would filter a board nobody sees");
});

test("one View menu: the views with their keys, the weekend, how events that meet lie", async () => {
  const day = nextWorkday();
  const saved = [];
  const app = await openApp({ handlers: { ...fakeCalendar(day), save_calendar_settings: (a) => (saved.push(structuredClone(a.settings)), null) } });
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.run(`local.set("cal-view", "week")`);
  app.$("nav-calendar").click();
  await app.until(() => app.$("cal-view-label").textContent === "Week", "the view's name on the button");
  app.$("cal-view-menu").click();
  const lines = app.get(`[...document.querySelectorAll(".view-menu button")].map((b) => [b.textContent, b.getAttribute("aria-checked")])`);
  assert.deepEqual(lines, [["DayD", "false"], ["WeekW", "true"], ["2 weeksX", "false"], ["MonthM", "false"], ["AgendaA", "false"], ["Show weekendsE", "true"], ["Events over each other", "true"], ["Others' events in a lane", "false"]]);
  assert.equal(app.$("cal-view-menu").getAttribute("aria-expanded"), "true");
  app.run(`[...document.querySelectorAll(".view-menu button")][3].click()`);
  await wait(20);
  assert.equal(app.$("cal-view-label").textContent, "Month");
  assert.equal(app.get(`!!document.querySelector(".view-menu")`), false, "the menu closes");
  // The weekend from the same menu.
  app.$("cal-view-menu").click();
  app.run(`[...document.querySelectorAll(".view-menu button")].find((b) => b.textContent.startsWith("Show weekends")).click()`);
  await wait(20);
  assert.equal(saved.at(-1).hide_weekends, true, "weekends hidden");
});

test("an event's details say who created it, by name when it is known", async () => {
  const day = nextWorkday();
  const onShared = { organizer: SHARED, organizer_name: "Studio" };
  const app = await openApp({
    handlers: fakeCalendar(day, [
      ["n", "[M] Named", 8, 9, { ...onShared, creator: "tom@studio.example", creator_name: "Tom" }],
      ["k", "[M] Known", 9, 10, { ...onShared, creator: "Anna@studio.example", creator_name: "" }],
      ["u", "[M] Unknown", 12, 13, { ...onShared, creator: "new@studio.example", creator_name: "" }],
      ["y", "[M] Yours", 13, 14, { ...onShared, creator: "me@studio.example", creator_name: "" }],
      ["o", "[M] Own", 15, 16, { organizer: "me@studio.example", i_organize: true, creator: "me@studio.example", creator_name: "" }],
      ["g", "[M] With Anna", 16, 17, { attendees: [{ name: "Anna Rossi", email: "anna@studio.example", response: "", me: false, organizer: false, optional: false }] }],
    ]),
  });
  await openWeekOf(app, "[M] Named");
  const details = async (title) => {
    app.run(`${cardOf(title)}.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
    await wait(20);
    assert.equal(app.get(`document.querySelector("#cal-peek h3").textContent`), title);
    return app.get(`({ by: document.querySelector("#cal-peek .pk-creator")?.textContent || "", all: document.getElementById("cal-peek").textContent })`);
  };
  const named = await details("[M] Named");
  assert.equal(named.by, "Created by Tom");
  assert.ok(!named.all.includes("Organizer:"), "the calendar itself is not shown as the organizer");
  assert.equal((await details("[M] Known")).by, "Created by Anna Rossi");
  assert.equal((await details("[M] Unknown")).by, "Created by new@studio.example");
  assert.equal((await details("[M] Yours")).by, "Created by you");
  assert.equal((await details("[M] Own")).by, "");
  // No creator from the service: the organizer, as before.
  const without = await details("[M] Offer review");
  assert.equal(without.by, "");
  assert.match(without.all, /Organizer: office@studio\.example/);
});
