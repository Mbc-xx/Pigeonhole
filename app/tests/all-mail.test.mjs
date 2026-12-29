// All Mail: how far back it goes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp, card } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/// 450 emails in the Inbox, all older than the 250 in the Archive.
const mailbox = () => ({
  INBOX: Array.from({ length: 450 }, (_, i) => card(1001 + i)),
  "INBOX.Archive": Array.from({ length: 250 }, (_, i) => card(1 + i)),
});

/// All Mail as the backend lists it: the newest, and what a folder has loaded.
function allMail(data) {
  return ({ limit, loaded }) => {
    const every = Object.entries(data).flatMap(([folder, list]) => list.map((c, i) => ({ folder, card: { ...c }, keep: i < (loaded[folder] || 0) })));
    every.sort((a, b) => b.card.date - a.card.date);
    return every.filter((e, i) => i < limit || e.keep).map(({ folder, card }) => ({ folder, card }));
  };
}
const open = async () => {
  const data = mailbox();
  return openApp({ data, handlers: { load_all_mail: allMail(data), cached_all_mail: () => [] } });
};
const more = (app, key) => app.run(`columnEl(${key})`).querySelector(".load-more");
const count = (app, folder) => app.run(`(state.cards[ALL_KEY] || []).filter((c) => c.__folder === "${folder}").length`);

test("All Mail lists the older emails loaded in the Inbox", async () => {
  const app = await open();
  more(app, `"INBOX"`).click();
  await app.until(() => app.run("state.cards.INBOX.length") === 400, "the older Inbox emails");
  app.run("openAllMail()");
  await app.until(() => count(app, "INBOX") === 400, "all of them in All Mail");
  assert.equal(count(app, "INBOX.Archive"), 200);
});

test("All Mail goes further back with its own button, until the end", async () => {
  const app = await open();
  app.run("openAllMail()");
  const total = () => app.run("state.cards[ALL_KEY]?.length");
  await app.until(() => total() === 200, "the first emails");
  for (const n of [400, 600, 700]) {
    await app.until(() => more(app, "ALL_KEY") && !more(app, "ALL_KEY").disabled, "the button");
    more(app, "ALL_KEY").click();
    await app.until(() => total() === n, `${n} emails`);
  }
  await wait(20);
  assert.equal(more(app, "ALL_KEY"), null, "nothing older is left");
});

test("when All Mail cannot load older emails, the button can be pressed again", async () => {
  const data = mailbox();
  let fail = false;
  const app = await openApp({ data, handlers: { cached_all_mail: () => [], load_all_mail: (a) => { if (fail) throw "busy"; return allMail(data)(a); } } });
  app.run("openAllMail()");
  await app.until(() => more(app, "ALL_KEY"), "the button");
  fail = true;
  more(app, "ALL_KEY").click();
  await app.until(() => more(app, "ALL_KEY") && !more(app, "ALL_KEY").disabled, "the button again");
  fail = false;
  more(app, "ALL_KEY").click();
  await app.until(() => app.run("state.cards[ALL_KEY].length") >= 400, "the older emails");
});

test("Trash, Junk and Drafts are not asked for in All Mail", async () => {
  const app = await open();
  app.run(`state.limits = { "INBOX.Trash": 400, "INBOX.Junk": 400, "INBOX.Drafts": 400, "INBOX.Sent": 600 }; openAllMail()`);
  await app.until(() => app.called("load_all_mail").length, "All Mail");
  assert.deepEqual(app.called("load_all_mail")[0], { limit: 200, loaded: { "INBOX.Sent": 600 } });
});
