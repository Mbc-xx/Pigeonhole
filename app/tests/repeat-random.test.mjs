// Many invented repetitions at random, against a plain count of their days written
// apart: what a few cases by hand could miss, summer time above all. The cases are the
// same at every run; RANDOM_SEED=<number> tries others.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const R = new Function(readFileSync(new URL("../ui/repeat.js", import.meta.url), "utf8") + "\nreturn repeatRules;")();
const DAY = 864e5;
const SEED = Number(process.env.RANDOM_SEED || 0);
// Summer time at different dates and hours, also of half an hour and south of the equator.
const ZONES = ["Europe/Rome", "America/New_York", "Australia/Lord_Howe", "America/Santiago", "UTC"];
const zone = process.env.TZ;
after(() => (zone === undefined ? delete process.env.TZ : (process.env.TZ = zone)));

/// Runs `run` on `n` cases in every zone; one that fails says its number.
function cases(n, run) {
  for (const z of ZONES) {
    process.env.TZ = z;
    for (let i = 0; i < n; i++) {
      let s = (SEED * n + i + 1) * 2654435761;
      const below = (k) => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % k;
      };
      try {
        run({ below, between: (a, b) => a + below(b - a + 1), pick: (l) => l[below(l.length)] });
      } catch (e) {
        e.message = `${z}, case ${i}, RANDOM_SEED=${SEED}: ${e.message}`;
        throw e;
      }
    }
  }
}

/// A rule as it is sent for a new event on `first`.
const sentFor = (o, first) => R.fresh({ s: local(first, 720), e: local(first, 780), all_day: false }, o).repeat;

/// A rule at random that falls on `first`, its first day.
function ruleOn(r, first) {
  const { m, d, w } = R.dateOf(first);
  const o = { interval: r.pick([1, 1, 2, 3, 5]), freq: r.pick(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]) };
  if (o.freq === "WEEKLY") {
    o.days = R.inOrder([w, ...[0, 1, 2, 3, 4, 5, 6].filter(() => r.below(3) === 0)]);
    if (o.interval > 1 && r.below(2)) o.wkst = 0;
  } else if (o.freq !== "DAILY") {
    if (o.freq === "YEARLY") o.month = m;
    if (r.below(2)) [o.nth, o.wd] = [R.isLast(first) ? -1 : R.nthOf(first), w];
    else o.monthday = d;
  }
  return o;
}

/// The days of a series, one by one, as the calendar standard says (written apart from
/// the code under test).
function daysOf(o, first, until) {
  const a = new Date(first * DAY);
  const weekStart = o.wkst ?? 1;
  const week = (n) => Math.floor((n - ((new Date(n * DAY).getUTCDay() - weekStart + 7) % 7)) / 7);
  const out = [];
  for (let n = first; n <= until && out.length < (o.count ?? Infinity) && n <= (o.until ?? Infinity); n++) {
    const b = new Date(n * DAY);
    const next = new Date((n + 7) * DAY);
    const back = new Date((n - 7 * ((o.nth || 1) - 1)) * DAY);
    const before = new Date((n - 7 * (o.nth || 1)) * DAY);
    const nth = !o.nth || (b.getUTCDay() === o.wd && (o.nth === -1 ? next.getUTCMonth() !== b.getUTCMonth() : back.getUTCMonth() === b.getUTCMonth() && before.getUTCMonth() !== b.getUTCMonth()));
    const months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth();
    const on = {
      DAILY: () => (n - first) % o.interval === 0,
      WEEKLY: () => o.days.includes(b.getUTCDay()) && (week(n) - week(first)) % o.interval === 0,
      MONTHLY: () => months % o.interval === 0 && nth && (!o.monthday || b.getUTCDate() === o.monthday),
      YEARLY: () => b.getUTCMonth() + 1 === o.month && ((b.getUTCFullYear() - a.getUTCFullYear()) % o.interval === 0) && nth && (!o.monthday || b.getUTCDate() === o.monthday),
    }[o.freq]();
    if (on) out.push(n);
  }
  return out;
}

const day0 = Date.UTC(2024, 0, 1) / DAY;
const local = (n, min) => {
  const d = new Date(n * DAY);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, min);
};

test("a rule written and read again is the same, its last day too", () => {
  cases(1500, (r) => {
    const first = day0 + r.below(2000);
    const o = ruleOn(r, first);
    const min = r.below(1440);
    if (r.below(2)) o.until = first + r.below(900);
    const sent = sentFor(o, first);
    const back = R.parse(sent.rule, first, min);
    assert.ok(R.same(back, o), `${sent.rule} read as ${back && R.format(back)}`);
    // Google gives the end back as a moment: the same day, at whatever hour the event is.
    if (o.until !== undefined) assert.equal(R.parse(sent.rule.replace(/UNTIL=\d+/, "UNTIL=" + sent.until), first, min).until, o.until, sent.until);
  });
});

test("a series split at one of its events has the same days as before", () => {
  cases(400, (r) => {
    const first = day0 + r.below(700);
    const o = ruleOn(r, first);
    if (r.below(2)) o.count = r.between(2, 30);
    else o.until = first + r.between(20, 1200);
    const all = daysOf(o, first, first + 12_000);
    assert.equal(all[0], first);
    if (all.length < 2) return;
    const at = r.between(1, all.length - 1);
    assert.equal(R.timesBefore(o, first, all[at]), at, `times before, ${R.format(o)}`);
    const min = r.between(0, 1380);
    const s = local(all[at], min);
    const start = local(first, min);
    // An hour that summer time skips is not an hour of the event.
    if (s.getHours() * 60 + s.getMinutes() !== min || start.getHours() * 60 + start.getMinutes() !== min) return;
    const S = R.series({ first: { start: +start / 1000, end: +start / 1000 + 3600, all_day: false }, rule: sentFor(o, first).rule });
    const e = { id: "e", series: "s", s, e: new Date(+s + 36e5), all_day: false };
    const got = R.change(S, e, { s, e: e.e, all_day: false }, "following");
    const before = daysOf(R.parse(got.change.before.rule, first, min), first, first + 12_000);
    const rest = daysOf(R.parse(got.repeat.rule, all[at], min), all[at], first + 12_000);
    assert.deepEqual([...before, ...rest], all, `${R.format(o)} split at ${R.key(all[at])}: ${got.change.before.rule} and ${got.repeat.rule}`);
  });
});

test("an event moved by itself gets the hour on the clock, whatever summer time does", () => {
  cases(1500, (r) => {
    const s = local(day0 + r.below(1500), r.below(96) * 15);
    const t = { s, e: new Date(+s + r.between(1, 60) * 9e5), all_day: false };
    const got = R.change({}, { id: "e", series: "s" }, t, "one");
    for (const [text, d] of [[got.start, t.s], [got.end, t.e]]) assert.equal(text.slice(0, 16), `${R.key(R.dayNo(d))}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`);
  });
});
