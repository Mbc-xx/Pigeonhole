//! What was just written here, against what the services answer. A list of events can
//! be older than it looks: asked for before a change and answered after it, or asked for
//! right after it, when the service does not list the change yet. Taken as it is, it
//! would make an event just written disappear, and come back at a later reading.

use super::Event;
use std::collections::HashMap;

/// For how long, in seconds, what was written here wins over the lists.
const TRUSTED: i64 = 90;

struct Written {
    conn: String,
    calendar: String,
    id: String,
    /// None: deleted.
    event: Option<Event>,
    at: i64,
}

#[derive(Default)]
pub struct Recent {
    clock: u64,
    /// By connection and calendar: the last change, or the start of the last list kept.
    newest: HashMap<(String, String), u64>,
    written: Vec<Written>,
    /// By connection and calendar: the last change made here.
    changes: HashMap<(String, String), u64>,
}

impl Recent {
    /// A list is being asked for: what it is later shown with.
    pub fn reading(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    /// Something changed in a calendar: the lists asked for before are old.
    /// Returns the change's number, for `is_last`.
    pub fn changed(&mut self, conn: &str, calendar: &str) -> u64 {
        self.clock += 1;
        self.newest.insert((conn.into(), calendar.into()), self.clock);
        self.changes.insert((conn.into(), calendar.into()), self.clock);
        self.clock
    }

    /// Whether nothing else changed in the calendar since that change.
    pub fn is_last(&self, conn: &str, calendar: &str, change: u64) -> bool {
        self.changes.get(&(conn.into(), calendar.into())) == Some(&change)
    }

    /// One event as the service answered to its change. An occurrence changed by itself
    /// can get another id (`old` is the one it had): the old one is gone.
    pub fn saved(&mut self, old: Option<&str>, event: &Event, now: i64) {
        let (conn, calendar) = (&event.conn, &event.calendar);
        if let Some(old) = old.filter(|o| *o != event.id) {
            self.wrote(conn, calendar, old, None, now);
        }
        self.wrote(conn, calendar, &event.id, Some(event.clone()), now);
    }

    /// An event as it was written; None once deleted.
    pub fn wrote(&mut self, conn: &str, calendar: &str, id: &str, event: Option<Event>, now: i64) {
        self.forget(conn, calendar, id);
        self.written.push(Written {
            conn: conn.into(),
            calendar: calendar.into(),
            id: id.into(),
            event,
            at: now,
        });
    }

    /// An event changed in a way only the service knows.
    pub fn forget(&mut self, conn: &str, calendar: &str, id: &str) {
        self.written
            .retain(|w| !(w.conn == conn && w.calendar == calendar && w.id == id));
    }

    /// A whole series changed, or is gone: its events are no longer as they were written.
    pub fn forget_series(&mut self, series: &str) {
        self.written
            .retain(|w| w.event.as_ref().and_then(|e| e.series.as_deref()) != Some(series));
    }

    /// The list to keep for a calendar between two moments, with what was just written;
    /// None if it is older than what is known.
    pub fn settle(
        &mut self,
        reading: u64,
        (conn, calendar): (&str, &str),
        (from, to): (i64, i64),
        mut list: Vec<Event>,
        now: i64,
    ) -> Option<Vec<Event>> {
        let newest = self.newest.entry((conn.into(), calendar.into())).or_default();
        if reading < *newest {
            return None;
        }
        *newest = reading;
        self.written.retain(|w| now - w.at < TRUSTED);
        for w in self.written.iter().filter(|w| w.conn == conn && w.calendar == calendar) {
            // The list has the change already: it can say more (a meeting link made since).
            let same = |e: &Event, w: &Event| (e.start, e.end, &e.title) == (w.start, w.end, &w.title);
            if let Some(event) = &w.event {
                if list.iter().any(|e| e.id == w.id && same(e, event)) {
                    continue;
                }
            }
            list.retain(|e| e.id != w.id);
            list.extend(w.event.iter().filter(|e| e.start < to && e.end > from).cloned());
        }
        Some(list)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CAL: (&str, &str) = ("c", "tasks");
    const SPAN: (i64, i64) = (0, 1000);

    fn event(id: &str, title: &str) -> Event {
        Event {
            id: id.into(),
            title: title.into(),
            start: 10,
            end: 20,
            ..Default::default()
        }
    }
    fn titles(list: Option<Vec<Event>>) -> Vec<String> {
        list.expect("kept").into_iter().map(|e| e.title).collect()
    }

    #[test]
    fn a_list_asked_for_before_a_change_is_not_kept() {
        let mut r = Recent::default();
        let slow = r.reading();
        r.changed(CAL.0, CAL.1);
        let fresh = r.reading();
        let both = vec![event("a", "- a"), event("b", "- b")];
        assert_eq!(titles(r.settle(fresh, CAL, SPAN, both, 0)), ["- a", "- b"]);
        assert!(r.settle(slow, CAL, SPAN, vec![event("a", "- a")], 0).is_none());
        // Another calendar did not change.
        assert!(r.settle(slow, ("c", "other"), SPAN, vec![], 0).is_some());
    }

    #[test]
    fn what_was_just_written_wins_over_a_list_without_it() {
        let mut r = Recent::default();
        r.wrote(CAL.0, CAL.1, "new", Some(event("new", "-! new")), 100);
        r.wrote(CAL.0, CAL.1, "ticked", Some(event("ticked", "+ ticked")), 100);
        r.wrote(CAL.0, CAL.1, "gone", None, 100);
        let old = || vec![event("ticked", "- ticked"), event("gone", "- gone"), event("x", "- x")];
        let n = r.reading();
        assert_eq!(
            titles(r.settle(n, CAL, SPAN, old(), 110)),
            ["- x", "-! new", "+ ticked"]
        );
        // Out of the span read, it is left out.
        let n = r.reading();
        assert_eq!(titles(r.settle(n, CAL, (500, 1000), vec![], 110)), [""; 0]);
        // Later the service is right again: it may have changed on the phone.
        let n = r.reading();
        assert_eq!(
            titles(r.settle(n, CAL, SPAN, old(), 100 + TRUSTED)),
            ["- ticked", "- gone", "- x"]
        );
    }

    #[test]
    fn a_moved_occurrence_does_not_stay_where_it_was() {
        let mut r = Recent::default();
        let at = |id: &str, start: i64, link: &str| Event {
            conn: CAL.0.into(),
            calendar: CAL.1.into(),
            start,
            end: start + 10,
            meet_url: link.into(),
            ..event(id, "Sync")
        };
        // The service gives the moved occurrence another id, and lists the old one for a while.
        r.saved(Some("occurrence"), &at("exception", 50, ""), 100);
        let n = r.reading();
        let list = r.settle(n, CAL, SPAN, vec![at("occurrence", 10, "")], 101).unwrap();
        assert_eq!(list, [at("exception", 50, "")]);
        // Once listed where it was moved, the list's own words count.
        let n = r.reading();
        let list = r.settle(n, CAL, SPAN, vec![at("exception", 50, "https://meet")], 102);
        assert_eq!(list.unwrap()[0].meet_url, "https://meet");
    }

    #[test]
    fn an_occurrence_goes_with_its_series() {
        let mut r = Recent::default();
        let one = Event {
            conn: CAL.0.into(),
            calendar: CAL.1.into(),
            series: Some("s".into()),
            ..event("o", "Sync")
        };
        r.saved(Some("o"), &one, 100);
        r.forget_series("other");
        let n = r.reading();
        assert_eq!(r.settle(n, CAL, SPAN, vec![], 101).unwrap().len(), 1);
        r.forget_series("s");
        let n = r.reading();
        assert!(r.settle(n, CAL, SPAN, vec![], 101).unwrap().is_empty());
    }

    #[test]
    fn only_the_last_change_of_a_calendar_is_the_last() {
        let mut r = Recent::default();
        let first = r.changed(CAL.0, CAL.1);
        let second = r.changed(CAL.0, CAL.1);
        r.changed("c", "other");
        assert!(!r.is_last(CAL.0, CAL.1, first) && r.is_last(CAL.0, CAL.1, second));
    }
}
