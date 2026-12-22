// The unread numbers of the sidebar.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp, card } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sevenUnread = () => Array.from({ length: 10 }, (_, i) => card(i + 1, { seen: i < 3 }));
// The number the sidebar shows next to a folder ("" = none).
const badge = (app, label) =>
  app.get(`(() => {
    const items = [...document.querySelectorAll("#folder-list .label")];
    const item = items.find((l) => l.textContent === ${JSON.stringify(label)});
    return item ? item.parentElement.querySelector(".badge")?.textContent || "" : "no folder";
  })()`);

test("Sent shows no unread number and its count is not asked", async () => {
  const app = await openApp({ data: { INBOX: [card(1)], "INBOX.Sent": sevenUnread() } });
  await app.run(`loadFolders()`);
  await wait(50);
  assert.equal(badge(app, "Sent"), "");
  assert.equal(badge(app, "Inbox"), "1", "the other folders keep theirs");
  for (const { folders } of app.called("folder_unseen")) assert.ok(!folders.includes("INBOX.Sent"));
});

test("opening a folder brings its number up to date", async () => {
  const app = await openApp({ data: { INBOX: [], "INBOX.Archive": sevenUnread() } });
  // Past the refreshes of the start, which would hide a missing one.
  await wait(5000);
  assert.equal(badge(app, "Archive"), "7");
  for (const c of app.data["INBOX.Archive"]) c.seen = true; // read on the phone
  await app.run(`openFolder(state.folders.find((f) => f.kind === "archive"))`);
  await app.run(`showBoard()`); // also when it is left at once
  await wait(3500);
  assert.equal(badge(app, "Archive"), "");
});

const folderList = (...rows) => () => rows.map(([name, label, kind]) => ({ name, label, kind, depth: 0, selectable: true }));

test("emptying a folder clears its number at once, also when it is left right away", async () => {
  let unseen = 14;
  const app = await openApp({
    handlers: {
      list_folders: folderList(["INBOX", "Inbox", "inbox"], ["Trash", "Trash", "trash"]),
      folder_unseen: ({ folders }) => Object.fromEntries(folders.map((f) => [f, f === "Trash" ? unseen : 0])),
      empty_folder: () => ((unseen = 0), 14),
    },
  });
  await app.until(() => badge(app, "Trash") === "14", "the number");
  await app.run(`openFolder(state.folders.find((f) => f.kind === "trash"))`);
  app.run(`void emptyFolder("Trash")`);
  await app.until(() => app.$("dialog-buttons").querySelector(".danger"), "the question");
  app.$("dialog-buttons").querySelector(".danger").click();
  await app.until(() => app.called("empty_folder").length, "the request");
  await app.run(`showBoard()`);
  await wait(50);
  assert.equal(badge(app, "Trash"), "", "before the server is asked");
  const before = app.called("folder_unseen").length;
  await wait(3500);
  const asked = app.called("folder_unseen").slice(before).flatMap((c) => c.folders);
  assert.ok(asked.includes("Trash"), "the server confirms it");
});

test("a change to a folder that is not on screen brings its number up to date", async () => {
  const app = await openApp({ data: { INBOX: [], "INBOX.Archive": sevenUnread() } });
  await wait(5000);
  assert.equal(badge(app, "Archive"), "7");
  app.data["INBOX.Archive"].pop(); // an Undo took it back
  await app.run(`afterBulkChange(["INBOX.Archive", "INBOX"])`);
  await wait(3500);
  assert.equal(badge(app, "Archive"), "6");
});
