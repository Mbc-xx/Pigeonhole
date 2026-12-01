// The unread count of an account you are not in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp } from "./harness.mjs";

test("the badge of another account is asked with the address book, to tell its important emails", async () => {
  const app = await openApp({ handlers: { account_unread: () => 3 } });
  app.run(`state.contacts = [{ name: "Bob", email: "bob@friends.example" }]`);
  await app.run(`askAccountUnread("other@example.com")`);
  const asked = app.called("account_unread").at(-1);
  assert.equal(asked.id, "other@example.com");
  assert.deepEqual([...asked.contacts], ["bob@friends.example"]);
  assert.equal(app.get(`state.accountUnread["other@example.com"]`), 3);
});
