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

test("Google and Microsoft sign in with the browser; Google also with an app password", async () => {
  let finish;
  const app = await adding({ handlers: { oauth_providers: () => ["gmail", "microsoft"], oauth_sign_in: () => new Promise((_, no) => (finish = no)), cancel_sign_in: () => finish("cancelled") } });
  pick(app, "gmail");
  assert.ok(seen(app, "login-oauth") && !seen(app, "login-password") && !seen(app, "login-email"));
  app.$("login-oauth").click();
  await wait(10);
  assert.ok(seen(app, "login-oauth-cancel") && app.$("login-oauth").disabled);
  app.$("login-oauth-cancel").click();
  await app.until(() => !app.$("login-oauth").disabled, "cancelled");
  assert.ok(!seen(app, "login-error"));
  app.$("login-app-password").click();
  assert.ok(seen(app, "login-password") && seen(app, "login-email") && !seen(app, "login-server"));
  assert.equal(app.$("login-server").value, "imap.gmail.com");
  app.$("login-back").click();
  assert.ok(seen(app, "login-oauth"), "back to the browser sign-in");
  app.$("login-back").click();
  pick(app, "microsoft");
  assert.ok(seen(app, "login-oauth") && seen(app, "login-email") && !app.$("login-email").required && !seen(app, "login-alt"));
});

test("a build without browser sign-in: Gmail asks for the app password, Microsoft says why not", async () => {
  const app = await adding();
  pick(app, "gmail");
  assert.ok(seen(app, "login-password") && seen(app, "login-how"));
  app.$("login-back").click();
  assert.ok(seen(app, "login-providers"));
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
