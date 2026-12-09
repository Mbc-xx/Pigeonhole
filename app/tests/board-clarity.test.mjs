// The board says plainly what it shows: the server's unread numbers, the
// filters that hide emails, folder names in everyday words, ⌘Z to undo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp, card } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const head = (app, folder, part) => app.get(`columnEl(${JSON.stringify(folder)}).querySelector(".column-head ${part}")?.textContent ?? null`);

test("a column's unread number is the server's, as in the sidebar", async () => {
  // Only the two newest are loaded; the folder has 14 unread on the server.
  const app = await openApp({
    data: { INBOX: [card(1), card(2)] },
    handlers: { folder_unseen: ({ folders }) => Object.fromEntries(folders.map((f) => [f, f === "INBOX" ? 14 : 0])) },
  });
  await app.run(`loadFolders()`);
  await wait(50);
  assert.equal(head(app, "INBOX", ".unread"), "14 unread");
  assert.equal(head(app, "INBOX", ".count"), null, "no number of loaded emails beside the title");
});

test("the folder under a column's title shows only when it says something more", async () => {
  const app = await openApp({ data: { INBOX: [card(1)] } });
  assert.equal(head(app, "INBOX", ".folder"), "", "Inbox is INBOX");
  assert.equal(head(app, "INBOX.Todo", ".folder"), "", "Todo is INBOX.Todo: no path");
});

test("the server's INBOX is called Inbox in the sidebar", async () => {
  const app = await openApp({
    data: { INBOX: [card(1)] },
    handlers: { list_folders: () => [{ name: "INBOX", label: "INBOX", kind: "inbox", depth: 0, selectable: true }] },
  });
  await app.run(`loadFolders()`);
  await wait(50);
  assert.deepEqual(app.get(`[...document.querySelectorAll("#folder-list .label")].map((l) => l.textContent)`), ["Inbox"]);
});

test("a filter that hides emails says so above the board, with the way back", async () => {
  const app = await openApp({ data: { INBOX: [card(1, { seen: true }), card(2, { seen: true })] } });
  assert.equal(app.get(`$("filter-bar").hidden`), true);
  await app.run(`$("only-unread").click()`);
  await wait(50);
  assert.equal(app.get(`$("filter-bar").hidden`), false);
  assert.equal(app.get(`$("filter-bar-text").textContent`), "Showing only unread emails");
  assert.equal(app.get(`columnEl("INBOX").querySelector(".empty").textContent`), "No unread emails here");
  await app.run(`$("filter-bar-all").click()`);
  await wait(50);
  assert.equal(app.get(`$("filter-bar").hidden`), true);
  assert.equal(app.get(`state.onlyUnread`), false);
  assert.equal(app.get(`columnEl("INBOX").querySelectorAll(".card").length`), 2);
});

test("⌘Z or Ctrl+Z undoes the last action that offered Undo, not while writing", async () => {
  const app = await openApp({ data: { INBOX: [card(1)] } });
  const press = (ctrl, target = "document") =>
    app.run(`${target}.dispatchEvent(new window.KeyboardEvent("keydown", { key: "z", ${ctrl ? "ctrlKey" : "metaKey"}: true, bubbles: true }))`);
  app.run(`window.undone = 0; toast("Moved to Archive", "info", { label: "Undo", run: () => window.undone++ })`);
  press(false, `$("search")`);
  assert.equal(app.get(`window.undone`), 0, "in a field the text's own undo");
  press(true);
  assert.equal(app.get(`window.undone`), 1);
  press(false);
  assert.equal(app.get(`window.undone`), 1, "once only");
  assert.match(app.get(`$("toast").textContent`), /Nothing to undo/);
});

test("with Important only on, Mark as read reads only the emails shown", async () => {
  const app = await openApp({
    data: { INBOX: [card(1), card(2, { from: "Shop News", from_address: "news@shop.example", automated: true })] },
  });
  await app.run(`$("only-important").click()`);
  await wait(50);
  const button = `columnEl("INBOX").querySelector(".head-btn.icon-btn")`;
  assert.equal(app.get(`${button}.title`), "Mark the emails shown as read");
  await app.run(`${button}.click()`);
  await wait(50);
  assert.deepEqual(app.get(`state.cards.INBOX.map((c) => [c.uid, c.seen])`), [[1, true], [2, false]], "the newsletter hidden by the filter stays unread");
  assert.deepEqual(app.data.INBOX.map((c) => c.seen), [true, false]);
  assert.equal(app.get(`${button}.hidden`), true, "nothing left to read among the emails shown");
});

test("the board's cards carry the quick actions chosen in Settings, in order, the pin last", async () => {
  const buttons = (app) => app.get(`[...columnEl("INBOX").querySelectorAll(".card .card-actions .card-btn")].map((b) => b.classList[1])`);
  const plain = await openApp({ data: { INBOX: [card(1)] } });
  assert.deepEqual(buttons(plain), ["trash-btn", "archive-btn", "pin-btn"]);
  const own = await openApp({ data: { INBOX: [card(1)] }, settings: { card_actions: ["reply", "link", "trash", "archive", "forward"] } });
  assert.deepEqual(buttons(own), ["reply-btn", "task-btn", "trash-btn", "archive-btn", "pin-btn"], "at most four, then the pin");
  assert.equal(own.get(`columnEl("INBOX").querySelector(".card .task-btn").matches(".link-btn")`), false, "not styled as a text link");
  const pinOnly = await openApp({ data: { INBOX: [card(1)] }, settings: { card_actions: [] } });
  assert.deepEqual(buttons(pinOnly), ["pin-btn"]);
});

test("Settings → Appearance saves the quick actions ticked, in their order", async () => {
  const app = await openApp({ data: { INBOX: [card(1)] } });
  await app.run(`openSettings()`);
  await wait(50);
  assert.deepEqual(app.get(`[...document.querySelectorAll("#card-action-sample-buttons .card-btn")].map((b) => b.classList[1])`), ["trash-btn", "archive-btn", "pin-btn"]);
  // Take Delete off, add Reply.
  await app.run(`[...document.querySelectorAll("#card-action-on .qa-chip")].find((c) => c.textContent === "Delete").click()`);
  await app.run(`[...document.querySelectorAll("#card-action-off .qa-chip")].find((c) => c.textContent === "Reply").click()`);
  assert.deepEqual(app.get(`[...document.querySelectorAll("#card-action-on .qa-chip")].map((c) => c.textContent)`), ["Archive", "Reply", "Pin"]);
  // Two more fill the four: the rest can no longer be added.
  for (const name of ["Spam", "Forward"]) await app.run(`[...document.querySelectorAll("#card-action-off .qa-chip")].find((c) => c.textContent === ${JSON.stringify(name)}).click()`);
  assert.equal(app.get(`[...document.querySelectorAll("#card-action-off .qa-chip")].every((c) => c.disabled)`), true);
  await app.run(`[...document.querySelectorAll("#card-action-on .qa-chip")].find((c) => c.textContent === "Spam").click()`);
  await app.run(`[...document.querySelectorAll("#card-action-on .qa-chip")].find((c) => c.textContent === "Forward").click()`);
  assert.deepEqual(app.get(`[...document.querySelectorAll("#card-action-sample-buttons .card-btn")].map((b) => b.classList[1])`), ["archive-btn", "reply-btn", "pin-btn"]);
  await app.run(`$("settings-form").requestSubmit()`);
  await wait(100);
  assert.deepEqual(app.get(`state.cardActions`), ["archive", "reply"]);
});

test("clicking Late shows only the late cards; the search box says so and its × shows all again", async () => {
  const old = Math.floor(Date.now() / 1000) - 10 * 86400;
  const app = await openApp({
    data: { INBOX: [card(1)], "INBOX.Todo": [card(2, { date: old, subject: "Old request" }), card(3, { subject: "New request" })] },
  });
  const subjects = (folder) => app.get(`[...columnEl(${JSON.stringify(folder)}).querySelectorAll(".card")].map((c) => c.querySelector(".subject")?.textContent ?? c.textContent)`);
  await app.until(() => app.get(`!!$("today").querySelector(".today-chip.late")`), "the Late chip");
  await app.run(`$("today").querySelector(".today-chip.late").click()`);
  await wait(50);
  assert.equal(app.get(`state.attention`), "late");
  assert.equal(subjects("INBOX.Todo").length, 1);
  assert.match(subjects("INBOX.Todo")[0], /Old request/);
  assert.deepEqual(subjects("INBOX"), [], "the other columns show nothing");
  assert.equal(app.get(`$("search-token").hidden`), false);
  assert.match(app.get(`$("search-token").textContent`), /Late/);
  assert.equal(app.get(`$("today").querySelector(".today-chip.late").getAttribute("aria-pressed")`), "true");
  await app.run(`$("search-token").click()`);
  await wait(50);
  assert.equal(app.get(`state.attention`), null);
  assert.equal(app.get(`$("search-token").hidden`), true);
  assert.equal(subjects("INBOX.Todo").length, 2);
  assert.equal(subjects("INBOX").length, 1);
});
