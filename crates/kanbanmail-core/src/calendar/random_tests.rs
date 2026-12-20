//! Many invented cases at random, for what a few written by hand could miss: dates,
//! repetition rules, and the local copy while the services answer late and out of order.
//! The cases are the same at every run; RANDOM_SEED=<number> tries others.

use super::recent::Recent;
use super::repeat::{from_graph, Repeat};
use super::{graph, time::*, CalendarStore, Event};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// A small generator of random numbers (xorshift), so that a case can be run again.
struct Random(u64);

impl Random {
    fn below(&mut self, n: i64) -> i64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as i64
    }
    fn between(&mut self, a: i64, b: i64) -> i64 {
        a + self.below(b - a + 1)
    }
    fn pick<'a, T>(&mut self, list: &'a [T]) -> &'a T {
        &list[self.below(list.len() as i64) as usize]
    }
}

/// Runs a test on `n` cases; one that fails says its number.
fn cases(n: u64, test: impl Fn(&mut Random)) {
    let seed: u64 = std::env::var("RANDOM_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    for i in 0..n {
        let mut r = Random((seed * n + i + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
        r.below(2);
        if let Err(e) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| test(&mut r))) {
            eprintln!("case {i}, RANDOM_SEED={seed}");
            std::panic::resume_unwind(e);
        }
    }
}

#[test]
fn every_day_goes_both_ways() {
    let mut before = weekday(-200_001);
    for day in -200_000..200_000 {
        let text = format_date(day);
        assert_eq!(parse_date(&text), Some(day), "{text}");
        assert_eq!(weekday(day), before % 7 + 1, "{text}");
        before = weekday(day);
    }
}

#[test]
fn a_moment_is_the_same_on_every_clock() {
    cases(20_000, |r| {
        let t = r.between(-2_000_000_000, 6_000_000_000);
        let offset = r.between(-14 * 4, 14 * 4) * 900;
        let sign = if offset < 0 { '-' } else { '+' };
        let (h, m) = (offset.abs() / 3600, offset.abs() % 3600 / 60);
        let fraction = r.pick(&["", ".0", ".123", ".0000000"]);
        let text = format!("{}{fraction}{sign}{h:02}:{m:02}", format_naive(t + offset));
        assert_eq!(parse_moment(&text), Some(t), "{text}");
        assert_eq!(parse_moment(&format_utc(t)), Some(t));
    });
}

#[test]
fn an_all_day_event_of_microsoft_keeps_its_day() {
    // Midnight on clocks from UTC-11 to UTC+12.
    cases(5_000, |r| {
        let (day, days, offset) = (r.between(0, 40_000), r.between(1, 10), r.between(-11 * 4, 12 * 4) * 900);
        let at = |d: i64| json!({ "dateTime": format_naive(d * 86400 - offset), "timeZone": "UTC" });
        let e = json!({ "id": "x", "isAllDay": true, "start": at(day), "end": at(day + days) });
        let e = graph::event_of(&e, "c", "k", "me@example.com").expect("read");
        assert_eq!((e.start_date, e.end_date), (format_date(day), format_date(day + days)));
    });
}

#[test]
fn strange_text_is_refused_not_a_crash() {
    let good = [
        "2026-12-10T09:00:00.0000000+01:00",
        "FREQ=MONTHLY;BYDAY=-1FR;INTERVAL=2;UNTIL=20270131",
        "FREQ=WEEKLY;BYDAY=MO,WE;WKST=SU;COUNT=4",
    ];
    let odd = ['è', '€', '😀', '\0', '-', '+', ':', ';', '=', ',', 'T', 'Z', '9', ' '];
    cases(50_000, |r| {
        let mut text: Vec<char> = r.pick(&good).chars().collect();
        for _ in 0..r.between(1, 5) {
            let at = r.below(text.len() as i64 + 1) as usize;
            match r.below(3) {
                0 => text.insert(at, *r.pick(&odd)),
                1 if at < text.len() => text[at] = *r.pick(&odd),
                _ => text.truncate(at),
            }
        }
        let text: String = text.into_iter().collect();
        parse_date(&text);
        parse_moment(&text);
        let rule = Repeat {
            rule: text.clone(),
            until: text.clone(),
        };
        rule.graph("2026-12-16");
        rule.graph(&text);
        rule.google(false, &Value::Null);
        from_graph(&json!({ "pattern": { "type": text }, "range": { "type": "endDate", "endDate": text } }));
    });
}

#[test]
fn rules_go_to_microsoft_and_come_back_the_same() {
    const DAYS: [&str; 7] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
    cases(20_000, |r| {
        let nth = *r.pick(&[1, 2, 3, 4, -1]);
        let (day, month, monthday) = (*r.pick(&DAYS), r.between(1, 12), r.between(1, 31));
        let interval = r.between(1, 12);
        let mut rule = match r.below(6) {
            0 => "FREQ=DAILY".to_string(),
            1 => {
                let mut days: Vec<&str> = DAYS.iter().filter(|_| r.below(2) == 0).copied().collect();
                if days.is_empty() {
                    days.push(day);
                }
                format!("FREQ=WEEKLY;BYDAY={}", days.join(","))
            }
            2 => format!("FREQ=MONTHLY;BYMONTHDAY={monthday}"),
            3 => format!("FREQ=MONTHLY;BYDAY={nth}{day}"),
            4 => format!("FREQ=YEARLY;BYMONTH={month};BYMONTHDAY={monthday}"),
            _ => format!("FREQ=YEARLY;BYMONTH={month};BYDAY={nth}{day}"),
        };
        if interval > 1 {
            rule += &format!(";INTERVAL={interval}");
            if rule.contains("WEEKLY") && r.below(2) == 0 {
                rule += ";WKST=SU";
            }
        }
        let first = r.between(0, 40_000);
        rule += &match r.below(3) {
            0 => String::new(),
            1 => format!(";COUNT={}", r.between(1, 500)),
            _ => format!(";UNTIL={}", format_date(first + r.between(0, 5_000)).replace('-', "")),
        };
        let asked = Repeat {
            rule: rule.clone(),
            until: String::new(),
        };
        let theirs = asked.graph(&format_date(first)).unwrap_or_else(|| panic!("{rule}"));
        assert_eq!(from_graph(&theirs), rule, "{theirs}");
    });
}

/// Events are written while lists are being read. The service lists a change up to a
/// minute late, and its answers come in any order: what is shown must always be what was
/// written last.
#[test]
fn what_was_written_is_always_what_is_shown() {
    type Events = BTreeMap<String, Event>;
    const WEEK: i64 = 7 * 86400;
    let shown = |e: &Event| (e.id.clone(), e.start, e.end, e.title.clone());
    cases(300, |r| {
        let mut store = CalendarStore::in_memory().unwrap();
        let mut recent = Recent::default();
        let mut now = 1_000_000;
        let mut truth = Events::new();
        // How late the service lists a change, at most.
        let late = *r.pick(&[1, 60]);
        // What the service held, and since when.
        let mut past: Vec<(i64, Events)> = vec![(0, Events::new())];
        // Lists being read: ticket, when they were asked for, between which moments.
        let mut reading: Vec<(u64, i64, (i64, i64))> = Vec::new();
        for step in 0..80 {
            now += r.below(12);
            let ids: Vec<String> = truth.keys().cloned().collect();
            match r.below(7) {
                // Changed in a way only the service knows, as a whole series is: the
                // calendar is read again. Nothing can tell if it is listed late.
                6 if late == 1 && !ids.is_empty() => {
                    let id = r.pick(&ids);
                    truth.get_mut(id).unwrap().title = format!("by the service at step {step}");
                    past.push((now, truth.clone()));
                    recent.changed("c", "k");
                    recent.forget("c", "k", id);
                    let ticket = recent.reading();
                    let list = truth.values().cloned().collect();
                    let list = recent.settle(ticket, ("c", "k"), (0, 9 * WEEK), list, now).unwrap();
                    store.set_events("c", "k", 0, 9 * WEEK, &list, now).unwrap();
                }
                0 | 1 => {
                    let from = r.below(3) * WEEK;
                    reading.push((recent.reading(), now, (from, from + r.between(1, 3) * WEEK)));
                }
                2 if !ids.is_empty() && r.below(2) == 0 => {
                    let id = r.pick(&ids);
                    truth.remove(id);
                    past.push((now, truth.clone()));
                    recent.changed("c", "k");
                    recent.wrote("c", "k", id, None, now);
                    // As after a deletion in the app: the calendar is read again.
                    let gone: Vec<Event> = store.events(0, 9 * WEEK).unwrap();
                    let gone: Vec<Event> = gone.into_iter().filter(|e| e.id != *id).collect();
                    store.set_events("c", "k", 0, 9 * WEEK, &gone, now).unwrap();
                }
                2 | 3 => {
                    // A new event, one changed, or an occurrence that gets another id.
                    let old = (!ids.is_empty() && r.below(3) > 0).then(|| r.pick(&ids).clone());
                    let id = old.clone().filter(|_| r.below(3) > 0).unwrap_or(format!("e{step}"));
                    let start = r.below(5 * WEEK);
                    let e = Event {
                        conn: "c".into(),
                        calendar: "k".into(),
                        id: id.clone(),
                        title: format!("at step {step}"),
                        start,
                        end: start + r.between(1, 48) * 1800,
                        ..Default::default()
                    };
                    if let Some(old) = &old {
                        truth.remove(old);
                    }
                    truth.insert(id, e.clone());
                    past.push((now, truth.clone()));
                    recent.changed("c", "k");
                    recent.saved(old.as_deref(), &e, now);
                    store.put_event(old.as_deref(), &e).unwrap();
                }
                _ if !reading.is_empty() => {
                    let (ticket, asked, (from, to)) = reading.remove(r.below(reading.len() as i64) as usize);
                    if now - asked > 25 {
                        continue; // given up
                    }
                    let seen = asked - r.below(late);
                    let (_, then) = past.iter().rev().find(|(at, _)| *at <= seen).unwrap();
                    let list = then
                        .values()
                        .filter(|e| e.start < to && e.end > from)
                        .cloned()
                        .collect();
                    if let Some(list) = recent.settle(ticket, ("c", "k"), (from, to), list, now) {
                        store.set_events("c", "k", from, to, &list, now).unwrap();
                    }
                }
                _ => {}
            }
            let mut have: Vec<_> = store.events(0, 9 * WEEK).unwrap().iter().map(shown).collect();
            have.sort();
            assert_eq!(have, truth.values().map(shown).collect::<Vec<_>>(), "step {step}");
        }
    });
}
