// The search box's language and the security bell.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp } from "./harness.mjs";

test("the search box understands from:, subject:, quotes and dates", async () => {
  const app = await openApp();
  const q = (text) => app.get(`parseQuery(${JSON.stringify(text)})`);
  assert.deepEqual(q(`from:"Rachel Green" subject:budget "kick off" q3`), {
    words: ["kick off", "q3"], from: ["Rachel Green"], to: [], subject: ["budget"], since: null, before: null, larger: null,
  });
  assert.deepEqual(q("date:2026-10"), { words: [], from: [], to: [], subject: [], since: "2026-10-01", before: "2026-11-01", larger: null });
  assert.deepEqual(q("after:2026-12-31 before:2027").since, "2026-12-31");
  assert.deepEqual(q("after:2026-12-31 before:2027").before, "2028-01-01", "both ends included: all of 2027");
  assert.deepEqual(q("date:5/10/2026"), { words: [], from: [], to: [], subject: [], since: "2026-10-05", before: "2026-10-06", larger: null });
  assert.deepEqual(q("after:soon").words, ["after:soon"], "not a date: searched as a word");
});

const advisory = (id, kind) => ({ id, aliases: [], package: "x", version: "1.0.0", via: "", summary: "s", kind, fixed: [], upgrade_to: null, url: "", published: "2026-11-01" });

test("the bell turns red only for vulnerabilities and counts what is new", async () => {
  const app = await openApp();
  const show = (view) => app.run(`showSecurityBell(${JSON.stringify({ checked_at: 1, components: 300, error: null, seen: [], auto: true, ...view })})`);
  const bell = app.$("open-security");

  show({ advisories: [advisory("RUSTSEC-1", "unmaintained")], unseen: 1 });
  assert.equal(bell.classList.contains("alert"), false);
  assert.equal(app.$("security-count").textContent, "1");
  assert.match(bell.title, /no known vulnerabilities · 1 to keep an eye on/);

  show({ advisories: [advisory("RUSTSEC-2", "vulnerability"), advisory("RUSTSEC-1", "unmaintained")], unseen: 0 });
  assert.equal(bell.classList.contains("alert"), true);
  assert.equal(app.$("security-count").textContent, "");
  assert.match(bell.title, /1 vulnerability to fix/);
});

test("a newer version shows in the bell, and installs from it after a yes", async () => {
  const available = {
    version: "9.1.0", page: "https://github.com/Mbc-xx/Pigeonhole/releases/tag/v9.1.0", published: "2026-12-01",
    notes: "## What's new\n- **Thinner** scrollbars\n\n## Install\nOpen the dmg",
    asset: { name: "Pigeonhole_9.1.0_x64-setup.exe", url: "https://github.com/Mbc-xx/Pigeonhole/releases/download/v9.1.0/x.exe", size: 9000000, sha256: "a".repeat(64) },
  };
  const view = { checked_at: 1, components: 300, error: null, seen: [], auto: true, advisories: [], unseen: 1, new: [], running: "9.0.0", available, available_unseen: true, available_new: false };
  const app = await openApp({ handlers: { security_status: () => view, security_seen: () => ({ ...view, unseen: 0, available_unseen: false }), install_update: () => "closing" } });
  await new Promise((r) => setTimeout(r, 50));
  const bell = app.$("open-security");
  assert.equal(app.$("security-count").textContent, "1");
  assert.equal(bell.classList.contains("alert"), false, "an update is news, not an alarm");
  assert.match(bell.title, /^Pigeonhole 9\.1\.0 is available/);

  bell.click();
  await new Promise((r) => setTimeout(r, 20));
  const box = app.document.querySelector(".update-box");
  assert.ok(box, "the panel starts with the new version");
  assert.match(box.textContent, /Pigeonhole 9\.1\.0 is available/);
  assert.match(box.textContent, /you have 9\.0\.0/);
  assert.match(box.querySelector(".update-notes").textContent, /• Thinner scrollbars/);
  assert.doesNotMatch(box.querySelector(".update-notes").textContent, /Install|dmg/, "how to install is not news");

  // Nothing is downloaded before the user says yes.
  [...box.querySelectorAll("button")].find((b) => b.textContent === "Install update").click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(app.called("install_update").length, 0);
  assert.match(app.$("dialog-message").textContent, /Install Pigeonhole 9\.1\.0\?/);
  [...app.$("dialog-buttons").querySelectorAll("button")].find((b) => b.textContent === "Install").click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(app.called("install_update").length, 1);
  assert.deepEqual(app.called("install_update")[0], {}, "the interface sends no link: the backend uses the release it checked");
});

test("on Linux the question says how the package is installed, then offers a restart", async () => {
  const app = await openApp({ handlers: { install_update: () => "restart", restart_app: () => null } });
  const ask = async (name) => {
    app.run(`void installUpdate(${JSON.stringify({ version: "9.1.0", asset: { name, size: 1 } })})`);
    await new Promise((r) => setTimeout(r, 20));
    return app.$("dialog-message").textContent;
  };
  const press = async (label) => {
    [...app.$("dialog-buttons").querySelectorAll("button")].find((b) => b.textContent === label).click();
    await new Promise((r) => setTimeout(r, 20));
  };
  assert.match(await ask("Pigeonhole_9.1.0_aarch64.AppImage"), /in place of this AppImage/);
  await press("Cancel");
  assert.equal(app.called("install_update").length, 0);
  assert.match(await ask("Pigeonhole_9.1.0_arm64.deb"), /asks for your password/);
  await press("Install");
  assert.match(app.$("dialog-message").textContent, /9\.1\.0 is installed\. Restart now/);
  await press("Restart now");
  assert.equal(app.called("restart_app").length, 1);
});
