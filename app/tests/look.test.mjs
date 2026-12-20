// How the app looks: what shows only when it is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openApp } from "./harness.mjs";

const tick = () => new Promise((r) => setTimeout(r, 120));

test("Cc and Bcc are always there, unless the settings ask for them only when needed", async () => {
  const app = await openApp();
  const $ = (id) => app.document.getElementById(id);
  app.run(`openComposer()`);
  await tick();
  assert.equal($("compose-cc-row").hidden, false, "shown by default");
  assert.equal($("compose-bcc-row").hidden, false);
  assert.equal($("compose-show-copies").hidden, true, "nothing to show: no button next to To");
});

test("compact Cc and Bcc show when they hold someone, or once asked for", async () => {
  const app = await openApp({ settings: { compact_copies: true } });
  const $ = (id) => app.document.getElementById(id);
  app.run(`openComposer()`);
  await tick();
  assert.equal($("compose-cc-row").hidden, true, "a new email starts with To and Subject only");
  assert.equal($("compose-bcc-row").hidden, true);
  assert.equal($("compose-show-copies").hidden, false);
  $("compose-show-copies").click();
  assert.equal($("compose-cc-row").hidden, false);
  assert.equal($("compose-bcc-row").hidden, false);
  assert.equal($("compose-show-copies").hidden, true, "nothing more to show");
  assert.equal(app.document.activeElement, $("compose-cc"));
  app.run(`closeComposer?.()`);
  // An email that already has copies shows them, and only them.
  app.run(`compose.rcpt = { "compose-to": [], "compose-cc": [], "compose-bcc": [] }`);
  app.run(`openLink("mailto:?to=anna@example.com&cc=bob@example.com")`);
  await tick();
  assert.equal($("compose-cc-row").hidden, false);
  assert.equal($("compose-bcc-row").hidden, true);
  assert.equal($("compose-show-copies").hidden, false);
});

test("the page says what is open with classes: looking for it in the style sheet is slow", async () => {
  const css = readFileSync(new URL("../ui/style.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.deepEqual(css.match(/[^{}]*:has\([^{}]*\[hidden\][^{}]*(?=\{)/g), null);
  const app = await openApp();
  const has = (name) => app.document.body.classList.contains(name);
  await tick();
  assert.equal(has("writing"), false);
  app.run(`openComposer()`);
  await tick();
  assert.deepEqual([has("writing"), has("writing-aside")], [true, false]);
  app.document.getElementById("composer").classList.add("minimized");
  await tick();
  assert.deepEqual([has("writing"), has("writing-aside")], [false, true]);
  app.document.getElementById("composer").classList.remove("minimized");
  app.document.getElementById("settings").hidden = false;
  await tick();
  assert.equal(has("writing"), false, "the settings cover the top bar");
});
