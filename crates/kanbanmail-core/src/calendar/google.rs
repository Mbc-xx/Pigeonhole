//! Google Calendar (API v3).

use super::repeat::Repeat;
use super::time::{format_date, parse_date, parse_moment};
use super::{find_meeting, meeting_kind, Api, Attendee, CalendarInfo, Change, Event, EventInput, Scope};
use anyhow::{bail, Context, Result};
use reqwest::Method;
use serde_json::{json, Value};

/// A path segment: calendar ids hold "@" and "#".
pub(crate) fn segment(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

pub(crate) fn request_id() -> String {
    let mut bytes = [0u8; 12];
    let _ = getrandom::fill(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub async fn list_calendars(api: &Api, conn: &str) -> Result<Vec<CalendarInfo>> {
    let mut out = Vec::new();
    let mut page: Option<String> = None;
    loop {
        let mut q = vec![("maxResults", "250".to_string())];
        if let Some(p) = &page {
            q.push(("pageToken", p.clone()));
        }
        let v = api.call(Method::GET, "/users/me/calendarList", &q, None, &[]).await?;
        for c in v["items"].as_array().into_iter().flatten() {
            if c["deleted"].as_bool() == Some(true) {
                continue;
            }
            out.push(calendar_of(c, conn));
        }
        match v["nextPageToken"].as_str() {
            Some(p) => page = Some(p.to_string()),
            None => break,
        }
    }
    // The main calendar first, then as Google lists them.
    out.sort_by_key(|c| !c.primary);
    Ok(out)
}

pub(crate) fn calendar_of(c: &Value, conn: &str) -> CalendarInfo {
    let role = c["accessRole"].as_str().unwrap_or("reader");
    let meet = c["conferenceProperties"]["allowedConferenceSolutionTypes"]
        .as_array()
        .is_some_and(|a| a.iter().any(|t| t == "hangoutsMeet"));
    CalendarInfo {
        conn: conn.to_string(),
        id: c["id"].as_str().unwrap_or_default().to_string(),
        name: c["summaryOverride"]
            .as_str()
            .or(c["summary"].as_str())
            .unwrap_or_default()
            .to_string(),
        color: c["backgroundColor"].as_str().unwrap_or("#4f8fd6").to_string(),
        read_only: !matches!(role, "owner" | "writer"),
        primary: c["primary"].as_bool().unwrap_or(false),
        meet: if meet { "meet".into() } else { String::new() },
        meet_provider: if meet { "hangoutsMeet".into() } else { String::new() },
    }
}

pub async fn list_events(api: &Api, conn: &str, calendar: &str, from: i64, to: i64) -> Result<Vec<Event>> {
    let path = format!("/calendars/{}/events", segment(calendar));
    let mut out = Vec::new();
    let mut page: Option<String> = None;
    loop {
        let mut q = vec![
            ("singleEvents", "true".to_string()),
            ("timeMin", super::time::format_utc(from)),
            ("timeMax", super::time::format_utc(to)),
            ("maxResults", "2500".to_string()),
        ];
        if let Some(p) = &page {
            q.push(("pageToken", p.clone()));
        }
        let v = api.call(Method::GET, &path, &q, None, &[]).await?;
        for e in v["items"].as_array().into_iter().flatten() {
            if let Some(ev) = event_of(e, conn, calendar, &api.email) {
                out.push(ev);
            }
        }
        match v["nextPageToken"].as_str() {
            Some(p) => page = Some(p.to_string()),
            None => break,
        }
    }
    Ok(out)
}

/// One event as Google gives it; cancelled ones (deleted occurrences) are skipped.
pub(crate) fn event_of(e: &Value, conn: &str, calendar: &str, me: &str) -> Option<Event> {
    let status = e["status"].as_str().unwrap_or("confirmed");
    if status == "cancelled" {
        return None;
    }
    let mut ev = Event {
        conn: conn.to_string(),
        calendar: calendar.to_string(),
        id: e["id"].as_str()?.to_string(),
        title: e["summary"].as_str().unwrap_or("(No title)").to_string(),
        location: e["location"].as_str().unwrap_or_default().to_string(),
        notes: e["description"].as_str().unwrap_or_default().to_string(),
        status: status.to_string(),
        free: e["transparency"].as_str() == Some("transparent"),
        series: e["recurringEventId"].as_str().map(String::from),
        original: e["originalStartTime"]["dateTime"]
            .as_str()
            .and_then(parse_moment)
            .or_else(|| Some(parse_date(e["originalStartTime"]["date"].as_str()?)? * 86400)),
        ical_uid: e["iCalUID"].as_str().unwrap_or_default().to_string(),
        web_link: e["htmlLink"].as_str().unwrap_or_default().to_string(),
        ..Default::default()
    };
    if let Some(d) = e["start"]["date"].as_str() {
        ev.all_day = true;
        ev.start_date = d.to_string();
        let first = parse_date(d)?;
        ev.end_date = e["end"]["date"]
            .as_str()
            .map(String::from)
            .unwrap_or_else(|| format_date(first + 1));
        ev.start = first * 86400;
        ev.end = parse_date(&ev.end_date).unwrap_or(first + 1) * 86400;
    } else {
        ev.start = parse_moment(e["start"]["dateTime"].as_str()?)?;
        ev.end = e["end"]["dateTime"]
            .as_str()
            .and_then(parse_moment)
            .unwrap_or(ev.start + 3600);
    }
    // Google's "self" means "this calendar", not "me": on a shared calendar it marks the
    // calendar itself, so it only counts on my own calendar.
    let own = calendar == "primary" || calendar.eq_ignore_ascii_case(me);
    let is_me = |flag: &Value, email: &str| (own && flag.as_bool() == Some(true)) || email.eq_ignore_ascii_case(me);
    for a in e["attendees"].as_array().into_iter().flatten() {
        let email = a["email"].as_str().unwrap_or_default().to_string();
        let mine = is_me(&a["self"], &email);
        let response = match a["responseStatus"].as_str().unwrap_or("") {
            "accepted" => "accepted",
            "declined" => "declined",
            "tentative" => "tentative",
            _ => "",
        };
        if mine {
            ev.my_response = response.to_string();
        }
        ev.attendees.push(Attendee {
            name: a["displayName"].as_str().unwrap_or_default().to_string(),
            email,
            response: response.to_string(),
            me: mine,
            organizer: a["organizer"].as_bool() == Some(true),
            optional: a["optional"].as_bool() == Some(true),
        });
    }
    ev.organizer = e["organizer"]["email"].as_str().unwrap_or_default().to_string();
    ev.organizer_name = e["organizer"]["displayName"].as_str().unwrap_or_default().to_string();
    ev.i_organize = is_me(&e["organizer"]["self"], &ev.organizer);
    ev.creator = e["creator"]["email"].as_str().unwrap_or_default().to_string();
    ev.creator_name = e["creator"]["displayName"].as_str().unwrap_or_default().to_string();
    let video = e["conferenceData"]["entryPoints"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["entryPointType"] == "video")
        .and_then(|p| p["uri"].as_str())
        .or(e["hangoutLink"].as_str());
    if let Some(url) = video {
        ev.meet_url = url.to_string();
        ev.meet_kind = meeting_kind(url).to_string();
    } else {
        (ev.meet_url, ev.meet_kind) = find_meeting(&ev.location, &ev.notes);
    }
    Some(ev)
}

/// The place, with the pasted meeting link when there is one.
pub(crate) fn place_with_link(input: &EventInput) -> String {
    let link = input.link.trim();
    let place = input.location.trim();
    if input.meet != "link" || link.is_empty() || place.contains(link) {
        place.to_string()
    } else if place.is_empty() {
        link.to_string()
    } else {
        format!("{place} {link}")
    }
}

fn when(input: &EventInput, value: &str) -> Value {
    if input.all_day {
        json!({ "date": value.get(..10).unwrap_or(value) })
    } else {
        json!({ "dateTime": value, "timeZone": input.time_zone })
    }
}

/// A start or end in a change: the other kind of time (a day, or an hour) is taken away.
fn when_changed(input: &EventInput, value: &str) -> Value {
    let mut w = when(input, value);
    for gone in if input.all_day {
        &["dateTime", "timeZone"][..]
    } else {
        &["date"]
    } {
        w[*gone] = Value::Null;
    }
    w
}

/// The body of a new event or of the changes to one.
pub(crate) fn body(input: &EventInput, creating: bool, with_times: bool) -> Value {
    let mut b = json!({
        "summary": input.title,
        "location": place_with_link(input),
    });
    if with_times {
        let at = if creating { when } else { when_changed };
        b["start"] = at(input, &input.start);
        b["end"] = at(input, &input.end);
    }
    if let Some(notes) = &input.notes {
        b["description"] = json!(notes);
    }
    if let Some(people) = &input.attendees {
        b["attendees"] = people
            .iter()
            .map(|p| json!({ "email": p.email, "displayName": p.name }))
            .collect();
    }
    if input.meet == "auto" && !input.has_meet {
        b["conferenceData"] = json!({ "createRequest": {
            "requestId": request_id(),
            "conferenceSolutionKey": { "type": "hangoutsMeet" }
        }});
    }
    if let Some(r) = input.repeat.as_ref().filter(|r| creating && !r.rule.is_empty()) {
        b["recurrence"] = r.google(input.all_day, &Value::Null);
    }
    if creating && input.task {
        b["transparency"] = json!("transparent");
        b["visibility"] = json!("private");
        b["reminders"] = json!({ "useDefault": false });
    }
    b
}

pub async fn read_event(api: &Api, calendar: &str, id: &str) -> Result<Value> {
    let path = format!("/calendars/{}/events/{}", segment(calendar), segment(id));
    api.call(Method::GET, &path, &[], None, &[])
        .await
        .context("the series could not be read")
}

/// Changes only the rule of a series, given as Google has it.
pub async fn set_rule(api: &Api, calendar: &str, series: &Value, rule: &Repeat) -> Result<()> {
    let all_day = series["start"]["date"].is_string();
    write_rule(api, calendar, series, rule.google(all_day, &series["recurrence"])).await
}

async fn write_rule(api: &Api, calendar: &str, series: &Value, lines: Value) -> Result<()> {
    let id = series["id"].as_str().context("the series is no longer there")?;
    api.call(
        Method::PATCH,
        &format!("/calendars/{}/events/{}", segment(calendar), segment(id)),
        &[("sendUpdates", "all".to_string())],
        Some(&json!({ "recurrence": lines })),
        &[],
    )
    .await
    .context("the series could not be changed")?;
    Ok(())
}

/// What belongs to one event only, and is not copied to another.
const OWN_FIELDS: [&str; 14] = [
    "kind",
    "etag",
    "id",
    "iCalUID",
    "status",
    "htmlLink",
    "created",
    "updated",
    "creator",
    "organizer",
    "sequence",
    "hangoutLink",
    "recurringEventId",
    "originalStartTime",
];

/// `changes` over an event of Google's, field by field.
fn merged(event: &Value, changes: Value) -> Value {
    let mut out = event.clone();
    if let (Some(o), Value::Object(c)) = (out.as_object_mut(), changes) {
        o.extend(c);
    }
    out
}

/// A new event comes back as the service has it (with its meeting link); a change gives `None`.
pub async fn save_event(api: &Api, cal: &CalendarInfo, change: &Change, input: &EventInput) -> Result<Option<Value>> {
    let base = format!("/calendars/{}/events", segment(&cal.id));
    let updates = [
        ("conferenceDataVersion", "1".to_string()),
        ("sendUpdates", "all".to_string()),
    ];
    let Some(id) = change.id.as_deref() else {
        let mut b = body(input, true, true);
        if let Some(uid) = &input.ical_uid {
            // An invitation added by hand: the same event as the organizer's.
            b["iCalUID"] = json!(uid);
            if let Some(o) = &input.organizer {
                b["organizer"] = json!({ "email": o.email, "displayName": o.name });
            }
            return api
                .call(Method::POST, &format!("{base}/import"), &updates[..1], Some(&b), &[])
                .await
                .context("the invitation could not be added")
                .map(Some);
        }
        return api
            .call(Method::POST, &base, &updates, Some(&b), &[])
            .await
            .context("the event could not be created")
            .map(Some);
    };
    let write = |method: Method, id: &str, b: Value| {
        let path = format!("{base}/{}", segment(id));
        let updates = &updates;
        async move {
            api.call(method, &path, updates, Some(&b), &[])
                .await
                .context("the event could not be changed")
        }
    };
    match (change.scope, change.series.as_deref()) {
        (Scope::All, Some(master)) => {
            let mut b = body(input, false, false);
            if let Some(first) = &change.first {
                b["start"] = when_changed(input, &first.start);
                b["end"] = when_changed(input, &first.end);
            }
            match &input.repeat {
                Some(r) if r.rule.is_empty() => {
                    // Only a whole write can take the rule away: the event in hand is the one left.
                    let old = read_event(api, &cal.id, master).await?;
                    let mut whole = merged(&old, body(input, true, true));
                    if let Some(o) = whole.as_object_mut() {
                        o.remove("recurrence");
                    }
                    write(Method::PUT, master, whole).await?;
                }
                Some(r) => {
                    let old = read_event(api, &cal.id, master).await?;
                    // Left out days are told by their hour: once it changes they say nothing.
                    let kept = if change.first.is_some() {
                        &Value::Null
                    } else {
                        &old["recurrence"]
                    };
                    b["recurrence"] = r.google(input.all_day, kept);
                    write(Method::PATCH, master, b).await?;
                }
                None => {
                    write(Method::PATCH, master, b).await?;
                }
            }
            Ok(None)
        }
        (Scope::Following, Some(master)) => {
            let before = change.before.as_ref().context("the series has no end to write")?;
            let old = read_event(api, &cal.id, master).await?;
            if old["organizer"].is_object() && old["organizer"]["self"].as_bool() != Some(true) {
                bail!("only the organizer can change this and the following events");
            }
            let mut new = merged(&old, body(input, true, true));
            if let Some(o) = new.as_object_mut() {
                for f in OWN_FIELDS {
                    o.remove(f);
                }
                if input.repeat.as_ref().is_some_and(|r| r.rule.is_empty()) {
                    o.remove("recurrence");
                }
            }
            set_rule(api, &cal.id, &old, before).await?;
            let mut q = updates.to_vec();
            q.push(("supportsAttachments", "true".to_string()));
            match api.call(Method::POST, &base, &q, Some(&new), &[]).await {
                Ok(v) => Ok(Some(v)),
                Err(e) => {
                    // Not split: the series goes on as it was.
                    write_rule(api, &cal.id, &old, old["recurrence"].clone())
                        .await
                        .context("the following events could not be created, and the series now ends before them")?;
                    Err(e.context("the following events could not be changed"))
                }
            }
        }
        _ => {
            let mut b = body(input, false, true);
            if let Some(r) = input.repeat.as_ref().filter(|r| !r.rule.is_empty()) {
                b["recurrence"] = r.google(input.all_day, &Value::Null);
            }
            write(Method::PATCH, id, b).await.map(Some)
        }
    }
}

pub async fn delete_event(api: &Api, calendar: &str, id: &str) -> Result<()> {
    api.call(
        Method::DELETE,
        &format!("/calendars/{}/events/{}", segment(calendar), segment(id)),
        &[("sendUpdates", "all".to_string())],
        None,
        &[],
    )
    .await
    .context("the event could not be deleted")?;
    Ok(())
}

pub async fn respond(api: &Api, calendar: &str, id: &str, response: &str) -> Result<()> {
    let path = format!("/calendars/{}/events/{}", segment(calendar), segment(id));
    let e = api.call(Method::GET, &path, &[], None, &[]).await?;
    let mut people = e["attendees"].as_array().cloned().unwrap_or_default();
    let own = calendar == "primary" || calendar.eq_ignore_ascii_case(&api.email);
    let Some(me) = people.iter_mut().find(|a| {
        (own && a["self"].as_bool() == Some(true))
            || a["email"].as_str().is_some_and(|m| m.eq_ignore_ascii_case(&api.email))
    }) else {
        bail!("you are not among the guests of this event");
    };
    me["responseStatus"] = json!(response);
    api.call(
        Method::PATCH,
        &path,
        &[("sendUpdates", "all".to_string())],
        Some(&json!({ "attendees": people })),
        &[],
    )
    .await
    .context("the answer could not be sent")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calendar::time::days_from_civil;
    use crate::calendar::Person;

    #[test]
    fn calendar_ids_become_safe_paths() {
        assert_eq!(
            segment("en.italian#holiday@group.v.calendar.google.com"),
            "en.italian%23holiday%40group.v.calendar.google.com"
        );
    }

    #[test]
    fn a_timed_event_with_meet_and_guests_is_read() {
        let e = json!({
            "id": "abc_20261210T090000Z", "status": "confirmed", "summary": "[M] Offer review",
            "start": {"dateTime": "2026-12-10T10:00:00+01:00", "timeZone": "Europe/Rome"},
            "end": {"dateTime": "2026-12-10T11:00:00+01:00"},
            "recurringEventId": "abc", "iCalUID": "abc@google.com",
            "organizer": {"email": "tom@studio.example", "displayName": "Tom"},
            "attendees": [
                {"email": "tom@studio.example", "organizer": true, "responseStatus": "accepted"},
                {"email": "jane@studio.example", "self": true, "responseStatus": "needsAction"}
            ],
            "conferenceData": {"entryPoints": [{"entryPointType": "phone", "uri": "tel:+1"}, {"entryPointType": "video", "uri": "https://meet.google.com/abc-defg-hij"}]}
        });
        let ev = event_of(&e, "c", "cal", "jane@studio.example").unwrap();
        assert_eq!(ev.start, days_from_civil(2026, 12, 10) * 86400 + 9 * 3600);
        assert_eq!(ev.end - ev.start, 3600);
        assert_eq!(
            (ev.meet_kind.as_str(), ev.meet_url.as_str()),
            ("meet", "https://meet.google.com/abc-defg-hij")
        );
        assert_eq!(ev.series.as_deref(), Some("abc"));
        assert_eq!(ev.my_response, "");
        assert!(!ev.i_organize);
        assert!(ev.attendees[1].me && ev.attendees[0].organizer);
    }

    #[test]
    fn on_a_shared_calendar_self_is_the_calendar_not_me() {
        let e = json!({
            "id": "s", "summary": "Board meeting",
            "start": {"dateTime": "2026-12-10T10:00:00Z"}, "end": {"dateTime": "2026-12-10T11:00:00Z"},
            "creator": {"email": "tom@studio.example", "displayName": "Tom"},
            "organizer": {"email": "team@group.calendar.google.com", "self": true},
            "attendees": [{"email": "team@group.calendar.google.com", "self": true}]
        });
        let shared = event_of(&e, "c", "team@group.calendar.google.com", "jane@studio.example").unwrap();
        assert!(!shared.i_organize && !shared.attendees[0].me);
        assert_eq!(
            (shared.creator.as_str(), shared.creator_name.as_str()),
            ("tom@studio.example", "Tom")
        );
        let own = event_of(&e, "c", "primary", "jane@studio.example").unwrap();
        assert!(own.i_organize && own.attendees[0].me);
    }

    #[test]
    fn all_day_and_cancelled_events() {
        let e = json!({"id": "h", "summary": "Christmas", "start": {"date": "2026-12-25"}, "end": {"date": "2026-12-26"}, "transparency": "transparent"});
        let ev = event_of(&e, "c", "cal", "me@x").unwrap();
        assert!(ev.all_day && ev.free);
        assert_eq!(
            (ev.start_date.as_str(), ev.end_date.as_str()),
            ("2026-12-25", "2026-12-26")
        );
        assert_eq!(ev.end - ev.start, 86400);
        assert!(event_of(&json!({"id": "x", "status": "cancelled"}), "c", "cal", "me@x").is_none());
    }

    #[test]
    fn a_new_event_asks_for_meet_and_repeats() {
        let input = EventInput {
            title: "Kick-off".into(),
            start: "2026-12-14T10:00:00".into(),
            end: "2026-12-14T11:00:00".into(),
            time_zone: "Europe/Rome".into(),
            location: "Room 4".into(),
            notes: Some("Agenda".into()),
            attendees: Some(vec![Person {
                name: "Elena".into(),
                email: "elena@acme.example".into(),
            }]),
            meet: "auto".into(),
            repeat: Some(Repeat {
                rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR".into(),
                until: String::new(),
            }),
            ..Default::default()
        };
        let b = body(&input, true, true);
        assert_eq!(
            b["start"],
            json!({"dateTime": "2026-12-14T10:00:00", "timeZone": "Europe/Rome"})
        );
        assert_eq!(
            b["conferenceData"]["createRequest"]["conferenceSolutionKey"]["type"],
            "hangoutsMeet"
        );
        assert_eq!(b["recurrence"][0], "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR");
        assert_eq!(b["attendees"][0]["email"], "elena@acme.example");
        // Changing it: no second meeting, no guests or notes sent when untouched.
        let change = EventInput {
            has_meet: true,
            notes: None,
            attendees: None,
            ..input
        };
        let b = body(&change, false, true);
        assert!(b.get("conferenceData").is_none() && b.get("attendees").is_none() && b.get("description").is_none());
        assert!(b.get("recurrence").is_none());
    }

    #[test]
    fn a_new_task_is_free_private_and_silent() {
        let input = EventInput {
            title: "- Call the printer".into(),
            all_day: true,
            start: "2026-12-16".into(),
            end: "2026-12-17".into(),
            task: true,
            ..Default::default()
        };
        let b = body(&input, true, true);
        assert_eq!(
            (b["transparency"].as_str(), b["visibility"].as_str()),
            (Some("transparent"), Some("private"))
        );
        assert_eq!(b["reminders"]["useDefault"], false);
        // A change says nothing of it: what was chosen in the calendar's own page stays.
        let b = body(&input, false, true);
        assert!(b.get("transparency").is_none() && b.get("visibility").is_none() && b.get("reminders").is_none());
    }

    #[test]
    fn a_pasted_link_goes_with_the_place() {
        let mut input = EventInput {
            meet: "link".into(),
            link: "https://zoom.us/j/1".into(),
            ..Default::default()
        };
        assert_eq!(place_with_link(&input), "https://zoom.us/j/1");
        input.location = "Room 4".into();
        assert_eq!(place_with_link(&input), "Room 4 https://zoom.us/j/1");
        input.meet = "none".into();
        assert_eq!(place_with_link(&input), "Room 4");
    }

    #[test]
    fn an_event_can_become_all_day_and_back() {
        let mut input = EventInput {
            start: "2026-12-16T09:00:00".into(),
            end: "2026-12-16T10:00:00".into(),
            time_zone: "Europe/Rome".into(),
            ..Default::default()
        };
        assert_eq!(body(&input, false, true)["start"]["date"], Value::Null);
        assert!(body(&input, false, true)["start"]
            .as_object()
            .unwrap()
            .contains_key("date"));
        input.all_day = true;
        assert_eq!(
            body(&input, false, true)["start"],
            json!({"date": "2026-12-16", "dateTime": null, "timeZone": null})
        );
        assert_eq!(body(&input, true, true)["start"], json!({"date": "2026-12-16"}));
    }

    #[test]
    fn calendars_say_what_can_be_done() {
        let c = calendar_of(
            &json!({"id": "x@group", "summary": "Studio", "accessRole": "reader", "backgroundColor": "#d4558a",
                    "conferenceProperties": {"allowedConferenceSolutionTypes": ["hangoutsMeet"]}}),
            "c",
        );
        assert!(c.read_only && !c.primary);
        assert_eq!((c.color.as_str(), c.meet.as_str()), ("#d4558a", "meet"));
    }
}
