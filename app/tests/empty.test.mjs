// Emptying Junk and Trash: the folder on the screen, not another of the same kind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp } from "./harness.mjs";

test("with two junk folders, the one on the screen is emptied", async () => {
  const app = await openApp({
    handlers: {
      list_folders: () => [["INBOX", "Inbox", "inbox"], ["Junk", "Junk", "junk"], ["Spam", "Spam", "junk"]].map(([name, label, kind]) => ({ name, label, kind, depth: 0, selectable: true, unseen: 0 })),
      empty_folder: () => 3,
    },
  });
  await app.until(() => app.run("state.folders.length") === 3, "the folders");
  [...app.document.querySelectorAll("#folder-list button, #folder-list .nav-item")].find((b) => b.textContent.includes("Spam")).click();
  const button = () => [...app.document.querySelectorAll(".head-btn")].find((b) => b.textContent === "Empty Junk");
  await app.until(button, "the button");
  button().click();
  assert.match(app.$("dialog-message").textContent, /every email in Spam\?/);
  app.$("dialog-buttons").querySelector(".danger").click();
  await app.until(() => app.called("empty_folder").length, "the request");
  assert.deepEqual(app.called("empty_folder"), [{ folder: "Spam" }]);
});
