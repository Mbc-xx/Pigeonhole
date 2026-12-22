// Connecting a mailbox: first the provider, then what that provider asks for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openApp } from "./harness.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const seen = (app, id) => !app.$(id).closest("[hidden]");
const pick = (app, provider) => app.document.querySelector(`#login-providers [data-provider="${provider}"]`).click();
async function adding(options) {
  const app = await openApp(options);
  app.run("startAddingAccount()");
  return app;
}
function type(app, id, value) {
  app.$(id).value = value;
  app.$(id).dispatchEvent(new app.window.Event("change", { bubbles: true }));
}

test("the provider comes first, IMAP at the top, and no field until one is chosen", async () => {
  const app = await adding();
  assert.deepEqual(app.get(`[...document.querySelectorAll("#login-providers b")].map((b) => b.textContent)`), ["IMAP provider", "Google", "Microsoft", "iCloud"]);
  for (const id of ["login-email", "login-password", "login-server"]) assert.ok(!seen(app, id), id);
  pick(app, "other");
  for (const id of ["login-email", "login-password", "login-server", "login-submit"]) assert.ok(seen(app, id), id);
  app.$("login-back").click();
  assert.ok(seen(app, "login-providers") && !seen(app, "login-form"));
  app.$("login-cancel").click();
  assert.ok(seen(app, "board-screen"), "back to the board");
});

test("an IMAP mailbox: the server is guessed, a refusal says what to check and keeps the password", async () => {
  const app = await adding({ handlers: { login: () => { throw "login rejected: no response: [AUTHENTICATIONFAILED] Authentication failed."; } } });
  pick(app, "other");
  type(app, "login-email", "jane@first.example");
  assert.equal(app.$("login-server").value, "mail.first.example");
  type(app, "login-email", "jane@studio.example");
  assert.equal(app.$("login-server").value, "mail.studio.example", "the guess follows the address");
  type(app, "login-server", "imap.studio.example");
  type(app, "login-email", "jo@other.example");
  assert.equal(app.$("login-server").value, "imap.studio.example", "a typed server stays");
  type(app, "login-username", "jo");
  type(app, "login-password", "secret");
  app.run(`$("login-form").requestSubmit()`);
  await app.until(() => seen(app, "login-error"), "the error");
  assert.deepEqual({ ...app.called("login")[0] }, { server: "imap.studio.example", email: "jo@other.example", username: "jo", password: "secret", add: true });
  assert.match(app.$("login-error").textContent, /refused this address and password.*AUTHENTICATIONFAILED/s);
  assert.equal(app.$("login-password").value, "secret");
  assert.equal(app.$("login-password").type, "password");
  app.$("login-eye").click();
  assert.equal(app.$("login-password").type, "text");
  app.$("login-back").click();
  pick(app, "other");
  assert.equal(app.$("login-password").value + app.$("login-username").value, "", "nothing left behind");
  assert.equal(app.$("login-password").type, "password");
});

test("other errors are shown as they are", async () => {
  const app = await adding({ handlers: { login: () => { throw "cannot reach mail.x.example:993"; } } });
  pick(app, "other");
  type(app, "login-email", "jane@x.example");
  type(app, "login-password", "secret");
  app.run(`$("login-form").requestSubmit()`);
  await app.until(() => seen(app, "login-error"), "the error");
  assert.equal(app.$("login-error").textContent, "cannot reach mail.x.example:993");
  assert.equal(app.$("login-submit").textContent, "Connect");
});

test("Google asks for an app password, Microsoft signs in with the browser", async () => {
  let finish;
  const app = await adding({ handlers: { oauth_providers: () => ["gmail", "microsoft"], oauth_sign_in: () => new Promise((_, no) => (finish = no)), cancel_sign_in: () => finish("cancelled") } });
  pick(app, "gmail");
  for (const id of ["login-how", "login-email", "login-password", "login-submit"]) assert.ok(seen(app, id), id);
  assert.ok(!seen(app, "login-oauth") && !seen(app, "login-server"), "no browser sign-in");
  assert.equal(app.$("login-server").value, "imap.gmail.com");
  app.$("login-back").click();
  pick(app, "microsoft");
  assert.ok(seen(app, "login-oauth") && seen(app, "login-email") && !app.$("login-email").required && !seen(app, "login-password"));
  app.$("login-oauth").click();
  await wait(10);
  assert.ok(seen(app, "login-oauth-cancel") && app.$("login-oauth").disabled);
  app.$("login-oauth-cancel").click();
  await app.until(() => !app.$("login-oauth").disabled, "cancelled");
  assert.ok(!seen(app, "login-error"));
});

test("a build without Microsoft's sign-in says why", async () => {
  const app = await adding();
  pick(app, "microsoft");
  assert.ok(seen(app, "login-help") && !seen(app, "login-oauth") && !seen(app, "login-submit"));
});

test("an address of another provider points to its page", async () => {
  const app = await adding();
  pick(app, "other");
  type(app, "login-email", "jane@icloud.com");
  app.document.querySelector("#login-suggest button").click();
  assert.match(app.$("login-title").textContent, /iCloud/);
  assert.equal(app.$("login-email").value, "jane@icloud.com");
  assert.equal(app.$("login-server").value, "imap.mail.me.com");
});

test("signing in again goes straight to the account's own page", async () => {
  const app = await openApp();
  app.run(`prepareLogin({ email: "jane@studio.example", server: "imap.studio.example", username: "jane", provider: "other", oauth: false }); show("login")`);
  assert.ok(seen(app, "login-form"));
  assert.deepEqual(["login-email", "login-server", "login-username"].map((id) => app.$(id).value), ["jane@studio.example", "imap.studio.example", "jane"]);
  app.run(`prepareLogin({}); show("login")`);
  assert.equal(app.$("login-title").textContent, "Connect your mailbox");
  assert.ok(seen(app, "login-providers") && !seen(app, "login-cancel"));
});

test("an account without its password leads to the others, but not while it is logging in", async () => {
  let refuse;
  let status = { configured: true, id: "jane@example.com", email: "jane@example.com" };
  const accounts = [
    { id: "old@example.com", email: "old@example.com", server: "mail.example.com" },
    { id: "jane@example.com", email: "jane@example.com", server: "mail.example.com", label: "Work" },
    { id: "jo@example.org", email: "jo@example.org", server: "mail.example.org" },
  ];
  const app = await openApp({
    handlers: {
      get_status: () => status,
      list_accounts: () => accounts,
      switch_account: () => new Promise(() => {}), // jsdom cannot reload the page that follows
      login: () => new Promise((_, no) => (refuse = no)),
    },
  });
  status = { configured: false, id: "old@example.com", email: "old@example.com", server: "mail.example.com", provider: "other" };
  await app.run("start()");
  await app.until(() => seen(app, "login-accounts"), "the other accounts");
  const buttons = () => [...app.$("login-accounts-list").children];
  assert.deepEqual(buttons().map((b) => b.querySelector("b").textContent), ["Work", "jo@example.org"]);
  assert.ok(seen(app, "login-form"), "its password can still be typed");

  type(app, "login-password", "wrong");
  app.run(`$("login-form").requestSubmit()`);
  await wait(10);
  buttons()[0].click();
  assert.equal(app.called("switch_account").length, 0, "not while it connects");
  refuse("login rejected: no response: [AUTHENTICATIONFAILED] Authentication failed.");
  await app.until(() => seen(app, "login-error"), "the error");

  app.$("login-back").click();
  assert.ok(seen(app, "login-accounts"), "also on the first step");
  buttons()[0].click();
  await wait(10);
  assert.deepEqual({ ...app.called("switch_account")[0] }, { id: "jane@example.com" });
});

test("the only account, and a mailbox being added, show no other accounts", async () => {
  let status = { configured: true, id: "jane@example.com", email: "jane@example.com" };
  const first = await openApp({ handlers: { get_status: () => status, list_accounts: () => [{ id: status.id, email: status.email, server: "mail.example.com" }] } });
  status = { ...status, configured: false };
  await first.run("start()");
  await wait(30);
  assert.ok(seen(first, "login-form") && !seen(first, "login-accounts"));
  const more = await adding();
  await wait(30);
  assert.ok(!seen(more, "login-accounts") && seen(more, "login-cancel"));
});
