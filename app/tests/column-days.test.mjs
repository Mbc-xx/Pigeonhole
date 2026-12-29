// The days of the board columns: the same on every computer in Todo and
// Waiting, and never started again by a slow start in Done.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp, card } from "./harness.mjs";

const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const TODO = "INBOX.Todo", WAITING = "INBOX.Waiting", DONE = "INBOX.Done";
const slow = [TODO, WAITING, DONE];
const key = (folder) => `since:me@example.com:${folder}`;
const mailbox = () => ({
  INBOX: [card(1)],
  [TODO]: [card(2, { date: now - 12 * DAY }), card(4, { date: now - 6 * DAY })],
  [WAITING]: [card(3, { date: now - 35 * DAY })],
  [DONE]: [card(5, { date: now - 20 * DAY }), card(6, { date: now - 20 * DAY })],
});
const doneTenDaysAgo = { [key(DONE)]: JSON.stringify({ "m5@example.com": now - 10 * DAY, "m6@example.com": now - 10 * DAY }) };

async function start({ local = {}, cached = () => [], cachedAfter = 0, fails = false } = {}) {
  const data = mailbox();
  const app = await openApp({
    data,
    local,
    handlers: {
      cached_column: async ({ folder }) => {
        if (slow.includes(folder)) await wait(cachedAfter);
        return cached(data[folder] || []);
      },
      load_column: async ({ folder }) => {
        if (slow.includes(folder)) {
          await wait(300);
          if (fails) throw "no answer";
        }
        return (data[folder] || []).map((c) => ({ ...c }));
      },
    },
  });
  await wait(700);
  return app;
}
const doneAges = (app) => Object.values(JSON.parse(app.run(`localStorage.getItem("${key(DONE)}")`) || "{}")).map((t) => Math.round((now - t) / DAY) || 0);
const tags = (app, folder) => [...app.run(`columnEl("${folder}")`).querySelectorAll(".wait-tag")].map((t) => t.textContent);

test("Todo and Waiting count the same days whatever this computer remembers", async () => {
  // Never opened here, and what earlier versions kept after starting again from now.
  const restarted = {
    [key(TODO)]: JSON.stringify({ "m2@example.com": now, "m4@example.com": now }),
    [key(WAITING)]: JSON.stringify({ "m3@example.com": now }),
  };
  for (const local of [{}, restarted]) {
    const app = await start({ local });
    assert.deepEqual([tags(app, TODO).sort(), tags(app, WAITING)], [["12d", "6d"], ["35d"]]);
  }
});

for (const [name, options] of [
  ["nothing is on this computer yet", {}],
  ["the copy on this computer is slow", { cached: (l) => l, cachedAfter: 250 }],
  ["the copy on this computer has only some emails", { cached: (l) => l.slice(0, 1) }],
  ["the server cannot be reached", { fails: true }],
]) {
  test(`the days in Done stay when ${name}`, async () => {
    const app = await start({ local: doneTenDaysAgo, ...options });
    assert.deepEqual(doneAges(app), [10, 10]);
  });
}

test("in Done an email counts from when it arrives, one that left is forgotten", async () => {
  const app = await start({ local: doneTenDaysAgo });
  app.data[DONE] = [app.data[DONE][0], card(7, { date: now - 20 * DAY })];
  app.run(`loadColumn("${DONE}")`);
  await wait(400);
  assert.deepEqual(doneAges(app), [10, 0]);
});

test("in Done the first time counts from now, also when the copy here is up to date", async () => {
  const app = await start({ cached: (l) => l });
  assert.deepEqual(doneAges(app), [0, 0]);
});
