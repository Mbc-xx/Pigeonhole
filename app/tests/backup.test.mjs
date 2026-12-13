// Backups: a passphrase chosen once, automatic copies in a folder of one's own,
// and a restore that shows what it brings back before replacing anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp } from "./harness.mjs";

const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

function fakeBackups() {
  const s = { folder: "", last_at: 0, last_error: "", passphrase: false };
  const calls = { pass: [], now: 0, restore: [] };
  const handlers = {
    backup_status: () => ({ ...s }),
    backup_set_passphrase: ({ passphrase }) => (calls.pass.push(passphrase), (s.passphrase = true), null),
    backup_pick_folder: () => (s.folder = "/Users/jane/Cloud/Pigeonhole"),
    backup_stop: () => ((s.folder = ""), null),
    backup_now: () => (calls.now++, (s.last_at = 1797163200), s.folder + "/Pigeonhole-backup-2026-12-13-120000.pigeonhole-backup"),
    backup_inspect: ({ passphrase }) => {
      if (passphrase !== "correct horse") throw "wrong passphrase, or a damaged backup";
      return { created: 1797163200, accounts: ["jane@example.com", "jane@example.org"], calendars: ["jane@example.com"], links: 12, notes: 5, snoozed: 2 };
    },
    backup_restore: (args) => (calls.restore.push(args), null),
  };
  return { s, calls, handlers };
}

/// Fills the passphrase fields of the open question and presses its main button.
function answer(app, ...values) {
  const inputs = [...app.document.querySelectorAll("#dialog-extra input")];
  values.forEach((v, i) => (inputs[i].value = v));
  app.document.querySelector("#dialog-buttons .primary").click();
}

test("automatic backups ask for a passphrase once, then a folder, and back up at once", async () => {
  const { s, calls, handlers } = fakeBackups();
  const app = await openApp({ handlers });
  app.document.getElementById("open-settings").click();
  await tick();
  assert.equal(app.$("backup-auto").checked, false);
  assert.equal(app.$("backup-passphrase").hidden, true, "nothing to change yet");
  app.$("backup-auto").click();
  await tick();
  assert.match(app.$("dialog-message").textContent, /Choose a passphrase/);
  answer(app, "short", "short");
  await tick();
  assert.match(app.document.querySelector("#dialog-extra .error-text").textContent, /At least 8/);
  answer(app, "correct horse", "correct hors");
  await tick();
  assert.match(app.document.querySelector("#dialog-extra .error-text").textContent, /do not match/);
  answer(app, "correct horse", "correct horse");
  await tick(150);
  assert.deepEqual(calls.pass, ["correct horse"]);
  assert.equal(calls.now, 1);
  assert.equal(app.$("backup-auto").checked, true);
  assert.equal(app.$("backup-folder").textContent, s.folder);
  assert.match(app.$("backup-state").textContent, /^Last backup: /);
  // Off: no more backups, and no question.
  app.$("backup-auto").click();
  await tick();
  assert.equal(s.folder, "");
  assert.equal(app.$("backup-folder-row").hidden, true);
  assert.equal(app.$("dialog").hidden, true);
});

test("a restore asks again after a wrong passphrase and shows what it brings back first", async () => {
  const { calls, handlers } = fakeBackups();
  const app = await openApp({ handlers });
  const input = app.$("backup-file");
  const file = new app.window.File(["{}"], "Pigeonhole-backup-2026-12-13-120000.pigeonhole-backup");
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new app.window.Event("change"));
  await tick();
  assert.match(app.$("dialog-message").textContent, /The passphrase of/);
  answer(app, "nope");
  await tick();
  assert.match(app.$("dialog-message").textContent, /Wrong passphrase/);
  answer(app, "correct horse");
  await tick();
  const text = app.$("dialog-message").textContent;
  assert.match(text, /Accounts: jane@example\.com, jane@example\.org/);
  assert.match(text, /12 links to emails, 5 notes, 2 snoozed emails/);
  assert.equal(calls.restore.length, 0, "nothing replaced before the yes");
  app.document.querySelector("#dialog-buttons .primary").click();
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.restore)), [{ text: "{}", passphrase: "correct horse" }]);
});
