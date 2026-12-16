// How events repeat: reading and writing the rule (an RRULE), saying it in words, and
// what a change of one event does to its series. Days are whole numbers (days since
// 1970), so nothing here depends on summer time.
const repeatRules = (() => {
  const CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  const NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const NTH = { 1: "first", 2: "second", 3: "third", 4: "fourth", 5: "fifth", "-1": "last" };
  const WEEKDAYS = [1, 2, 3, 4, 5];
  const DAY = 864e5;

  const dayNo = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY;
  const dateOf = (n) => {
    const d = new Date(n * DAY);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), w: d.getUTCDay() };
  };
  const key = (n) => new Date(n * DAY).toISOString().slice(0, 10);
  const monthLength = (n) => {
    const { y, m } = dateOf(n);
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  };
  const nthOf = (n) => Math.ceil(dateOf(n).d / 7);
  const isLast = (n) => dateOf(n).d + 7 > monthLength(n);
  /// Monday first.
  const inOrder = (days) => [...new Set(days)].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));

  /// A rule as { freq, interval, days | monthday | nth + wd, month, count, until, wkst }, with
  /// what it leaves out taken from its first day; null for one that is not understood.
  /// `startMin`: the minute of the day the event starts at, to read an end that has an hour.
  function parse(rule, first, startMin = 0) {
    const p = {};
    for (const part of (rule || "").split(";")) {
      const [k, v] = part.split("=");
      if (!v) return null;
      p[k.toUpperCase()] = v.toUpperCase();
    }
    const known = ["FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS", "COUNT", "UNTIL", "WKST"];
    if (Object.keys(p).some((k) => !known.includes(k)) || !["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(p.FREQ)) return null;
    const at = dateOf(first);
    const r = { freq: p.FREQ, interval: Number(p.INTERVAL || 1) };
    if (p.COUNT) r.count = Number(p.COUNT);
    if (p.UNTIL) r.until = untilDay(p.UNTIL, startMin);
    if (p.WKST && p.WKST !== "MO") r.wkst = CODES.indexOf(p.WKST);
    const days = (p.BYDAY || "").split(",").filter(Boolean).map((d) => /^([+-]?\d+)?([A-Z]{2})$/.exec(d));
    if (days.some((d) => !d || !CODES.includes(d[2]))) return null;
    if (r.freq === "DAILY") return days.length || p.BYMONTHDAY || p.BYMONTH || p.BYSETPOS ? null : r;
    if (r.freq === "WEEKLY") {
      if (p.BYMONTHDAY || p.BYMONTH || p.BYSETPOS || days.some((d) => d[1])) return null;
      r.days = days.length ? inOrder(days.map((d) => CODES.indexOf(d[2]))) : [at.w];
      return r;
    }
    if (r.freq === "YEARLY") {
      r.month = Number(p.BYMONTH || at.m);
      if (!(r.month >= 1 && r.month <= 12)) return null;
    } else if (p.BYMONTH) return null;
    if (days.length) {
      if (days.length > 1 || p.BYMONTHDAY) return null;
      r.nth = Number(days[0][1] || p.BYSETPOS);
      r.wd = CODES.indexOf(days[0][2]);
      return NTH[r.nth] ? r : null;
    }
    r.monthday = Number(p.BYMONTHDAY || at.d);
    return r.monthday >= 1 && r.monthday <= 31 && !p.BYSETPOS ? r : null;
  }

  /// The last day an end leaves in: one with an hour before the event's leaves its day out.
  function untilDay(text, startMin) {
    const [, y, m, d, hh, mm, ss] = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d))?/.exec(text) || [];
    if (hh === undefined) return Date.UTC(y, m - 1, d) / DAY;
    const t = new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
    return dayNo(t) - (t.getHours() * 60 + t.getMinutes() < startMin ? 1 : 0);
  }

  /// The rule as text, for an event whose first day follows it; its UNTIL is a day.
  function format(r) {
    const p = [`FREQ=${r.freq}`];
    if (r.interval > 1) p.push(`INTERVAL=${r.interval}`);
    if (r.freq === "YEARLY" && r.nth) p.push(`BYMONTH=${r.month}`);
    if (r.days) p.push("BYDAY=" + r.days.map((d) => CODES[d]).join(","));
    if (r.nth) p.push(`BYDAY=${r.nth}${CODES[r.wd]}`);
    if (r.freq === "MONTHLY" && r.monthday) p.push(`BYMONTHDAY=${r.monthday}`);
    if (r.wkst !== undefined) p.push(`WKST=${CODES[r.wkst]}`);
    if (r.count) p.push(`COUNT=${r.count}`);
    else if (r.until !== undefined) p.push(`UNTIL=${key(r.until).replace(/-/g, "")}`);
    return p.join(";");
  }

  /// For the service: the rule, and its last day's end as a moment.
  function forService(r) {
    if (!r) return { rule: "", until: "" };
    if (r.count || r.until === undefined) return { rule: format(r), until: "" };
    return { rule: format(r), until: endOf(r.until) };
  }
  const endOf = (n) => {
    const { y, m, d } = dateOf(n);
    return new Date(y, m - 1, d, 23, 59, 59).toISOString().replace(/[-:]|\.\d+/g, "");
  };

  const same = (a, b) => (!a && !b) || (!!a && !!b && format(a) === format(b) && a.month === b.month && a.monthday === b.monthday);

  /// "Weekly on Monday, Wednesday, until Dec 31, 2026".
  function label(r) {
    const n = r.interval;
    const every = (one, many) => (n > 1 ? `Every ${n} ${many}` : one);
    const on = r.nth ? `the ${NTH[r.nth]} ${NAMES[r.wd]}` : "";
    let text;
    if (r.freq === "DAILY") text = every("Daily", "days");
    else if (r.freq === "WEEKLY") {
      const days = r.days.length === 7 ? "all days" : String(r.days) === String(WEEKDAYS) ? "weekdays" : r.days.map((d) => NAMES[d]).join(", ");
      text = `${every("Weekly", "weeks")} on ${days}`;
    } else if (r.freq === "MONTHLY") text = `${every("Monthly", "months")} on ${on || `day ${r.monthday}`}`;
    else text = `${every("Annually", "years")} on ${on ? `${on} of ${MONTHS[r.month - 1]}` : `${MONTHS[r.month - 1]} ${r.monthday}`}`;
    if (r.count) text += `, ${r.count} time${r.count === 1 ? "" : "s"}`;
    else if (r.until !== undefined) {
      const { y, m, d } = dateOf(r.until);
      text += `, until ${MONTHS[m - 1].slice(0, 3)} ${d}, ${y}`;
    }
    return text;
  }

  /// The ways offered for an event on a day, as Google Calendar does.
  function presets(n) {
    const { m, d, w } = dateOf(n);
    const one = { interval: 1 };
    const list = [
      { ...one, freq: "DAILY" },
      { ...one, freq: "WEEKLY", days: [w] },
    ];
    if (nthOf(n) < 5) list.push({ ...one, freq: "MONTHLY", nth: nthOf(n), wd: w });
    if (isLast(n)) list.push({ ...one, freq: "MONTHLY", nth: -1, wd: w });
    list.push({ ...one, freq: "YEARLY", month: m, monthday: d });
    const weekdays = { ...one, freq: "WEEKLY", days: [...WEEKDAYS] };
    return [...list.map((r) => ({ r, text: label(r) })), { r: weekdays, text: "Every weekday (Monday to Friday)" }];
  }

  /// Whether a day is one of the rule's, whatever its interval.
  function fits(r, n) {
    const { m, d, w } = dateOf(n);
    if (r.days) return r.days.includes(w);
    if (r.month && r.month !== m) return false;
    if (r.nth) return r.wd === w && (r.nth === -1 ? isLast(n) : nthOf(n) === r.nth);
    return !r.monthday || r.monthday === d;
  }
  /// The first of the rule's days from `n` on (a 29 February can be 8 years away).
  function firstFrom(r, n) {
    for (let i = n; i < n + 366 * 8 + 2; i++) if (fits(r, i)) return i;
    return n;
  }
  function nearest(r, n) {
    for (let i = 0; i < 32; i++) {
      if (fits(r, n + i)) return n + i;
      if (fits(r, n - i)) return n - i;
    }
    return firstFrom(r, n);
  }
  /// How many times a series that starts on `first` happens before `day`.
  function timesBefore(r, first, day) {
    const week = (n) => Math.floor((n - ((dateOf(n).w - (r.wkst ?? 1) + 7) % 7)) / 7);
    const a = dateOf(first);
    let count = 0;
    for (let n = first; n < day; n++) {
      if (!fits(r, n)) continue;
      const b = dateOf(n);
      const gone = r.freq === "DAILY" ? n - first : r.freq === "WEEKLY" ? week(n) - week(first) : r.freq === "MONTHLY" ? (b.y - a.y) * 12 + b.m - a.m : b.y - a.y;
      if (gone % r.interval === 0) count++;
    }
    return count;
  }

  /// The rule after its event goes from one day to another: every Wednesday becomes
  /// every Thursday, the third Wednesday the third Thursday.
  function move(r, from, to) {
    const out = { ...r };
    const a = dateOf(from);
    const b = dateOf(to);
    if (r.days) {
      if (r.days.includes(a.w)) out.days = inOrder(r.days.map((d) => (d === a.w ? b.w : d)));
    } else if (r.nth) {
      out.wd = b.w;
      out.nth = (r.nth === -1 && isLast(to)) || nthOf(to) === 5 ? -1 : nthOf(to);
    } else if (r.monthday) out.monthday = b.d;
    if (r.month) out.month = b.m;
    return out;
  }

  /// A series as the service gives it, ready for the functions here.
  function series({ first, rule }) {
    const start = new Date(first.start * 1000);
    const day = first.all_day ? Math.round(first.start / 86400) : dayNo(start);
    const min = first.all_day ? 0 : start.getHours() * 60 + start.getMinutes();
    return { day, min, length: (first.end - first.start) / 60, all_day: first.all_day, raw: rule, r: parse(rule, day, min) };
  }
  /// The day an event has in its series, even when it was moved alone.
  const dayInSeries = (e) => (e.original == null ? dayNo(e.s) : e.all_day ? Math.round(e.original / 86400) : dayNo(new Date(e.original * 1000)));
  const isFirst = (e, S) => dayInSeries(e) <= S.day;

  /// The rule that ends a series before one of its events.
  function endBefore(S, e) {
    const until = dayInSeries(e) - 1;
    if (S.r) return forService({ ...S.r, count: undefined, until });
    const rest = S.raw.split(";").filter((p) => !/^(COUNT|UNTIL)=/i.test(p));
    return { rule: [...rest, `UNTIL=${key(until).replace(/-/g, "")}`].join(";"), until: endOf(until) };
  }

  const text = (day, min) => new Date(day * DAY + min * 6e4).toISOString().slice(0, 19);
  const minutes = (d) => d.getHours() * 60 + d.getMinutes();
  /// Minutes between two times on the clock on the wall.
  const between = (a, b) => (dayNo(b) - dayNo(a)) * 1440 + minutes(b) - minutes(a);
  const span = (day, t) => (t.all_day ? { start: key(day), end: key(day + dayNo(t.e) - dayNo(t.s)) } : { start: text(day, minutes(t.s)), end: text(day, minutes(t.s) + between(t.s, t.e)) });

  /// A new event, or one that starts to repeat: from the first day of its rule.
  function fresh(t, r) {
    if (!r) return { ...span(dayNo(t.s), t), repeat: null };
    const day = firstFrom(r, dayNo(t.s));
    if (r.until !== undefined && r.until < day) throw new Error("the repetition ends before it starts");
    return { ...span(day, t), repeat: forService(r) };
  }

  /// What to ask of the service when `e` gets the times `t` ({ s, e, all_day }) and, if
  /// `chosen` is given, another rule (null: it stops repeating), for `scope`.
  function change(S, e, t, scope, chosen) {
    const own = { id: e.id, series: e.series, scope };
    const day = dayNo(t.s);
    if (scope === "one") return { change: own, ...span(day, t), repeat: null };
    const was = dayInSeries(e);
    const by = day - dayNo(e.s);
    const untouched = chosen === undefined;
    if (untouched && by && !S.r) throw new Error("this series repeats in a way that can only be moved from the calendar's own page");
    const moved = untouched && by ? move(S.r, was, was + by) : S.r;
    if (moved && by > 0 && untouched && moved.until !== undefined) moved.until += by;
    const raw = { rule: S.raw, until: "" };

    if (scope === "all" || isFirst(e, S)) {
      own.scope = "all";
      if (chosen === null) return { change: own, ...span(day, t), repeat: forService(null) };
      const sameTimes = +t.s === +e.s && +t.e === +e.e && !!t.all_day === !!e.all_day;
      if (untouched && sameTimes) return { change: own, ...span(day, t), repeat: null };
      const r = untouched ? moved : chosen;
      let first = S.day + by;
      if (!untouched) first = firstFrom(r, first);
      else if (by && r.days?.length > 1) first = dateOf(S.day).w === dateOf(was).w ? first : S.day;
      else if (by) first = nearest(r, first);
      if (r?.until !== undefined && r.until < first) throw new Error("the repetition ends before it starts");
      if (t.all_day || S.all_day) own.first = span(first, t);
      else {
        // The series' own hour, moved as much as this event's.
        const start = S.min + minutes(t.s) - minutes(e.s);
        const length = S.length + between(t.s, t.e) - between(e.s, e.e);
        own.first = { start: text(first, start), end: text(first, start + length) };
      }
      return { change: own, ...span(day, t), repeat: r ? forService(r) : raw };
    }

    own.before = endBefore(S, e);
    if (chosen === null) return { change: own, ...span(day, t), repeat: forService(null) };
    if (!untouched) return { change: own, ...fresh(t, chosen) };
    if (!S.r && /(^|;)COUNT=/i.test(S.raw)) throw new Error("this series repeats in a way that can only be split from the calendar's own page");
    const r = moved && { ...moved };
    if (r?.count) r.count = Math.max(1, r.count - timesBefore(S.r, S.day, was));
    return { change: own, ...span(was + by, t), repeat: r ? forService(r) : raw };
  }

  return { CODES, NAMES, MONTHS, NTH, dayNo, dateOf, key, nthOf, isLast, inOrder, parse, format, same, label, presets, move, series, isFirst, endBefore, fresh, change, timesBefore, firstFrom };
})();
