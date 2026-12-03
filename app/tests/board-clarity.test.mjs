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
