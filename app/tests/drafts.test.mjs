// Unsent drafts: where they are marked, and that a sent email leaves none.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp, card } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const DRAFTS = "INBOX.Drafts";

/// A conversation of two emails with a reply still in Drafts.
const conversation = () => ({
  INBOX: [
    card(1, { subject: "Re: Plan", message_id: "<b@x>", thread_refs: ["<a@x>"] }),
    card(2, { subject: "Plan", message_id: "<a@x>" }),
  ],
  [DRAFTS]: [card(9, { subject: "Re: Plan", from: "Me", message_id: "<d@x>", thread_refs: ["<a@x>", "<b@x>"], seen: true })],
});

async function search(app) {
  await app.until(() => app.run("draftIndex.size") > 0, "the drafts");
  app.run(`startSearch("plan")`);
  await wait(50);
  app.run(`state.cards[SEARCH_KEY] = [...state.cards["${DRAFTS}"].map((c) => ({ ...c, __folder: "${DRAFTS}" })), ...state.cards.INBOX.map((c) => ({ ...c, __folder: "INBOX" }))]; renderCards(SEARCH_KEY)`);
}
const tags = (app) => [...app.document.querySelectorAll("#board .card")].map((c) => [c.dataset.folder, c.dataset.uid, c.querySelector(".draft-tag")?.textContent ?? null]);

test("in search results only the draft itself is marked", async () => {
  const app = await openApp({ data: conversation() });
  await search(app);
  assert.deepEqual(tags(app).sort(), [["INBOX", "1", null], ["INBOX", "2", null], [DRAFTS, "9", "✎ Draft · not sent"]].sort());
});

test("an open conversation marks its heading and the draft, not every email", async () => {
  const app = await openApp({ data: conversation(), settings: { group_threads: true } });
  await search(app);
  assert.equal(tags(app).filter(([, , t]) => t).length, 1, "closed: one row, marked");
  app.document.querySelector("#board .chevron").click();
  await wait(50);
  const children = [...app.document.querySelectorAll("#board .card.child")];
  assert.ok(children.length >= 2, "the emails are listed");
  for (const c of children) assert.equal(!!c.querySelector(".draft-tag"), c.dataset.folder === DRAFTS, `${c.dataset.folder} ${c.dataset.uid}`);
});

test("on the board a conversation still says a reply was not sent", async () => {
  const app = await openApp({ data: conversation() });
  await app.until(() => app.run("draftIndex.size") > 0, "the drafts");
  await app.until(() => tags(app).some(([f, , t]) => f === "INBOX" && t === "✎ Draft reply · not sent"), "the mark");
});

test("a sent email's draft is looked for once more a moment later", async () => {
  const app = await openApp({ handlers: { send_mail: () => ({ saved_to: "INBOX.Sent", warning: null }) } });
  const send = (id, more) => app.run(`state.undoSendSeconds = 0; queueSend(${JSON.stringify({ draft: { to: "a@x.it", cc: "", bcc: "", message_id: id }, reply: null, ...more })})`);
  send("<never-saved@x>", { hasDraft: false, saved: null });
  send("<saved@x>", { hasDraft: true, saved: null });
  await wait(3300);
  assert.deepEqual(app.called("discard_draft"), [{ messageId: "<saved@x>" }]);
});

test("an email kept for later, without a connection, keeps its draft", async () => {
  const app = await openApp({ handlers: { send_mail: () => ({ saved_to: null, warning: "No connection" }) } });
  app.run(`state.undoSendSeconds = 0; queueSend({ draft: { to: "a@x.it", cc: "", bcc: "", message_id: "<q@x>" }, reply: null, hasDraft: true, saved: null })`);
  await wait(3300);
  assert.deepEqual(app.called("discard_draft"), []);
});
