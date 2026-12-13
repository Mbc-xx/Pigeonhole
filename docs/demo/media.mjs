// Takes the README screenshots and records the video tour of Pigeonhole with the
// fictional data of backend.js, in the real interface (app/ui) run by Chromium.
//   node docs/demo/media.mjs shots      the screenshots, in docs/
//   node docs/demo/media.mjs video      docs/pigeonhole-tour.mp4 and its poster
// Needs Playwright with Chromium, ffmpeg and the Inter font.
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const ROOT = new URL("../../", import.meta.url).pathname;
const DOCS = join(ROOT, "docs");
const W = 1440, Hh = 880;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Inter stands in for the Mac's system font, which Linux does not have.
const FONT = "body, button, input, textarea, select { font-family: Inter, -apple-system, sans-serif !important; }";

export async function openDemo(browser, dsf = 2) {
  const page = await browser.newPage({ viewport: { width: W, height: Hh }, deviceScaleFactor: dsf, colorScheme: "dark", locale: "en-US" });
  page.on("pageerror", (e) => console.error("page error:", e.message));
  await page.addInitScript({ path: join(ROOT, "docs/demo/backend.js") });
  // The pictures are in English whatever the machine's language: dates follow.
  await page.addInitScript(() => {
    for (const [o, names] of [[Date.prototype, ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]], [Number.prototype, ["toLocaleString"]]])
      for (const n of names) {
        const f = o[n];
        o[n] = function (loc, opts) { return f.call(this, loc ?? "en-US", opts); };
      }
    const DTF = Intl.DateTimeFormat;
    Intl.DateTimeFormat = function (loc, opts) { return new DTF(loc ?? "en-US", opts); };
    Intl.DateTimeFormat.prototype = DTF.prototype;
    Intl.DateTimeFormat.supportedLocalesOf = DTF.supportedLocalesOf;
  });
  await page.goto("file://" + join(ROOT, "app/ui/index.html"));
  await page.addStyleTag({ content: FONT });
  await page.waitForFunction(() => typeof state !== "undefined" && state.columns?.length && document.querySelectorAll(".card").length > 10);
  await wait(1200);
  return page;
}

const cardOf = (page, text) => page.locator(".card", { hasText: text }).first();
async function openFolder(page, label) {
  await page.locator("#folder-list .nav-item", { hasText: label }).first().click();
  await wait(700);
}
/// The calendar section (the switch in the top bar), on a view from the View menu.
async function pickView(page, label) {
  await page.click("#cal-view-menu");
  await wait(250);
  await page.locator(".view-menu button", { hasText: label }).first().click();
  await wait(400);
}
async function calendar(page, view = "Week") {
  await page.click("#nav-calendar");
  await wait(500);
  await pickView(page, view);
}

// ---------- the scenes ----------
export const scenes = {
  async board(page) {},
  async reader(page) {
    await cardOf(page, "Proposal for the Acme website").click();
    await wait(900);
    await page.click("#reader-quick").catch(() => {});
    await wait(300);
    await page.fill("#quick-reply-text", "Hi Rachel, March works for us. I'll send the updated timeline tomorrow.");
    await wait(300);
  },
  async folder(page) {
    await openFolder(page, "Inbox");
    await page.locator(".card", { hasText: "Website redesign" }).first().locator("button.chevron").first().click();
    await wait(400);
    await cardOf(page, "Proposal for the Acme website").click();
    await page.mouse.move(W - 20, Hh - 20);
    await wait(900);
  },
  async compose(page) {
    await page.evaluate(() => openComposer({ to: "Rachel Green <rachel@acme.example>, Tom Becker <tom@becker.example>", cc: "Emma Clarke <emma@northwind.example>", subject: "Re: Proposal for the Acme website", body: "Hi Rachel,\n\nmoving the launch to March works for us: phase 2 simply starts two weeks later, the costs do not change.\n\nI've added Tom, who will lead the design, and Emma for the budget.\n\nBest,\nJane" }));
    await wait(800);
  },
  async search(page) {
    await page.click("#search");
    await page.keyboard.type("subject:re after:2026-10-01", { delay: 10 });
    await page.keyboard.press("Enter");
    await wait(1200);
    await cardOf(page, "Proposal for the Acme website").click();
    await page.mouse.move(W - 20, Hh - 20);
    await wait(900);
  },
  async calendar(page) {
    await calendar(page, "Week");
    await page.locator(".tg-col .ev", { hasText: "Hiring plan sync" }).first().click();
    await wait(500);
  },
  async "calendar-search"(page) {
    await calendar(page, "Week");
    await page.click("#cal-search");
    await page.keyboard.type("budget", { delay: 20 });
    await wait(500);
    const row = page.locator("#cal-main .cs-ev", { hasText: "Q4 budget review" }).first();
    const box = await row.boundingBox();
    await page.mouse.click(box.x + box.width - 420, box.y + box.height / 2, { button: "right" });
    await wait(400);
    await page.locator(".ev-menu button", { hasText: "Open the email with the link" }).hover();
    await wait(300);
  },
};

async function shots(only) {
  const browser = await chromium.launch();
  for (const [name, run] of Object.entries(scenes)) {
    if (name === "board" && only && !only.includes("board")) continue;
    if (only && !only.includes(name)) continue;
    const page = await openDemo(browser, Number(process.env.DSF || 2));
    await run(page);
    const out = process.env.OUT || DOCS;
    await page.screenshot({ path: join(out, `screenshot-${name}.png`) });
    console.log("screenshot-" + name);
    await page.close();
  }
  await browser.close();
}

// ---------- the video ----------
// What the viewer sees on top of the app: a pointer, captions and title cards.
const OVERLAY = `
#demo-cursor { position: fixed; z-index: 99999; left: 0; top: 0; width: 22px; height: 22px; pointer-events: none; transform: translate(-3px, -2px); filter: drop-shadow(0 1px 2px rgba(0,0,0,.6)); }
#demo-cursor.down svg { transform: scale(.88); }
#demo-caption { position: fixed; z-index: 99998; left: 50%; transform: translateX(-50%); padding: 10px 22px 11px; border-radius: 12px; background: rgba(12,14,18,.92); border: 1px solid rgba(255,255,255,.12); color: #fff; text-align: center; pointer-events: none; transition: opacity .35s; box-shadow: 0 10px 30px rgba(0,0,0,.45); font-family: Inter, sans-serif; max-width: 720px; }
#demo-caption b { display: block; font-size: 19px; font-weight: 650; letter-spacing: -.01em; }
#demo-caption span { display: block; font-size: 14px; color: #b9c0cc; margin-top: 3px; }
#demo-card { position: fixed; inset: 0; z-index: 100000; background: #16181d; color: #fff; display: flex; flex-direction: column; align-items: center; justify-content: center; font-family: Inter, sans-serif; transition: opacity .5s; }
#demo-card h1 { font-size: 64px; margin: 0 0 14px; letter-spacing: -.02em; }
#demo-card p { font-size: 24px; margin: 6px 0; color: #d6dae2; }
#demo-card small { font-size: 15px; color: #8d95a3; margin-top: 30px; }
.demo-ring { outline: 3px solid #5b9cf0 !important; outline-offset: -2px; border-radius: 14px; }
`;
const CURSOR = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 2l7.5 19 2.6-7.4L20.5 11z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';

function director(page) {
  let x = W / 2, y = Hh / 2;
  const d = {
    async setup() {
      await page.addStyleTag({ content: OVERLAY });
      await page.evaluate((svg) => {
        const c = document.createElement("div");
        c.id = "demo-cursor";
        c.innerHTML = svg;
        document.body.append(c);
        const at = (e) => (c.style.left = e.clientX + "px", c.style.top = e.clientY + "px");
        for (const t of ["mousemove", "pointermove", "dragover", "drag"]) addEventListener(t, at, true);
        addEventListener("mousedown", () => c.classList.add("down"), true);
        addEventListener("mouseup", () => c.classList.remove("down"), true);
      }, CURSOR);
      await page.mouse.move(x, y);
    },
    async move(tx, ty, ms = 600) {
      const steps = Math.max(8, Math.round(ms / 16));
      const [sx, sy] = [x, y];
      for (let i = 1; i <= steps; i++) {
        const t = i / steps, e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        await page.mouse.move(sx + (tx - sx) * e, sy + (ty - sy) * e);
        await wait(ms / steps);
      }
      [x, y] = [tx, ty];
    },
    async to(target, ms = 600, dx = 0.5, dy = 0.5) {
      const loc = typeof target === "string" ? page.locator(target).first() : target;
      const b = await loc.boundingBox();
      await d.move(b.x + b.width * dx, b.y + b.height * dy, ms);
      return b;
    },
    async click(target, opts = {}) {
      if (target) await d.to(target, opts.ms ?? 650, opts.dx, opts.dy);
      await wait(150);
      await page.mouse.down({ button: opts.button || "left" });
      await wait(90);
      await page.mouse.up({ button: opts.button || "left" });
      await wait(opts.after ?? 450);
    },
    async type(text, delay = 45) {
      await page.keyboard.type(text, { delay });
    },
    async caption(title, sub = "", where = "bottom") {
      await page.evaluate(([title, sub, where]) => {
        let c = document.getElementById("demo-caption");
        if (!c) (c = document.createElement("div")), (c.id = "demo-caption"), document.body.append(c);
        c.innerHTML = "";
        const b = document.createElement("b"); b.textContent = title; c.append(b);
        if (sub) { const s = document.createElement("span"); s.textContent = sub; c.append(s); }
        c.style.top = where === "top" ? "14px" : "";
        c.style.bottom = where === "top" ? "" : "26px";
        c.style.opacity = "1";
      }, [title, sub, where]);
    },
    async hideCaption() {
      await page.evaluate(() => document.getElementById("demo-caption")?.style.setProperty("opacity", "0"));
    },
    async card(lines, show = true) {
      await page.evaluate(([lines, show]) => {
        let c = document.getElementById("demo-card");
        if (!show) { if (c) c.style.opacity = "0"; setTimeout(() => c?.remove(), 600); return; }
        if (!c) (c = document.createElement("div")), (c.id = "demo-card"), document.body.append(c);
        c.innerHTML = lines;
        c.style.opacity = "1";
      }, [lines, show]);
    },
    async ring(sel, on = true) {
      await page.evaluate(([sel, on]) => document.querySelector(sel)?.classList.toggle("demo-ring", on), [sel, on]);
    },
  };
  return d;
}

async function tour(page, d) {
  const col = (name) => page.locator(".column", { has: page.locator(".column-title, h2, header", { hasText: name }) }).first();
  await d.card(`<h1>Pigeonhole</h1><p>Your mailbox as a kanban board</p><small>Every person, company and email in this video is invented</small>`);
  await wait(3200);
  await d.card("", false);
  await wait(500);

  await d.caption("Every column is a real folder of your mailbox", "Inbox, Todo, Waiting and Done: what is to do, awaited and done, at a glance");
  await d.move(700, 400, 900);
  await wait(2400);

  // Drag an email to Todo.
  await d.caption("Drag an email to another column and it moves on the server", "Your phone and webmail see the same thing, with any IMAP mailbox");
  const liam = cardOf(page, "Contract draft v3");
  const lb = await d.to(liam, 700);
  const todo = page.locator(".card", { hasText: "Review: new onboarding screens" }).first();
  const tb = await todo.boundingBox();
  await page.mouse.down();
  await d.move(lb.x + lb.width / 2 + 30, lb.y + lb.height / 2 + 10, 200);
  await d.move(tb.x + tb.width / 2, tb.y + tb.height + 40, 1100);
  await page.mouse.up();
  await wait(1800);

  await d.caption("Waiting remembers who still owes you an answer", "How many days you have waited, and a green tag when the reply arrives");
  const waitingCol = await page.evaluate(() => { const c = [...document.querySelectorAll(".column")].find((c) => c.textContent.includes("Waiting")); c?.classList.add("demo-ring"); return !!c; });
  await d.to(page.locator(".wait-tag.replied").first(), 900);
  await wait(2300);
  await page.evaluate(() => document.querySelectorAll(".demo-ring").forEach((c) => c.classList.remove("demo-ring")));

  await d.caption("The top bar counts the replies that arrived", "One click takes you to them");
  await d.to("#today", 700);
  await wait(1700);

  await d.caption("Todo keeps the order you choose, and a next step for each email");
  await d.to(page.locator(".card", { hasText: "Review: new onboarding screens" }).first(), 800, 0.4, 0.85);
  await wait(2200);

  await d.caption("Important only: the people you know, no newsletters", "A bar above the board says when a filter hides emails");
  await d.click("#only-important", { after: 1900 });
  await d.click("#only-important", { after: 600 });

  await d.caption("Right-click for quick actions", "Snooze, next step, move, mark as read, and more, also on a selection", "top");
  await d.click(cardOf(page, "Dinner on Friday?"), { button: "right", after: 2300 });
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector(".conv-menu")?.remove());
  await wait(300);

  // Reading.
  await d.caption("Open an email: the whole conversation, in plain view", "Remote images stay blocked until you allow them", "top");
  await d.click(cardOf(page, "Proposal for the Acme website"), { after: 2200 });
  await d.caption("Reply right under the email", "Quick reply, or open the full editor", "top");
  await d.click("#reader-quick", { after: 400 });
  await page.focus("#quick-reply-text");
  await d.type("Hi Rachel, March works for us. I'll send the updated timeline tomorrow.", 28);
  await wait(1300);
  await page.keyboard.press("Escape");
  await wait(200);
  await page.keyboard.press("Escape");
  await page.evaluate(() => typeof closeReader === "function" && closeReader());
  await wait(500);

  // Search.
  await d.caption("Search as you type, or press Enter for every folder", "from: to: subject: after: before: date:");
  await d.click("#search", { after: 200 });
  await d.type("acme", 90);
  await wait(1300);
  await page.keyboard.press("Enter");
  await wait(1200);
  await d.caption("Each result shows its folder, and opens beside the list");
  await d.click(page.locator(".card", { hasText: "Proposal for the Acme website" }).first(), { after: 2200 });
  await page.evaluate(() => { const s = document.getElementById("search"); s.value = ""; s.dispatchEvent(new Event("input", { bubbles: true })); });
  await d.click("#nav-board", { after: 700 });
  await page.evaluate(() => typeof closeReader === "function" && closeReader());

  // Writing.
  await d.caption("Paste any list of addresses", "Each one becomes a chip with its name: from a spreadsheet, Outlook or plain text", "top");
  await d.click("#compose", { after: 500 });
  await page.focus("#compose-to");
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData("text/plain", "Clarke, Emma <emma@northwind.example>; Priya Nair <priya@example.com>; Tom Becker <tom@becker.example>");
    document.getElementById("compose-to").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await wait(1800);
  await d.caption("Plain text, Markdown or rich, saved to Drafts as you write", "", "top");
  await d.click("#compose-subject", { after: 100 });
  await d.type("Website maintenance tonight", 40);
  await d.click("#compose-body", { dx: 0.3, dy: 0.08, after: 100 });
  await page.keyboard.press("Control+Home");
  await d.type("Hi all, the website will be offline from 10 pm to midnight.\n", 30);
  await wait(900);
  await d.caption("New: check the calendar while you write", "The email waits at the bottom and opens again when you come back", "top");
  await d.click("#nav-calendar", { after: 2200 });
  await d.click("#nav-mail", { after: 1200 });
  await d.caption("Send, with a few seconds to change your mind", "", "top");
  await d.click("#compose-send", { after: 2600 });

  // The calendar.
  await d.caption("Mail and Calendar, one click apart", "Google and Microsoft 365 side by side, with their meeting links");
  await d.click("#nav-calendar", { after: 400 });
  await d.click("#cal-view-menu", { after: 700 });
  await d.click(page.locator(".view-menu button", { hasText: "Week" }).first(), { after: 1600 });
  await d.click(page.locator(".tg-col .ev", { hasText: "Hiring plan sync" }).first(), { after: 2300 });
  await page.keyboard.press("Escape");
  await d.caption("New: search events by title or description", "Coming ones first, then the past; accents do not matter");
  await d.click("#cal-search", { after: 200 });
  await d.type("budget", 110);
  await wait(2000);
  await d.caption("New: right-click a meeting to open the email with its link", "Pigeonhole finds the meeting's code in your emails and opens that conversation");
  const row = page.locator("#cal-main .cs-ev", { hasText: "Q4 budget review" }).first();
  const rb = await row.boundingBox();
  await d.move(rb.x + rb.width - 420, rb.y + rb.height / 2, 800);
  await d.click(null, { button: "right", after: 1000 });
  await d.click(page.locator(".ev-menu button", { hasText: "Open the email with the link" }), { after: 2600 });
  await page.evaluate(() => typeof closeReader === "function" && closeReader());
  await wait(300);

  // Looks.
  await d.caption("Light or dark, colored themes, interface sizes", "All in Settings", "top");
  await d.click("#open-settings", { after: 500 });
  await d.click('[data-tab="appearance"]', { after: 600 });
  await d.to("#set-theme", 500);
  await page.selectOption("#set-theme", "light");
  await page.dispatchEvent("#set-theme", "change");
  await wait(1800);
  await page.selectOption("#set-theme", "dark");
  await page.dispatchEvent("#set-theme", "change");
  await wait(900);
  await d.click("#settings-cancel", { after: 700 });
  await d.hideCaption();

  await d.card(`<h1>Pigeonhole</h1><p>Free and open source, for Mac and Windows</p><p>No account, no cloud: passwords stay in your system keychain</p><small>github.com/Mbc-xx/Pigeonhole</small>`);
  await wait(4000);
}

async function video() {
  const browser = await chromium.launch();
  const page = await openDemo(browser, 1);
  const d = director(page);
  await d.setup();
  const dir = mkdtempSync(join(tmpdir(), "pigeonhole-tour-"));
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    frames.push({ data, t: metadata.timestamp });
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  // A frame now and then even when nothing moves, so the timing stays true.
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: W, maxHeight: Hh, everyNthFrame: 1 });
  const t0 = Date.now() / 1000;
  await tour(page, d);
  const tEnd = Date.now() / 1000;
  await cdp.send("Page.stopScreencast");
  await browser.close();
  // Frames to a constant 30 fps: each frame lasts until the next one.
  const list = [];
  frames.forEach((f, i) => {
    const file = join(dir, `f${String(i).padStart(5, "0")}.jpg`);
    writeFileSync(file, Buffer.from(f.data, "base64"));
    const next = frames[i + 1]?.t ?? tEnd;
    list.push(`file '${file}'\nduration ${Math.max(0.001, next - f.t).toFixed(4)}`);
  });
  list.push(`file '${join(dir, `f${String(frames.length - 1).padStart(5, "0")}.jpg`)}'`);
  writeFileSync(join(dir, "list.txt"), list.join("\n") + "\n");
  const out = join(process.env.OUT || DOCS, "pigeonhole-tour.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", join(dir, "list.txt"), "-vf", `fps=30,scale=${W}:${Hh}:flags=lanczos,format=yuv420p`, "-c:v", "libx264", "-preset", "slow", "-crf", "20", "-movflags", "+faststart", out]);
  console.log(`${out}: ${frames.length} frames, ${(tEnd - t0).toFixed(1)} s`);
  rmSync(dir, { recursive: true, force: true });
}

/// The picture the README links to the video: the board, blurred, with a play button.
async function poster() {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: W, height: Hh }, deviceScaleFactor: 2 });
  const bg = "data:image/png;base64," + readFileSync(join(DOCS, "screenshot-board.png")).toString("base64");
  await page.setContent(`<!DOCTYPE html><html><body style="margin:0;width:${W}px;height:${Hh}px;overflow:hidden;background:#000;font-family:Inter,sans-serif">
    <div style="position:absolute;inset:-20px;background:url('${bg}') center/${W}px ${Hh}px no-repeat;filter:blur(3px) brightness(.38)"></div>
    <div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff">
      <div style="width:150px;height:150px;border-radius:50%;background:#548ac0;display:flex;align-items:center;justify-content:center;box-shadow:0 12px 40px rgba(0,0,0,.5);margin-top:40px">
        <div style="width:0;height:0;border-left:44px solid #fff;border-top:28px solid transparent;border-bottom:28px solid transparent;margin-left:12px"></div></div>
      <div style="font-size:64px;font-weight:700;letter-spacing:-.02em;margin-top:44px">Pigeonhole in two minutes</div>
      <div style="font-size:28px;color:#dfe3ea;margin-top:14px">A guided tour of the board, reading, search, writing and the calendar</div>
    </div></body></html>`);
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(process.env.OUT || DOCS, "video-tour.jpg"), type: "jpeg", quality: 82 });
  await browser.close();
}

if (process.argv[2] === "video") await video();
if (process.argv[2] === "poster") await poster();
if (process.argv[2] === "shots") await shots(process.argv.slice(3).length ? process.argv.slice(3) : null);
