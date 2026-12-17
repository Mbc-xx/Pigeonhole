//! Microsoft 365 and Outlook.com calendars (Microsoft Graph).

use super::google::{place_with_link, segment};
use super::repeat::Repeat;
use super::time::{format_date, parse_moment};
use super::{find_meeting, meeting_kind, Api, Attendee, CalendarInfo, Change, Event, EventInput, Scope};
use anyhow::{bail, Context, Result};
use reqwest::Method;
use serde_json::{json, Value};

/// Times in UTC and descriptions as plain text.
const PREFER: &str = "outlook.timezone=\"UTC\", outlook.body-content-type=\"text\"";

/// Graph pages with a full address to the next page.
async fn pages(api: &Api, path: &str, query: &[(&str, String)], prefer: bool) -> Result<Vec<Value>> {
    let headers: &[(&str, &str)] = if prefer { &[("Prefer", PREFER)] } else { &[] };
    let mut out = Vec::new();
    let mut v = api.call(Method::GET, path, query, None, headers).await?;
    loop {
        out.extend(v["value"].as_array().cloned().unwrap_or_default());
        let Some(next) = v["@odata.nextLink"].as_str().map(String::from) else {
            break;
        };
        v = api.call(Method::GET, &next, &[], None, headers).await?;
    }
    Ok(out)
}

/// Outlook's named colors, for calendars without their own.
fn named_color(name: &str) -> &'static str {
    match name {
        "lightBlue" => "#4f8fd6",
        "lightGreen" => "#43a07a",
        "lightOrange" => "#d08a2c",
        "lightGray" => "#8a8f98",
        "lightYellow" => "#c9a227",
        "lightTeal" => "#3e9bb0",
        "lightPink" => "#c45f9b",
        "lightBrown" => "#a0785a",
        "lightRed" => "#d0574f",
        _ => "#3b7be0",
    }
}

pub async fn list_calendars(api: &Api, conn: &str) -> Result<Vec<CalendarInfo>> {
    let q = [
        ("$top", "200".to_string()),
        (
            "$select",
            "id,name,hexColor,color,canEdit,isDefaultCalendar,defaultOnlineMeetingProvider,allowedOnlineMeetingProviders".to_string(),
        ),
    ];
    let mut out: Vec<CalendarInfo> = pages(api, "/me/calendars", &q, false)
        .await?
        .iter()
        .map(|c| calendar_of(c, conn))
        .collect();
    out.sort_by_key(|c| !c.primary);
    Ok(out)
}

pub(crate) fn calendar_of(c: &Value, conn: &str) -> CalendarInfo {
    let provider = c["defaultOnlineMeetingProvider"].as_str().unwrap_or("unknown");
    let allowed = c["allowedOnlineMeetingProviders"]
        .as_array()
        .is_some_and(|a| a.iter().any(|p| p.as_str() == Some(provider)));
    let meet = provider != "unknown" && allowed;
    let hex = c["hexColor"].as_str().unwrap_or("");
    CalendarInfo {
        conn: conn.to_string(),
        id: c["id"].as_str().unwrap_or_default().to_string(),
        name: c["name"].as_str().unwrap_or_default().to_string(),
        color: if hex.is_empty() {
            named_color(c["color"].as_str().unwrap_or("auto")).to_string()
        } else {
            hex.to_string()
        },
        read_only: c["canEdit"].as_bool() == Some(false),
        primary: c["isDefaultCalendar"].as_bool() == Some(true),
        meet: if meet { "teams".into() } else { String::new() },
        meet_provider: if meet { provider.to_string() } else { String::new() },
    }
}

pub async fn list_events(api: &Api, conn: &str, calendar: &str, from: i64, to: i64) -> Result<Vec<Event>> {
    let q = [
        ("startDateTime", super::time::format_utc(from)),
        ("endDateTime", super::time::format_utc(to)),
        ("$top", "250".to_string()),
        (
            "$select",
            "id,subject,body,start,end,isAllDay,location,attendees,organizer,isOrganizer,onlineMeeting,onlineMeetingUrl,seriesMasterId,originalStart,iCalUId,showAs,isCancelled,responseStatus,webLink".to_string(),
        ),
    ];
    let path = format!("/me/calendars/{}/calendarView", segment(calendar));
    Ok(pages(api, &path, &q, true)
        .await?
        .iter()
        .filter_map(|e| event_of(e, conn, calendar, &api.email))
        .collect())
}

fn response(r: &str) -> &'static str {
    match r {
        "accepted" | "organizer" => "accepted",
        "tentativelyAccepted" => "tentative",
        "declined" => "declined",
        _ => "",
    }
}

/// One event as Graph gives it (times in UTC); cancelled ones are skipped.
pub(crate) fn event_of(e: &Value, conn: &str, calendar: &str, me: &str) -> Option<Event> {
    if e["isCancelled"].as_bool() == Some(true) {
        return None;
    }
    let mut ev = Event {
        conn: conn.to_string(),
        calendar: calendar.to_string(),
        id: e["id"].as_str()?.to_string(),
        title: e["subject"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("(No title)")
            .to_string(),
        location: e["location"]["displayName"].as_str().unwrap_or_default().to_string(),
        notes: e["body"]["content"].as_str().unwrap_or_default().trim().to_string(),
        status: if e["showAs"] == "tentative" {
            "tentative"
        } else {
            "confirmed"
        }
        .into(),
        free: e["showAs"] == "free",
        series: e["seriesMasterId"].as_str().map(String::from),
        original: e["originalStart"].as_str().and_then(parse_moment),
        ical_uid: e["iCalUId"].as_str().unwrap_or_default().to_string(),
        web_link: e["webLink"].as_str().unwrap_or_default().to_string(),
        i_organize: e["isOrganizer"].as_bool() == Some(true),
        ..Default::default()
    };
    let start = parse_moment(e["start"]["dateTime"].as_str()?)?;
    let end = e["end"]["dateTime"]
        .as_str()
        .and_then(parse_moment)
        .unwrap_or(start + 3600);
    if e["isAllDay"].as_bool() == Some(true) {
        // Midnight on the event's own clock: the nearest midnight in UTC is its day.
        let (a, b) = ((start + 43200).div_euclid(86400), (end + 43200).div_euclid(86400));
        ev.all_day = true;
        ev.start_date = format_date(a);
        ev.end_date = format_date(b.max(a + 1));
        ev.start = a * 86400;
        ev.end = b.max(a + 1) * 86400;
    } else {
        ev.start = start;
        ev.end = end;
    }
    ev.organizer = e["organizer"]["emailAddress"]["address"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    ev.organizer_name = e["organizer"]["emailAddress"]["name"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    if !ev.i_organize {
        ev.my_response = response(e["responseStatus"]["response"].as_str().unwrap_or("")).to_string();
    }
    for a in e["attendees"].as_array().into_iter().flatten() {
        let email = a["emailAddress"]["address"].as_str().unwrap_or_default().to_string();
        if a["type"] == "resource" {
            continue;
        }
        let mine = email.eq_ignore_ascii_case(me);
        ev.attendees.push(Attendee {
            name: a["emailAddress"]["name"].as_str().unwrap_or_default().to_string(),
            organizer: email.eq_ignore_ascii_case(&ev.organizer),
            response: response(a["status"]["response"].as_str().unwrap_or("")).to_string(),
            me: mine,
            optional: a["type"] == "optional",
            email,
        });
    }
    let join = e["onlineMeeting"]["joinUrl"]
        .as_str()
        .or(e["onlineMeetingUrl"].as_str())
        .filter(|u| !u.is_empty());
    if let Some(url) = join {
        ev.meet_url = url.to_string();
        ev.meet_kind = meeting_kind(url).to_string();
    } else {
        (ev.meet_url, ev.meet_kind) = find_meeting(&ev.location, &ev.notes);
    }
    Some(ev)
}

fn when(input: &EventInput, value: &str) -> Value {
    let v = if input.all_day && value.len() == 10 {
        format!("{value}T00:00:00")
    } else {
        value.to_string()
    };
    json!({ "dateTime": v, "timeZone": input.time_zone })
}

pub(crate) fn body(input: &EventInput, cal: &CalendarInfo, with_times: bool) -> Value {
    // A place is short for Microsoft: a long link goes in the notes of a new event.
    let place = place_with_link(input);
    let link_in_notes = place.chars().count() > 255 && input.notes.is_some();
    let place = if link_in_notes { input.location.trim() } else { &place };
    let mut b = json!({
        "subject": input.title,
        "location": { "displayName": place },
    });
    if with_times {
        b["isAllDay"] = json!(input.all_day);
        b["start"] = when(input, &input.start);
        b["end"] = when(input, &input.end);
    }
    if let Some(notes) = &input.notes {
        let notes = match input.link.trim() {
            link if link_in_notes && !notes.contains(link) => format!("{link}\n\n{notes}"),
            _ => notes.clone(),
        };
        b["body"] = json!({ "contentType": "text", "content": notes });
    }
    if let Some(people) = &input.attendees {
        b["attendees"] = people
            .iter()
            .map(|p| json!({ "emailAddress": { "address": p.email, "name": p.name }, "type": "required" }))
            .collect();
    }
    if input.meet == "auto" && !input.has_meet && !cal.meet_provider.is_empty() {
        b["isOnlineMeeting"] = json!(true);
        b["onlineMeetingProvider"] = json!(cal.meet_provider);
    }
    b
}

/// A small task takes no time, only its owner reads it and nothing rings.
fn as_task(b: &mut Value) {
    b["showAs"] = json!("free");
    b["sensitivity"] = json!("private");
    b["isReminderOn"] = json!(false);
}

/// The rule in Microsoft's form, or why it cannot be written.
fn recurrence(r: &Repeat, start: &str) -> Result<Value> {
    if r.rule.is_empty() {
        return Ok(Value::Null);
    }
    r.graph(start).context("Microsoft cannot repeat an event this way")
}

/// An event with its rule; times in UTC, the description as text.
pub async fn read_event(api: &Api, id: &str) -> Result<Value> {
    api.call(
        Method::GET,
        &format!("/me/events/{}", segment(id)),
        &[],
        None,
        &[("Prefer", PREFER)],
    )
    .await
    .context("the series could not be read")
}

/// An event as a write answered it. Microsoft can give its times on the event's own
/// clock there, whatever was asked for, and taken as UTC they would be hours off: then it
/// is read again in UTC. None if it cannot be: better unknown than at another time.
async fn in_utc(api: &Api, event: Value) -> Option<Value> {
    let utc = |e: &Value| {
        ["start", "end"]
            .iter()
            .all(|k| matches!(e[k]["timeZone"].as_str(), None | Some("UTC")))
    };
    if utc(&event) {
        return Some(event);
    }
    read_event(api, event["id"].as_str()?).await.ok().filter(utc)
}

/// Changes only the rule of a series, given as Microsoft has it.
pub async fn set_rule(api: &Api, series: &Value, rule: &Repeat) -> Result<()> {
    let start = series["recurrence"]["range"]["startDate"].as_str().unwrap_or_default();
    write_rule(api, series, recurrence(rule, start)?).await
}

async fn write_rule(api: &Api, series: &Value, recurrence: Value) -> Result<()> {
    let id = series["id"].as_str().context("the series is no longer there")?;
    api.call(
        Method::PATCH,
        &format!("/me/events/{}", segment(id)),
        &[],
        Some(&json!({ "recurrence": recurrence })),
        &[],
    )
    .await
    .context("the series could not be changed")?;
    Ok(())
}

/// What a new series takes from the one it goes on from.
const KEPT_FIELDS: [&str; 13] = [
    "body",
    "categories",
    "importance",
    "sensitivity",
    "showAs",
    "isReminderOn",
    "reminderMinutesBeforeStart",
    "responseRequested",
    "allowNewTimeProposals",
    "hideAttendees",
    "isOnlineMeeting",
    "onlineMeetingProvider",
    "location",
];

fn going_on(old: &Value) -> Value {
    let mut b = json!({});
    for f in KEPT_FIELDS {
        if !old[f].is_null() {
            b[f] = old[f].clone();
        }
    }
    if old["isOnlineMeeting"].as_bool() == Some(true) {
        // The joining details below the line are the old meeting's: the new one writes its own.
        let text = old["body"]["content"].as_str().unwrap_or_default();
        let notes = text.split("____________________").next().unwrap_or_default().trim();
        b["body"] = json!({ "contentType": "text", "content": notes });
    } else if let Some(o) = b.as_object_mut() {
        o.remove("isOnlineMeeting");
        o.remove("onlineMeetingProvider");
    }
    b["attendees"] = old["attendees"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| json!({ "emailAddress": a["emailAddress"], "type": a["type"] }))
        .collect();
    b
}

/// A new event comes back as the service has it (times in UTC); a change gives `None`.
pub async fn save_event(api: &Api, cal: &CalendarInfo, change: &Change, input: &EventInput) -> Result<Option<Value>> {
    let create = |b: Value| async move {
        let path = format!("/me/calendars/{}/events", segment(&cal.id));
        api.call(Method::POST, &path, &[], Some(&b), &[("Prefer", PREFER)])
            .await
    };
    // The rule, for an event that starts then.
    let repeat = |start: &str| input.repeat.as_ref().map(|r| recurrence(r, start)).transpose();
    let Some(id) = change.id.as_deref() else {
        let mut b = body(input, cal, true);
        if let Some(r) = repeat(&input.start)?.filter(|r| !r.is_null()) {
            b["recurrence"] = r;
        }
        if input.task {
            as_task(&mut b);
        }
        let made = create(b).await.context("the event could not be created")?;
        return Ok(in_utc(api, made).await);
    };
    let (target, b) = match (change.scope, change.series.as_deref()) {
        (Scope::Following, Some(master)) => {
            let before = change.before.as_ref().context("the series has no end to write")?;
            let old = read_event(api, master).await?;
            if old["isOrganizer"].as_bool() == Some(false) {
                bail!("only the organizer can change this and the following events");
            }
            let mut new = going_on(&old);
            if let (Some(o), Value::Object(c)) = (new.as_object_mut(), body(input, cal, true)) {
                o.extend(c);
            }
            if let Some(r) = repeat(&input.start)?.filter(|r| !r.is_null()) {
                new["recurrence"] = r;
            }
            set_rule(api, &old, before).await?;
            return match create(new).await {
                Ok(v) => Ok(Some(v)),
                Err(e) => {
                    // Not split: the series goes on as it was.
                    write_rule(api, &old, old["recurrence"].clone())
                        .await
                        .context("the following events could not be created, and the series now ends before them")?;
                    Err(e.context("the following events could not be changed"))
                }
            };
        }
        (Scope::All, Some(master)) => {
            let stops = input.repeat.as_ref().is_some_and(|r| r.rule.is_empty());
            // A series that stops repeating leaves the event in hand.
            let mut b = body(input, cal, stops);
            let mut start = input.start.clone();
            if let Some(first) = change.first.as_ref().filter(|_| !stops) {
                b["isAllDay"] = json!(input.all_day);
                b["start"] = when(input, &first.start);
                b["end"] = when(input, &first.end);
                start = first.start.clone();
            }
            if let Some(r) = repeat(&start)? {
                b["recurrence"] = r;
            }
            (master, b)
        }
        _ => {
            let mut b = body(input, cal, true);
            if let Some(r) = repeat(&input.start)?.filter(|r| !r.is_null()) {
                b["recurrence"] = r;
            }
            (id, b)
        }
    };
    let path = format!("/me/events/{}", segment(target));
    let changed = api
        .call(Method::PATCH, &path, &[], Some(&b), &[("Prefer", PREFER)])
        .await
        .context("the event could not be changed")?;
    if target != id {
        return Ok(None);
    }
    Ok(in_utc(api, changed).await)
}

pub async fn delete_event(api: &Api, id: &str) -> Result<()> {
    api.call(Method::DELETE, &format!("/me/events/{}", segment(id)), &[], None, &[])
        .await
        .context("the event could not be deleted")?;
    Ok(())
}

pub async fn respond(api: &Api, id: &str, response: &str) -> Result<()> {
    let action = match response {
        "accepted" => "accept",
        "tentative" => "tentativelyAccept",
        _ => "decline",
    };
    api.call(
        Method::POST,
        &format!("/me/events/{}/{action}", segment(id)),
        &[],
        Some(&json!({ "sendResponse": true })),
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

    #[test]
    fn a_teams_meeting_i_am_invited_to_is_read() {
        let e = json!({
            "id": "AAMk1", "subject": "Budget review", "isAllDay": false, "showAs": "busy",
            "start": {"dateTime": "2026-12-10T09:00:00.0000000", "timeZone": "UTC"},
            "end": {"dateTime": "2026-12-10T10:00:00.0000000", "timeZone": "UTC"},
            "location": {"displayName": "Room 2"}, "body": {"contentType": "text", "content": " Q1 numbers "},
            "organizer": {"emailAddress": {"name": "Tom", "address": "tom@northwind.example"}},
            "isOrganizer": false, "responseStatus": {"response": "tentativelyAccepted"},
            "attendees": [
                {"type": "required", "status": {"response": "accepted"}, "emailAddress": {"name": "Tom", "address": "tom@northwind.example"}},
                {"type": "optional", "status": {"response": "none"}, "emailAddress": {"name": "Jane", "address": "Jane@Northwind.example"}},
                {"type": "resource", "emailAddress": {"name": "Room 2", "address": "room2@northwind.example"}}
            ],
            "onlineMeeting": {"joinUrl": "https://teams.microsoft.com/l/meetup-join/xyz"},
            "seriesMasterId": "AAMkS", "iCalUId": "040000008200E0"
        });
        let ev = event_of(&e, "c", "cal", "jane@northwind.example").unwrap();
        assert_eq!(ev.start, days_from_civil(2026, 12, 10) * 86400 + 9 * 3600);
        assert_eq!((ev.meet_kind.as_str(), ev.my_response.as_str()), ("teams", "tentative"));
        assert_eq!(ev.attendees.len(), 2, "rooms are not people");
        assert!(ev.attendees[1].me && ev.attendees[1].optional && ev.attendees[0].organizer);
        assert_eq!(ev.notes, "Q1 numbers");
        assert_eq!(ev.series.as_deref(), Some("AAMkS"));
    }

    #[test]
    fn all_day_events_keep_their_day_whatever_the_clock() {
        // Midnight in Rome is 23:00 UTC of the day before.
        let e = json!({"id": "x", "subject": "Holiday", "isAllDay": true,
            "start": {"dateTime": "2026-12-24T23:00:00.0000000"}, "end": {"dateTime": "2026-12-25T23:00:00.0000000"}});
        let ev = event_of(&e, "c", "cal", "me@x").unwrap();
        assert_eq!(
            (ev.start_date.as_str(), ev.end_date.as_str()),
            ("2026-12-25", "2026-12-26")
        );
        assert!(event_of(&json!({"id": "y", "isCancelled": true}), "c", "cal", "me@x").is_none());
    }

    #[test]
    fn a_new_event_can_have_a_teams_meeting() {
        let cal = calendar_of(
            &json!({"id": "cal", "name": "Calendar", "canEdit": true, "isDefaultCalendar": true, "hexColor": "",
                    "color": "lightTeal", "defaultOnlineMeetingProvider": "teamsForBusiness",
                    "allowedOnlineMeetingProviders": ["teamsForBusiness"]}),
            "c",
        );
        assert_eq!((cal.meet.as_str(), cal.color.as_str()), ("teams", "#3e9bb0"));
        let input = EventInput {
            title: "Sync".into(),
            start: "2026-12-10T09:30:00".into(),
            end: "2026-12-10T10:00:00".into(),
            time_zone: "Europe/Rome".into(),
            meet: "auto".into(),
            ..Default::default()
        };
        let b = body(&input, &cal, true);
        assert_eq!(b["onlineMeetingProvider"], "teamsForBusiness");
        assert_eq!(
            b["start"],
            json!({"dateTime": "2026-12-10T09:30:00", "timeZone": "Europe/Rome"})
        );
        let all_day = EventInput {
            all_day: true,
            start: "2026-12-10".into(),
            end: "2026-12-11".into(),
            ..input
        };
        let mut b = body(&all_day, &cal, true);
        assert_eq!(b["end"]["dateTime"], "2026-12-11T00:00:00");
        assert!(b.get("showAs").is_none());
        as_task(&mut b);
        assert_eq!(
            (b["showAs"].as_str(), b["isReminderOn"].as_bool()),
            (Some("free"), Some(false))
        );
        assert_eq!(b["sensitivity"], "private");
    }
}
