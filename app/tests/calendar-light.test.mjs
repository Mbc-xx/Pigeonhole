// The calendar's connection light, like the mail's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp } from "./harness.mjs";

const CONN = "calendar:google:me@studio.example";

test("green in sync, yellow while reading or saving, red without a connection", async () => {
  let errors = [];
  let hold = null;
  let failSave = null;
  const snap = () => ({ calendars: [{ conn: CONN, id: "c", name: "c", color: "#888888", read_only: false, primary: true, meet: "", meet_provider: "" }], events: [], errors, synced: 1 });
  const app = await openApp({
    handlers: {
      calendar_providers: () => ["gmail"],
      calendar_settings: () => ({ connections: [{ provider: "gmail", email: "me@studio.example" }], calendars: {}, default_calendar: "", tasks_calendar: "", work_from: "09:00", work_to: "18:00", work_days: [1, 2, 3, 4, 5], reminder_minutes: 0, count_maybe: true, slot_minutes: 60 }),
      save_calendar_settings: () => null,
      calendar_cached: () => ({ ...snap(), errors: [] }),
      calendar_sync: async () => (hold && (await hold), snap()),
      calendar_by_uid: () => [],
      calendar_save_event: async () => {
        if (hold) await hold;
        if (failSave) throw failSave;
        return null;
      },
    },
  });
  const light = () => app.$("cal-light").dataset.level;
  const words = () => app.get(`document.querySelector(".cal-light-text").textContent`);
  const held = () => {
    let go;
    hold = new Promise((r) => (go = r));
    return () => ((hold = null), go());
  };
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  let go = held();
  app.$("nav-calendar").click();
  await app.until(() => !app.$("cal-light").hidden, "the light");
  assert.equal(light(), "busy");
  go();
  await app.until(() => light() === "on", "green");
  assert.equal(words(), "");
  assert.match(app.$("cal-light").title, /^In sync/);

  go = held();
  const save = () => app.run(`invoke("calendar_save_event", { conn: "", calendar: "", change: {}, input: {} }).catch(() => {})`);
  save();
  assert.equal(light(), "busy");
  go();
  await app.until(() => light() === "on", "green after saving");

  // A change that finds no connection is enough to know.
  failSave = "the event could not be changed: cannot reach the calendar service";
  save();
  await app.until(() => light() === "off", "red");
  assert.equal(words(), "Offline");
  const reads = app.called("calendar_sync").length;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(app.called("calendar_sync").length, reads, "not read again and again");

  // Back as soon as the connection is.
  app.run(`dispatchEvent(new Event("online"))`);
  await app.until(() => light() === "on", "green again");

  errors = [{ conn: CONN, calendar: "", error: "Sign in again" }];
  app.$("cal-refresh").click();
  await app.until(() => light() === "off", "red");
  assert.equal(words(), "Sign in again");
});

test("a calendar read again after a change shows by itself, not under an open event", async () => {
  let title = "Before";
  const ev = () => ({ conn: CONN, calendar: "c", id: "e", title, location: "", notes: "", start: Math.floor(new Date().setHours(12, 0, 0, 0) / 1000), end: Math.floor(new Date().setHours(13, 0, 0, 0) / 1000), all_day: false, start_date: "", end_date: "", status: "confirmed", free: false, meet_url: "", meet_kind: "", attendees: [], organizer: "", organizer_name: "", i_organize: true, my_response: "", series: null, ical_uid: "e", web_link: "" });
  const snap = () => ({ calendars: [{ conn: CONN, id: "c", name: "c", color: "#888888", read_only: false, primary: true, meet: "", meet_provider: "" }], events: [ev()], errors: [], synced: 1 });
  const app = await openApp({
    local: { "cal-view": "day" },
    handlers: {
      calendar_providers: () => ["gmail"],
      calendar_settings: () => ({ connections: [{ provider: "gmail", email: "me@studio.example" }], calendars: {}, default_calendar: "", tasks_calendar: "", work_from: "09:00", work_to: "18:00", work_days: [1, 2, 3, 4, 5], reminder_minutes: 0, count_maybe: true, slot_minutes: 60 }),
      save_calendar_settings: () => null,
      calendar_cached: snap,
      calendar_sync: snap,
      calendar_by_uid: () => [],
    },
  });
  const card = () => app.document.querySelector("#cal-main .ev");
  await app.until(() => !app.$("nav-calendar").hidden, "the Calendar entry");
  app.$("nav-calendar").click();
  await app.until(() => app.$("cal-light").dataset.level === "on" && card(), "the event");
  // Held with the mouse, no text can be selected; a drag the system ends is let go.
  const holding = () => app.document.body.classList.contains("cal-holding");
  const mouse = (target, type, y) => target.dispatchEvent(new app.window.MouseEvent(type, { clientX: 20, clientY: y, button: 0, bubbles: true, cancelable: true }));
  mouse(card(), "pointerdown", 100);
  assert.ok(holding());
  mouse(app.window, "pointermove", 160);
  assert.ok(card().classList.contains("dragging"));
  mouse(app.window, "pointercancel", 160);
  assert.ok(!holding() && !card().classList.contains("dragging"));
  mouse(app.window, "pointerup", 160);
  assert.equal(app.called("calendar_save_event").length, 0);
  title = "After";
  app.emit("calendar-changed");
  await app.until(() => card().textContent.includes("After"), "the new title");
  card().dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await app.until(() => !app.$("cal-peek").hidden, "its details");
  title = "Later";
  app.emit("calendar-changed");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(app.$("cal-peek").hidden, false);
  app.document.body.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await app.until(() => card().textContent.includes("Later"), "what was read meanwhile");
});
