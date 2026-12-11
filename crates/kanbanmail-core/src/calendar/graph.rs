//! Microsoft 365 and Outlook.com calendars (Microsoft Graph).

use super::google::{place_with_link, segment};
use super::time::{format_date, parse_moment, shift_wall_clock, weekday};
use super::{find_meeting, meeting_kind, Api, Attendee, CalendarInfo, Change, Event, EventInput, Scope};
use anyhow::{Context, Result};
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
            "id,subject,body,start,end,isAllDay,location,attendees,organizer,isOrganizer,onlineMeeting,onlineMeetingUrl,seriesMasterId,iCalUId,showAs,isCancelled,responseStatus,webLink".to_string(),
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

const DAYS: [&str; 7] = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];

fn recurrence(repeat: &str, start: &str) -> Option<Value> {
    let date = start.get(..10)?;
    let days = super::time::parse_date(date)?;
    let pattern = match repeat {
        "weekly" => json!({ "type": "weekly", "interval": 1, "daysOfWeek": [DAYS[weekday(days) as usize - 1]] }),
        "weekdays" => json!({ "type": "weekly", "interval": 1, "daysOfWeek": &DAYS[..5] }),
        "monthly" => {
            json!({ "type": "absoluteMonthly", "interval": 1, "dayOfMonth": date[8..10].parse::<u32>().ok()? })
        }
        _ => return None,
    };
    Some(json!({ "pattern": pattern, "range": { "type": "noEnd", "startDate": date } }))
}

fn when(input: &EventInput, value: &str) -> Value {
    let v = if input.all_day && value.len() == 10 {
        format!("{value}T00:00:00")
    } else {
        value.to_string()
    };
    json!({ "dateTime": v, "timeZone": input.time_zone })
}

pub(crate) fn body(input: &EventInput, cal: &CalendarInfo, creating: bool, with_times: bool) -> Value {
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
    if creating {
        if let Some(r) = recurrence(&input.repeat, &input.start) {
            b["recurrence"] = r;
        }
    }
    b
}

/// A new event comes back as the service has it (times in UTC); a change gives `None`.
pub async fn save_event(api: &Api, cal: &CalendarInfo, change: &Change, input: &EventInput) -> Result<Option<Value>> {
    let (id, series, scope, shift) = (
        change.id.as_deref(),
        change.series.as_deref(),
        change.scope,
        change.shift,
    );
    let Some(id) = id else {
        let b = body(input, cal, true, true);
        return api
            .call(
                Method::POST,
                &format!("/me/calendars/{}/events", segment(&cal.id)),
                &[],
                Some(&b),
                &[("Prefer", PREFER)],
            )
            .await
            .context("the event could not be created")
            .map(Some);
    };
    let (target, with_times) = match (scope, series) {
        (Scope::All, Some(master)) => (master.to_string(), false),
        _ => (id.to_string(), true),
    };
    let path = format!("/me/events/{}", segment(&target));
    let mut b = body(input, cal, false, with_times);
    if !with_times {
        if let Some((ds, de)) = shift.filter(|s| *s != (0, 0)) {
            // The series' first event, on its own clock (no UTC preference here).
            let m = api
                .call(Method::GET, &path, &[("$select", "start,end".to_string())], None, &[])
                .await?;
            for (k, by) in [("start", ds), ("end", de)] {
                let wall = m[k]["dateTime"].as_str().context("unreadable time")?;
                b[k] = json!({
                    "dateTime": shift_wall_clock(wall, by).context("unreadable time")?,
                    "timeZone": m[k]["timeZone"].as_str().unwrap_or(&input.time_zone),
                });
            }
        }
    }
    api.call(Method::PATCH, &path, &[], Some(&b), &[])
        .await
        .context("the event could not be changed")?;
    Ok(None)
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
    fn a_new_teams_event_repeats_on_its_weekday() {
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
            repeat: "weekly".into(),
            ..Default::default()
        };
        let b = body(&input, &cal, true, true);
        assert_eq!(b["onlineMeetingProvider"], "teamsForBusiness");
        assert_eq!(b["recurrence"]["pattern"]["daysOfWeek"], json!(["thursday"]));
        assert_eq!(b["recurrence"]["range"]["startDate"], "2026-12-10");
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
        assert_eq!(
            body(&all_day, &cal, false, true)["end"]["dateTime"],
            "2026-12-11T00:00:00"
        );
    }
}
