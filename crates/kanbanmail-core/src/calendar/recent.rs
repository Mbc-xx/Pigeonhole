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
}

impl Recent {
    /// A list is being asked for: what it is later shown with.
    pub fn reading(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    /// Something changed in a calendar: the lists asked for before are old.
    pub fn changed(&mut self, conn: &str, calendar: &str) {
        self.clock += 1;
        self.newest.insert((conn.into(), calendar.into()), self.clock);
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
}
