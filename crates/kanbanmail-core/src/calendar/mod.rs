//! Calendars of Google and Microsoft 365, side by side.
//!
//! Each event stays in the calendar it comes from: nothing is copied from one
//! service to the other. Pigeonhole reads and writes every calendar through its
//! own service (Google Calendar API, Microsoft Graph), so the phone and the
//! services' own pages stay in step by themselves.
//!
//! A calendar connection is its own sign-in, apart from the mailboxes: a Gmail box
//! read with an app password can still show its calendar, and the mail sign-in
//! keeps asking for mail only. Its refresh token lives in the keychain.
//!
//! What is read is kept in a local copy (one SQLite file), so the calendar opens at
//! once and can be read without a connection; changes need the connection.

pub mod google;
pub mod graph;
#[cfg(test)]
mod random_tests;
pub mod recent;
pub mod repeat;
pub mod time;

use crate::account::Provider;
use anyhow::{anyhow, bail, Context, Result};
use rusqlite::{params, Connection as Db, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

// ---------- what the services give ----------

/// One calendar of a connection.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CalendarInfo {
    /// The connection it belongs to ([`Connection::key`]).
    pub conn: String,
    /// The service's id of the calendar.
    pub id: String,
    pub name: String,
    /// "#rrggbb", as the service shows it.
    pub color: String,
    pub read_only: bool,
    /// The main calendar of the connection: new events go here unless chosen otherwise.
    pub primary: bool,
    /// The video meeting the service can add: "teams", "meet" or "" (none).
    pub meet: String,
    /// The service's own value for that meeting (Graph: "teamsForBusiness"…).
    #[serde(default)]
    pub meet_provider: String,
}

/// Someone invited to an event.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Attendee {
    pub name: String,
    pub email: String,
    /// "accepted", "declined", "tentative" or "" (no answer yet).
    pub response: String,
    /// The signed-in user.
    pub me: bool,
    pub organizer: bool,
    pub optional: bool,
}

/// An event as both services are shown: one occurrence of a repeating event is an
/// event of its own, with the id of its series.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Event {
    pub conn: String,
    pub calendar: String,
    pub id: String,
    pub title: String,
    pub location: String,
    pub notes: String,
    /// Seconds since 1970 (UTC). For all-day events, the start of the first day in UTC.
    pub start: i64,
    pub end: i64,
    pub all_day: bool,
    /// For all-day events: the first day and the day after the last ("2026-12-10").
    #[serde(default)]
    pub start_date: String,
    #[serde(default)]
    pub end_date: String,
    /// "confirmed", "tentative" or "cancelled".
    pub status: String,
    /// Shown as free: it does not take the time.
    pub free: bool,
    /// The video meeting to join, if any.
    pub meet_url: String,
    /// "teams", "meet", "zoom", "webex" or "link".
    pub meet_kind: String,
    pub attendees: Vec<Attendee>,
    pub organizer: String,
    pub organizer_name: String,
    pub i_organize: bool,
    /// Who wrote it, which on a shared calendar is not its organizer (the calendar is).
    /// Only Google tells; empty otherwise.
    #[serde(default)]
    pub creator: String,
    #[serde(default)]
    pub creator_name: String,
    /// My answer when I am invited: "accepted", "declined", "tentative" or "".
    pub my_response: String,
    /// The repeating event this one belongs to.
    pub series: Option<String>,
    /// When its series had it, before it was moved alone (seconds since 1970).
    #[serde(default)]
    pub original: Option<i64>,
    /// The id the event carries in invitations (iCalendar UID).
    pub ical_uid: String,
    /// The event on the service's own page.
    pub web_link: String,
}

/// Who an event is with, when writing it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Person {
    #[serde(default)]
    pub name: String,
    pub email: String,
}

/// A new event or the changes to one, as the editor gives them. Times are the wall
/// clock of `time_zone`, so that repeating events keep their hour across summer time.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct EventInput {
    pub title: String,
    #[serde(default)]
    pub all_day: bool,
    /// "2026-12-10T09:00:00", or "2026-12-10" for all-day events.
    pub start: String,
    /// The end; for all-day events the day after the last.
    pub end: String,
    /// IANA name, e.g. "Europe/Rome".
    pub time_zone: String,
    #[serde(default)]
    pub location: String,
    /// The description: None leaves it as it is (Teams keeps its joining details there).
    #[serde(default)]
    pub notes: Option<String>,
    /// The guests: None leaves them as they are, so nobody gets an update for nothing.
    #[serde(default)]
    pub attendees: Option<Vec<Person>>,
    /// "none", "auto" (the service's own meeting) or "link" (the one in `link`).
    #[serde(default)]
    pub meet: String,
    #[serde(default)]
    pub link: String,
    /// How it repeats: None leaves it as it is.
    #[serde(default)]
    pub repeat: Option<repeat::Repeat>,
    /// Adding an invitation: its UID and organizer, to stay the same event.
    #[serde(default)]
    pub ical_uid: Option<String>,
    #[serde(default)]
    pub organizer: Option<Person>,
    /// Whether the event already has a meeting of the service (none is created again).
    #[serde(default)]
    pub has_meet: bool,
    /// A new small task: it takes no time, only its owner reads it and nothing rings.
    #[serde(default)]
    pub task: bool,
}

/// Which events a change of a repeating event touches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    #[default]
    One,
    /// This one and those after it: the series ends before, and a new one starts here.
    Following,
    All,
}

// ---------- connections and settings ----------

/// A signed-in calendar account.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Connection {
    pub provider: Provider,
    pub email: String,
}

impl Connection {
    /// Its name in the keychain, the local copy and the settings.
    pub fn key(&self) -> String {
        let p = match self.provider {
            Provider::Microsoft => "microsoft",
            _ => "google",
        };
        format!("calendar:{p}:{}", self.email.trim().to_lowercase())
    }

    pub fn service(&self) -> &'static str {
        match self.provider {
            Provider::Microsoft => "Microsoft 365",
            _ => "Google",
        }
    }
}

/// Which events of a shared calendar are mine, by their title.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Rule {
    /// The letter typed by the user (the patterns are written from it).
    pub letter: String,
    /// Regular expression of the titles of my events (JavaScript syntax, case kept).
    pub mine: String,
    /// Regular expression of the titles where I may be needed.
    #[serde(default)]
    pub maybe: String,
    /// Also mine when I am among the guests.
    #[serde(default = "yes")]
    pub invited: bool,
    /// The others' events: "hide" or "fade".
    #[serde(default = "hide")]
    pub others: String,
}

fn yes() -> bool {
    true
}
fn hide() -> String {
    "hide".into()
}

/// The user's choices for one calendar.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct CalendarPref {
    #[serde(default)]
    pub hidden: bool,
    /// A color of the user's, instead of the service's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<Rule>,
    /// Left out of "when you are free".
    #[serde(default)]
    pub not_busy: bool,
}

/// `calendar.toml`, in the main configuration folder (it serves every mailbox).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CalendarSettings {
    #[serde(default)]
    pub connections: Vec<Connection>,
    /// By "<connection key>|<calendar id>".
    #[serde(default)]
    pub calendars: BTreeMap<String, CalendarPref>,
    /// Where new events go ("<connection key>|<calendar id>").
    #[serde(default)]
    pub default_calendar: String,
    /// The one calendar whose all-day events can be small tasks (same form); empty = no tasks.
    #[serde(default)]
    pub tasks_calendar: String,
    /// The day ("2026-12-14") each task moved since was first planned for, by event id.
    #[serde(default)]
    pub task_days: BTreeMap<String, String>,
    /// The column with every task, beside the calendar, is closed.
    #[serde(default)]
    pub hide_task_list: bool,
    /// The day and the week show someone else's events in a lane at the right.
    #[serde(default)]
    pub others_lane: bool,
    /// The days off are left out of the views.
    #[serde(default)]
    pub hide_weekends: bool,
    /// Working hours, "09:00" and "18:00".
    #[serde(default = "work_from")]
    pub work_from: String,
    #[serde(default = "work_to")]
    pub work_to: String,
    /// Days of work, 1 = Monday … 7 = Sunday.
    #[serde(default = "work_days")]
    pub work_days: Vec<u8>,
    /// Minutes before my events for a notification; 0 = none.
    #[serde(default = "reminder")]
    pub reminder_minutes: u32,
    /// Events where I may be needed count as busy when offering times.
    #[serde(default = "yes")]
    pub count_maybe: bool,
    /// Length of the times offered in an email, in minutes.
    #[serde(default = "slot")]
    pub slot_minutes: u32,
}

impl CalendarSettings {
    /// Whether the small tasks are in this calendar.
    pub fn has_tasks(&self, conn: &str, calendar: &str) -> bool {
        self.tasks_calendar
            .strip_prefix(conn)
            .and_then(|r| r.strip_prefix('|'))
            .is_some_and(|id| id == calendar)
    }
}

fn work_from() -> String {
    "09:00".into()
}
fn work_to() -> String {
    "18:00".into()
}
fn work_days() -> Vec<u8> {
    vec![1, 2, 3, 4, 5]
}
fn reminder() -> u32 {
    10
}
fn slot() -> u32 {
    60
}

impl Default for CalendarSettings {
    fn default() -> Self {
        toml::from_str("").expect("defaults")
    }
}

fn settings_path() -> Result<PathBuf> {
    Ok(crate::account::root_dir()?.join("calendar.toml"))
}

pub fn load_settings() -> Result<CalendarSettings> {
    let path = settings_path()?;
    if !path.exists() {
        return Ok(CalendarSettings::default());
    }
    let text = std::fs::read_to_string(&path).with_context(|| format!("cannot read {}", path.display()))?;
    toml::from_str(&text).with_context(|| format!("{} is not valid", path.display()))
}

pub fn save_settings(s: &CalendarSettings) -> Result<()> {
    let path = settings_path()?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("toml.tmp");
    std::fs::write(&tmp, toml::to_string_pretty(s)?)?;
    std::fs::rename(&tmp, &path).with_context(|| format!("cannot save {}", path.display()))
}

// ---------- talking to the services ----------

/// A signed-in way to one service. `base` is the service's address (another in tests).
pub struct Api {
    pub base: String,
    pub token: String,
    pub email: String,
    http: reqwest::Client,
}

impl Api {
    pub fn new(base: &str, token: &str, email: &str) -> Result<Api> {
        let http = reqwest::Client::builder()
            .tls_backend_preconfigured(crate::imap::tls_config())
            .timeout(Duration::from_secs(30))
            .build()
            .context("cannot set up HTTPS")?;
        Ok(Api {
            base: base.trim_end_matches('/').to_string(),
            token: token.to_string(),
            email: email.trim().to_lowercase(),
            http,
        })
    }

    fn url(&self, path: &str) -> String {
        if path.starts_with("http://") || path.starts_with("https://") {
            path.to_string()
        } else {
            format!("{}{path}", self.base)
        }
    }

    /// One request; the answer's JSON, or an error in the service's own words.
    pub async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<&serde_json::Value>,
        headers: &[(&str, &str)],
    ) -> Result<serde_json::Value> {
        let mut url = url::Url::parse(&self.url(path)).context("invalid calendar address")?;
        if !query.is_empty() {
            url.query_pairs_mut()
                .extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str())));
        }
        let mut req = self.http.request(method, url).bearer_auth(&self.token);
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        if let Some(b) = body {
            req = req
                .header("Content-Type", "application/json")
                .body(serde_json::to_vec(b)?);
        }
        let reply = req
            .send()
            .await
            .map_err(|_| anyhow!("cannot reach the calendar service"))?;
        let status = reply.status();
        let bytes = reply
            .bytes()
            .await
            .map_err(|_| anyhow!("cannot reach the calendar service"))?;
        if status == reqwest::StatusCode::UNAUTHORIZED {
            bail!("{}", Unauthorized);
        }
        let json: serde_json::Value = if bytes.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null)
        };
        if !status.is_success() {
            let why = json["error"]["message"]
                .as_str()
                .or(json["error_description"].as_str())
                .or(json["error"].as_str())
                .unwrap_or("")
                .to_string();
            if status == reqwest::StatusCode::FORBIDDEN {
                bail!(
                    "The calendar service refused: {}",
                    if why.is_empty() { "not allowed" } else { &why }
                );
            }
            bail!(
                "The calendar service answered {status}{}",
                if why.is_empty() {
                    String::new()
                } else {
                    format!(": {why}")
                }
            );
        }
        Ok(json)
    }
}

/// The access token was refused: renewed once, then the user signs in again.
#[derive(Debug)]
pub struct Unauthorized;
impl std::fmt::Display for Unauthorized {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the calendar sign-in was refused")
    }
}

/// Whether an error is the refused access token.
pub fn is_unauthorized(e: &anyhow::Error) -> bool {
    e.to_string().contains("the calendar sign-in was refused")
}

pub const GOOGLE_BASE: &str = "https://www.googleapis.com/calendar/v3";
pub const GRAPH_BASE: &str = "https://graph.microsoft.com/v1.0";

/// The calendars of a connection.
pub async fn list_calendars(conn: &Connection, api: &Api) -> Result<Vec<CalendarInfo>> {
    match conn.provider {
        Provider::Microsoft => graph::list_calendars(api, &conn.key()).await,
        _ => google::list_calendars(api, &conn.key()).await,
    }
}

/// The events of a calendar between two moments, repeating ones written out.
pub async fn list_events(conn: &Connection, api: &Api, calendar: &str, from: i64, to: i64) -> Result<Vec<Event>> {
    match conn.provider {
        Provider::Microsoft => graph::list_events(api, &conn.key(), calendar, from, to).await,
        _ => google::list_events(api, &conn.key(), calendar, from, to).await,
    }
}

/// What a save touches: nothing yet (a new event), one event, or its whole series.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct Change {
    /// The event changed; None creates one.
    #[serde(default)]
    pub id: Option<String>,
    /// Its series, when it repeats.
    #[serde(default)]
    pub series: Option<String>,
    #[serde(default)]
    pub scope: Scope,
    /// With `Scope::All`: where the series' first event goes, when it moves.
    #[serde(default)]
    pub first: Option<First>,
    /// With `Scope::Following`: the rule that ends the old series before this event.
    #[serde(default)]
    pub before: Option<repeat::Repeat>,
}

/// The start and end of a series' first event, written as in `EventInput`.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct First {
    pub start: String,
    pub end: String,
}

/// A repeating event as a whole: its first event and its rule.
#[derive(Debug, Clone, Serialize)]
pub struct Series {
    pub first: Event,
    /// An RRULE without its name.
    pub rule: String,
}

/// The whole series of an event.
pub async fn series(conn: &Connection, api: &Api, calendar: &str, id: &str) -> Result<Series> {
    let key = conn.key();
    let (first, rule) = match conn.provider {
        Provider::Microsoft => {
            let v = graph::read_event(api, id).await?;
            (
                graph::event_of(&v, &key, calendar, &api.email),
                repeat::from_graph(&v["recurrence"]),
            )
        }
        _ => {
            let v = google::read_event(api, calendar, id).await?;
            (
                google::event_of(&v, &key, calendar, &api.email),
                repeat::from_google(&v["recurrence"]),
            )
        }
    };
    Ok(Series {
        first: first.context("the series is no longer there")?,
        rule,
    })
}

/// Ends a series earlier: `rule` is its rule with the new end.
pub async fn end_series(conn: &Connection, api: &Api, calendar: &str, id: &str, rule: &repeat::Repeat) -> Result<()> {
    match conn.provider {
        Provider::Microsoft => graph::set_rule(api, &graph::read_event(api, id).await?, rule).await,
        _ => google::set_rule(api, calendar, &google::read_event(api, calendar, id).await?, rule).await,
    }
}

/// Creates an event, or changes one, or its whole series; a new event comes back.
pub async fn save_event(
    conn: &Connection,
    api: &Api,
    cal: &CalendarInfo,
    change: &Change,
    input: &EventInput,
) -> Result<Option<Event>> {
    let key = conn.key();
    Ok(match conn.provider {
        Provider::Microsoft => graph::save_event(api, cal, change, input)
            .await?
            .and_then(|v| graph::event_of(&v, &key, &cal.id, &api.email)),
        _ => google::save_event(api, cal, change, input)
            .await?
            .and_then(|v| google::event_of(&v, &key, &cal.id, &api.email)),
    })
}

pub async fn delete_event(conn: &Connection, api: &Api, calendar: &str, id: &str) -> Result<()> {
    match conn.provider {
        Provider::Microsoft => graph::delete_event(api, id).await,
        _ => google::delete_event(api, calendar, id).await,
    }
}

/// Answers an invitation in the calendar: the service tells the organizer.
pub async fn respond(conn: &Connection, api: &Api, calendar: &str, id: &str, response: &str) -> Result<()> {
    anyhow::ensure!(
        matches!(response, "accepted" | "declined" | "tentative"),
        "unknown answer {response}"
    );
    match conn.provider {
        Provider::Microsoft => graph::respond(api, id, response).await,
        _ => google::respond(api, calendar, id, response).await,
    }
}

/// Everything of a connection between two moments: its calendars, and the events of
/// each (read side by side), from the moment `from` gives for that calendar. A calendar
/// that cannot be read is left out with its error.
pub async fn fetch(conn: &Connection, api: &Api, from: impl Fn(&str) -> i64, to: i64) -> Result<Fetched> {
    let calendars = list_calendars(conn, api).await?;
    let reads =
        futures::future::join_all(calendars.iter().map(|c| list_events(conn, api, &c.id, from(&c.id), to))).await;
    let mut events = Vec::new();
    let mut errors = Vec::new();
    for (c, r) in calendars.iter().zip(reads) {
        match r {
            Ok(list) => events.push((c.id.clone(), list)),
            Err(e) if is_unauthorized(&e) => return Err(e),
            Err(e) => errors.push((c.id.clone(), format!("{e:#}"))),
        }
    }
    Ok(Fetched {
        calendars,
        events,
        errors,
    })
}

pub struct Fetched {
    pub calendars: Vec<CalendarInfo>,
    /// By calendar id.
    pub events: Vec<(String, Vec<Event>)>,
    pub errors: Vec<(String, String)>,
}

// ---------- meeting links ----------

/// The video meeting written in a place or description: the first link of a known
/// service, or any link in the place.
pub fn find_meeting(location: &str, notes: &str) -> (String, String) {
    let links = |text: &str| -> Vec<String> {
        text.split(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '"' | '(' | ')' | '[' | ']'))
            // Teams writes the organizer's options page beside the meeting.
            .filter(|w| w.starts_with("https://") && !w.contains("/meetingOptions"))
            .map(|w| w.trim_end_matches(['.', ',', ';']).to_string())
            .collect()
    };
    for text in [location, notes] {
        for l in links(text) {
            let kind = meeting_kind(&l);
            if kind != "link" {
                return (l, kind.into());
            }
        }
    }
    if let Some(l) = links(location).into_iter().next() {
        return (l, "link".into());
    }
    (String::new(), String::new())
}

pub fn meeting_kind(url: &str) -> &'static str {
    let host = url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_lowercase))
        .unwrap_or_default();
    let is = |d: &str| host == d || host.ends_with(&format!(".{d}"));
    if is("teams.microsoft.com") || is("teams.live.com") {
        "teams"
    } else if is("meet.google.com") {
        "meet"
    } else if is("zoom.us") {
        "zoom"
    } else if is("webex.com") {
        "webex"
    } else {
        "link"
    }
}

// ---------- the local copy ----------

const SCHEMA: &str = "
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS calendars (
    conn TEXT NOT NULL,
    id TEXT NOT NULL,
    info TEXT NOT NULL,
    PRIMARY KEY (conn, id)
);
CREATE TABLE IF NOT EXISTS events (
    conn TEXT NOT NULL,
    calendar TEXT NOT NULL,
    id TEXT NOT NULL,
    start INTEGER NOT NULL,
    end INTEGER NOT NULL,
    uid TEXT NOT NULL,
    event TEXT NOT NULL,
    PRIMARY KEY (conn, calendar, id)
);
CREATE INDEX IF NOT EXISTS events_time ON events (start, end);
CREATE INDEX IF NOT EXISTS events_uid ON events (uid);
CREATE TABLE IF NOT EXISTS synced (
    conn TEXT NOT NULL,
    calendar TEXT NOT NULL,
    start INTEGER NOT NULL,
    end INTEGER NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (conn, calendar)
);
";

/// The calendars and events read so far. A cache: it can be deleted at any time.
pub struct CalendarStore {
    db: Db,
}

pub fn store_path() -> Result<PathBuf> {
    let dirs = directories::ProjectDirs::from("", "", crate::account::APP_NAME)
        .context("cannot determine the cache folder")?;
    Ok(dirs.cache_dir().join("calendar.sqlite"))
}

impl CalendarStore {
    pub fn open() -> Result<CalendarStore> {
        let path = store_path()?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        Self::open_at(&path)
    }

    pub fn open_at(path: &Path) -> Result<CalendarStore> {
        let db = Db::open(path).with_context(|| format!("cannot open {}", path.display()))?;
        db.execute_batch(SCHEMA)?;
        Ok(CalendarStore { db })
    }

    pub fn in_memory() -> Result<CalendarStore> {
        let db = Db::open_in_memory()?;
        db.execute_batch(SCHEMA)?;
        Ok(CalendarStore { db })
    }

    /// Replaces the calendars of a connection.
    pub fn set_calendars(&mut self, conn: &str, list: &[CalendarInfo]) -> Result<()> {
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM calendars WHERE conn = ?1", [conn])?;
        let ids: Vec<&str> = list.iter().map(|c| c.id.as_str()).collect();
        for c in list {
            tx.execute(
                "INSERT INTO calendars (conn, id, info) VALUES (?1, ?2, ?3)",
                params![conn, c.id, serde_json::to_string(c)?],
            )?;
        }
        // Calendars gone (unsubscribed, deleted) take their events with them.
        let gone: Vec<String> = {
            let mut q = tx.prepare("SELECT DISTINCT calendar FROM events WHERE conn = ?1")?;
            let rows = q.query_map([conn], |r| r.get::<_, String>(0))?;
            rows.filter_map(|r| r.ok())
                .filter(|c| !ids.contains(&c.as_str()))
                .collect()
        };
        for c in gone {
            tx.execute("DELETE FROM events WHERE conn = ?1 AND calendar = ?2", params![conn, c])?;
            tx.execute("DELETE FROM synced WHERE conn = ?1 AND calendar = ?2", params![conn, c])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn calendars(&self) -> Result<Vec<CalendarInfo>> {
        let mut q = self.db.prepare("SELECT info FROM calendars ORDER BY conn, rowid")?;
        let rows = q.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows
            .filter_map(|r| r.ok())
            .filter_map(|t| serde_json::from_str(&t).ok())
            .collect())
    }

    /// The events read between two moments replace what was known there.
    pub fn set_events(
        &mut self,
        conn: &str,
        calendar: &str,
        from: i64,
        to: i64,
        list: &[Event],
        now: i64,
    ) -> Result<()> {
        let tx = self.db.transaction()?;
        tx.execute(
            "DELETE FROM events WHERE conn = ?1 AND calendar = ?2 AND start < ?4 AND end > ?3",
            params![conn, calendar, from, to],
        )?;
        {
            let mut put = tx.prepare(
                "INSERT OR REPLACE INTO events (conn, calendar, id, start, end, uid, event) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            for e in list {
                let text = serde_json::to_string(e)?;
                put.execute(params![conn, calendar, e.id, e.start, e.end, e.ical_uid, text])?;
            }
        }
        // What is known stretches as far as the reads went.
        let old: Option<(i64, i64)> = tx
            .query_row(
                "SELECT start, end FROM synced WHERE conn = ?1 AND calendar = ?2",
                params![conn, calendar],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (a, b) = match old {
            Some((a, b)) if a <= to && b >= from => (a.min(from), b.max(to)),
            _ => (from, to),
        };
        tx.execute(
            "INSERT OR REPLACE INTO synced (conn, calendar, start, end, at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![conn, calendar, a, b, now],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn events(&self, from: i64, to: i64) -> Result<Vec<Event>> {
        let mut q = self
            .db
            .prepare("SELECT event FROM events WHERE start < ?2 AND end > ?1 ORDER BY start")?;
        let rows = q.query_map(params![from, to], |r| r.get::<_, String>(0))?;
        Ok(rows
            .filter_map(|r| r.ok())
            .filter_map(|t| serde_json::from_str(&t).ok())
            .collect())
    }

    /// Keeps one event as it was just written, in place of itself and of `old`.
    pub fn put_event(&mut self, old: Option<&str>, e: &Event) -> Result<()> {
        let tx = self.db.transaction()?;
        tx.execute(
            "DELETE FROM events WHERE conn = ?1 AND calendar = ?2 AND id = ?3",
            params![e.conn, e.calendar, old.unwrap_or(&e.id)],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO events (conn, calendar, id, start, end, uid, event) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![e.conn, e.calendar, e.id, e.start, e.end, e.ical_uid, serde_json::to_string(e)?],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// The events with this invitation UID, in any calendar.
    pub fn by_uid(&self, uid: &str) -> Result<Vec<Event>> {
        let mut q = self
            .db
            .prepare("SELECT event FROM events WHERE uid = ?1 ORDER BY start")?;
        let rows = q.query_map([uid], |r| r.get::<_, String>(0))?;
        Ok(rows
            .filter_map(|r| r.ok())
            .filter_map(|t| serde_json::from_str(&t).ok())
            .collect())
    }

    /// Forgets a connection (when it is removed).
    pub fn forget(&mut self, conn: &str) -> Result<()> {
        for table in ["calendars", "events", "synced"] {
            self.db
                .execute(&format!("DELETE FROM {table} WHERE conn = ?1"), [conn])?;
        }
        Ok(())
    }

    /// The span already read for a calendar.
    pub fn synced(&self, conn: &str, calendar: &str) -> Result<Option<(i64, i64, i64)>> {
        Ok(self
            .db
            .query_row(
                "SELECT start, end, at FROM synced WHERE conn = ?1 AND calendar = ?2",
                params![conn, calendar],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// A service answering each request with the next reply; it returns the request lines.
    async fn fake_service(replies: Vec<(u16, String)>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let task = tokio::spawn(async move {
            let mut seen = Vec::new();
            for (status, body) in replies {
                let (mut s, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 16384];
                let mut n = 0;
                while !buf[..n].windows(4).any(|w| w == b"\r\n\r\n") {
                    let r = s.read(&mut buf[n..]).await.unwrap();
                    if r == 0 {
                        break;
                    }
                    n += r;
                }
                let text = String::from_utf8_lossy(&buf[..n]).to_string();
                seen.push(text.lines().next().unwrap_or_default().to_string());
                let reply = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                s.write_all(reply.as_bytes()).await.unwrap();
            }
            seen
        });
        (base, task)
    }

    #[tokio::test]
    async fn google_events_come_in_pages() {
        let (base, server) = fake_service(vec![
            (200, r#"{"items":[{"id":"a","summary":"One","start":{"date":"2026-12-10"},"end":{"date":"2026-12-11"}}],"nextPageToken":"p2"}"#.into()),
            (200, r#"{"items":[{"id":"b","summary":"Two","start":{"dateTime":"2026-12-10T09:00:00Z"},"end":{"dateTime":"2026-12-10T10:00:00Z"}}]}"#.into()),
        ])
        .await;
        let api = Api::new(&base, "tok", "me@example.com").unwrap();
        let list = google::list_events(&api, "c", "cal#1@x", 0, 100).await.unwrap();
        assert_eq!(list.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        let seen = server.await.unwrap();
        assert!(
            seen[0].starts_with("GET /calendars/cal%231%40x/events?singleEvents=true"),
            "{}",
            seen[0]
        );
        assert!(seen[1].contains("pageToken=p2"));
    }

    /// Like `fake_service`, but it returns each request line with its body.
    async fn fake_with_bodies(
        replies: Vec<(u16, serde_json::Value)>,
    ) -> (String, tokio::task::JoinHandle<Vec<(String, serde_json::Value)>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let task = tokio::spawn(async move {
            let mut seen = Vec::new();
            for (status, body) in replies {
                let (mut s, _) = listener.accept().await.unwrap();
                let mut got = Vec::new();
                let (head, sent) = loop {
                    let mut buf = [0u8; 8192];
                    let n = s.read(&mut buf).await.unwrap();
                    got.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&got).to_string();
                    if let Some((head, rest)) = text.split_once("\r\n\r\n") {
                        let len = head
                            .lines()
                            .find_map(|l| l.to_lowercase().strip_prefix("content-length: ").map(str::to_string))
                            .map_or(0, |l| l.parse::<usize>().unwrap());
                        if rest.len() >= len {
                            break (head.to_string(), rest.to_string());
                        }
                    }
                    assert!(n > 0, "the request was cut");
                };
                let line = head.lines().next().unwrap().trim_end_matches(" HTTP/1.1").to_string();
                seen.push((line, serde_json::from_str(&sent).unwrap_or_default()));
                let body = body.to_string();
                let reply = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                s.write_all(reply.as_bytes()).await.unwrap();
            }
            seen
        });
        (base, task)
    }

    fn a_calendar(provider: Provider) -> (Connection, CalendarInfo) {
        let conn = Connection {
            provider,
            email: "me@example.com".into(),
        };
        let cal = CalendarInfo {
            conn: conn.key(),
            id: "cal".into(),
            name: "Work".into(),
            color: String::new(),
            read_only: false,
            primary: true,
            meet: String::new(),
            meet_provider: String::new(),
        };
        (conn, cal)
    }

    fn rule(rule: &str, until: &str) -> Option<repeat::Repeat> {
        Some(repeat::Repeat {
            rule: rule.into(),
            until: until.into(),
        })
    }

    fn following(rule_before: Option<repeat::Repeat>) -> Change {
        Change {
            id: Some("s_3".into()),
            series: Some("s".into()),
            scope: Scope::Following,
            before: rule_before,
            ..Default::default()
        }
    }

    fn the_new_times() -> EventInput {
        EventInput {
            title: "Sync".into(),
            start: "2026-12-16T10:00:00".into(),
            end: "2026-12-16T10:30:00".into(),
            time_zone: "Europe/Rome".into(),
            meet: "keep".into(),
            has_meet: true,
            repeat: rule("FREQ=WEEKLY;BYDAY=WE", ""),
            ..Default::default()
        }
    }

    fn google_series() -> serde_json::Value {
        serde_json::json!({
            "id": "s", "etag": "e", "iCalUID": "s@google.com", "summary": "Old", "description": "Agenda", "colorId": "5",
            "organizer": {"self": true, "email": "me@example.com"},
            "attendees": [{"email": "anna@example.com", "responseStatus": "accepted"}],
            "conferenceData": {"conferenceId": "abc"},
            "start": {"dateTime": "2026-12-02T09:00:00+01:00", "timeZone": "Europe/Rome"},
            "end": {"dateTime": "2026-12-02T09:30:00+01:00", "timeZone": "Europe/Rome"},
            "recurrence": ["RRULE:FREQ=WEEKLY;BYDAY=WE"]
        })
    }

    #[tokio::test]
    async fn this_and_following_on_google_ends_the_series_and_starts_another() {
        let new = serde_json::json!({"id": "n", "start": {"dateTime": "2026-12-16T09:00:00Z"}});
        let (base, server) = fake_with_bodies(vec![(200, google_series()), (200, google_series()), (200, new)]).await;
        let api = Api::new(&base, "tok", "me@example.com").unwrap();
        let (conn, cal) = a_calendar(Provider::Gmail);
        let change = following(rule("FREQ=WEEKLY;BYDAY=WE;UNTIL=20261215", "20261215T225959Z"));
        let made = save_event(&conn, &api, &cal, &change, &the_new_times()).await.unwrap();
        assert_eq!(made.unwrap().id, "n");
        let seen = server.await.unwrap();
        assert!(seen[1].0.starts_with("PATCH /calendars/cal/events/s?"), "{}", seen[1].0);
        assert_eq!(
            seen[1].1,
            serde_json::json!({"recurrence": ["RRULE:FREQ=WEEKLY;BYDAY=WE;UNTIL=20261215T225959Z"]})
        );
        let b = &seen[2].1;
        assert!(seen[2].0.starts_with("POST /calendars/cal/events?"));
        assert_eq!(
            (&b["summary"], &b["description"], &b["colorId"]),
            (&"Sync".into(), &"Agenda".into(), &"5".into())
        );
        assert_eq!(
            b["start"],
            serde_json::json!({"dateTime": "2026-12-16T10:00:00", "timeZone": "Europe/Rome"})
        );
        assert_eq!(b["recurrence"][0], "RRULE:FREQ=WEEKLY;BYDAY=WE");
        assert_eq!(b["attendees"][0]["email"], "anna@example.com");
        assert_eq!(b["conferenceData"]["conferenceId"], "abc");
        assert!(b.get("id").is_none() && b.get("iCalUID").is_none() && b.get("etag").is_none());
    }

    #[tokio::test]
    async fn a_series_that_could_not_be_split_comes_back_whole() {
        let no = serde_json::json!({"error": {"message": "quota"}});
        let (base, server) = fake_with_bodies(vec![
            (200, google_series()),
            (200, google_series()),
            (403, no),
            (200, google_series()),
        ])
        .await;
        let api = Api::new(&base, "tok", "me@example.com").unwrap();
        let (conn, cal) = a_calendar(Provider::Gmail);
        let change = following(rule("FREQ=WEEKLY;BYDAY=WE;UNTIL=20261215", "20261215T225959Z"));
        assert!(save_event(&conn, &api, &cal, &change, &the_new_times()).await.is_err());
        let seen = server.await.unwrap();
        assert_eq!(
            seen[3].1,
            serde_json::json!({"recurrence": ["RRULE:FREQ=WEEKLY;BYDAY=WE"]})
        );
    }

    #[tokio::test]
    async fn only_the_organizer_can_split_a_series() {
        let mut theirs = google_series();
        theirs["organizer"] = serde_json::json!({"email": "boss@example.com"});
        let (base, server) = fake_with_bodies(vec![(200, theirs)]).await;
        let api = Api::new(&base, "tok", "me@example.com").unwrap();
        let (conn, cal) = a_calendar(Provider::Gmail);
        let e = save_event(&conn, &api, &cal, &following(rule("FREQ=DAILY", "")), &the_new_times())
            .await
            .unwrap_err();
        assert!(e.to_string().contains("organizer"), "{e}");
        assert_eq!(server.await.unwrap().len(), 1, "nothing was changed");
    }

    #[tokio::test]
    async fn all_events_on_google_take_the_new_first_day_and_rule() {
        let (base, server) = fake_with_bodies(vec![(200, google_series()), (200, google_series())]).await;
        let api = Api::new(&base, "tok", "me@example.com").unwrap();
        let (conn, cal) = a_calendar(Provider::Gmail);
        let change = Change {
            scope: Scope::All,
            first: Some(First {
                start: "2026-12-03T10:00:00".into(),
                end: "2026-12-03T10:30:00".into(),
            }),
            ..following(None)
        };
        let input = EventInput {
            repeat: rule("FREQ=WEEKLY;BYDAY=TH", ""),
            ..the_new_times()
        };
        save_event(&conn, &api, &cal, &change, &input).await.unwrap();
        let seen = server.await.unwrap();
        assert_eq!(seen[1].1["start"]["dateTime"], "2026-12-03T10:00:00");
        assert_eq!(
            seen[1].1["recurrence"],
            serde_json::json!(["RRULE:FREQ=WEEKLY;BYDAY=TH"])
        );
    }

    #[tokio::test]
    async fn a_google_series_that_stops_repeating_is_written_whole() {
        let (base, server) = fake_with_bodies(vec![(200, google_series()), (200, google_series())]).await;
        let api = Api::new(&base, "tok", "me@example.com").unwrap();
        let (conn, cal) = a_calendar(Provider::Gmail);
        let change = Change {
            scope: Scope::All,
            ..following(None)
        };
        let input = EventInput {
            repeat: rule("", ""),
            ..the_new_times()
        };
        save_event(&conn, &api, &cal, &change, &input).await.unwrap();
        let seen = server.await.unwrap();
        assert!(seen[1].0.starts_with("PUT "), "{}", seen[1].0);
        assert!(seen[1].1.get("recurrence").is_none());
        assert_eq!(seen[1].1["description"], "Agenda");
    }

    #[tokio::test]
    async fn this_and_following_on_microsoft() {
        let master = serde_json::json!({
            "id": "s", "subject": "Old", "isOrganizer": true, "isAllDay": false, "isOnlineMeeting": true,
            "onlineMeetingProvider": "teamsForBusiness", "categories": ["Blue"], "reminderMinutesBeforeStart": 5,
            "body": {"contentType": "text", "content": "Agenda\r\n________________________________________\r\nJoin: https://teams.microsoft.com/l/meetup-join/old"},
            "attendees": [{"type": "required", "status": {"response": "accepted"}, "emailAddress": {"address": "anna@example.com", "name": "Anna"}}],
            "start": {"dateTime": "2026-12-02T08:00:00.0000000", "timeZone": "UTC"},
            "end": {"dateTime": "2026-12-02T08:30:00.0000000", "timeZone": "UTC"},
            "recurrence": {"pattern": {"type": "weekly", "interval": 1, "daysOfWeek": ["wednesday"], "firstDayOfWeek": "monday"},
                           "range": {"type": "noEnd", "startDate": "2026-12-02"}}
        });
        let new = serde_json::json!({"id": "n", "start": {"dateTime": "2026-12-16T09:00:00"}});
        let (base, server) = fake_with_bodies(vec![(200, master.clone()), (200, master), (201, new)]).await;
        let api = Api::new(&base, "tok", "me@example.com").unwrap();
        let (conn, cal) = a_calendar(Provider::Microsoft);
        let change = following(rule("FREQ=WEEKLY;BYDAY=WE;UNTIL=20261215", ""));
        save_event(&conn, &api, &cal, &change, &the_new_times()).await.unwrap();
        let seen = server.await.unwrap();
        assert_eq!(seen[1].0, "PATCH /me/events/s");
        assert_eq!(
            seen[1].1["recurrence"]["range"],
            serde_json::json!({"type": "endDate", "startDate": "2026-12-02", "endDate": "2026-12-15"})
        );
        let b = &seen[2].1;
        assert_eq!(seen[2].0, "POST /me/calendars/cal/events");
        assert_eq!(
            (&b["subject"], &b["body"]["content"]),
            (&"Sync".into(), &"Agenda".into())
        );
        assert_eq!(b["recurrence"]["range"]["startDate"], "2026-12-16");
        assert_eq!(
            (&b["isOnlineMeeting"], &b["reminderMinutesBeforeStart"]),
            (&true.into(), &5.into())
        );
        assert_eq!(b["attendees"][0]["emailAddress"]["address"], "anna@example.com");
        assert!(b["attendees"][0].get("status").is_none() && b.get("id").is_none());
    }

    #[tokio::test]
    async fn one_occurrence_moved_on_microsoft_is_known_from_the_answer() {
        let answer = serde_json::json!({
            "id": "exception", "seriesMasterId": "s", "subject": "Sync",
            "start": {"dateTime": "2026-12-16T09:00:00.0000000", "timeZone": "UTC"},
            "end": {"dateTime": "2026-12-16T09:30:00.0000000", "timeZone": "UTC"}
        });
        let (base, server) = fake_with_bodies(vec![(200, answer)]).await;
        let api = Api::new(&base, "tok", "me@example.com").unwrap();
        let (conn, cal) = a_calendar(Provider::Microsoft);
        let change = Change {
            id: Some("occurrence".into()),
            series: Some("s".into()),
            ..Default::default()
        };
        let input = EventInput {
            repeat: None,
            ..the_new_times()
        };
        let e = save_event(&conn, &api, &cal, &change, &input).await.unwrap().unwrap();
        assert_eq!((e.id.as_str(), e.series.as_deref()), ("exception", Some("s")));
        assert_eq!(e.start, time::parse_moment("2026-12-16T09:00:00Z").unwrap());
        assert_eq!(server.await.unwrap()[0].0, "PATCH /me/events/occurrence");
    }

    #[tokio::test]
    async fn times_answered_on_another_clock_are_read_again_in_utc() {
        let at = |start: &str, end: &str, zone: &str| {
            serde_json::json!({
                "id": "e", "subject": "Sync",
                "start": {"dateTime": start, "timeZone": zone},
                "end": {"dateTime": end, "timeZone": zone}
            })
        };
        let local = || {
            at(
                "2026-12-16T10:00:00.0000000",
                "2026-12-16T10:30:00.0000000",
                "W. Europe Standard Time",
            )
        };
        let utc = || at("2026-12-16T09:00:00.0000000", "2026-12-16T09:30:00.0000000", "UTC");
        let (conn, cal) = a_calendar(Provider::Microsoft);
        let input = EventInput {
            repeat: None,
            ..the_new_times()
        };
        for id in [Some("e".to_string()), None] {
            let (base, server) = fake_with_bodies(vec![(200, local()), (200, utc())]).await;
            let api = Api::new(&base, "tok", "me@example.com").unwrap();
            let change = Change {
                id,
                ..Default::default()
            };
            let e = save_event(&conn, &api, &cal, &change, &input).await.unwrap().unwrap();
            // 10:00 in Rome, not 11:00.
            assert_eq!(e.start, time::parse_moment("2026-12-16T09:00:00Z").unwrap());
            assert_eq!(server.await.unwrap()[1].0, "GET /me/events/e");
        }
        // Not readable: saved all the same, its times left to the next list.
        let (base, _server) = fake_with_bodies(vec![(200, local()), (500, serde_json::json!({}))]).await;
        let api = Api::new(&base, "tok", "me@example.com").unwrap();
        let change = Change {
            id: Some("e".into()),
            ..Default::default()
        };
        assert!(save_event(&conn, &api, &cal, &change, &input).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn refused_tokens_and_refusals_read_apart() {
        let (base, server) = fake_service(vec![
            (401, "{}".into()),
            (
                403,
                r#"{"error":{"message":"Calendar API has not been used in project 1"}}"#.into(),
            ),
        ])
        .await;
        let api = Api::new(&base, "tok", "me@example.com").unwrap();
        let e = api.call(reqwest::Method::GET, "/x", &[], None, &[]).await.unwrap_err();
        assert!(is_unauthorized(&e));
        let e = api.call(reqwest::Method::GET, "/x", &[], None, &[]).await.unwrap_err();
        assert!(
            !is_unauthorized(&e) && e.to_string().contains("Calendar API has not been used"),
            "{e}"
        );
        server.await.unwrap();
    }

    fn ev(id: &str, start: i64, end: i64, uid: &str) -> Event {
        Event {
            conn: "c".into(),
            calendar: "cal".into(),
            id: id.into(),
            title: id.into(),
            start,
            end,
            ical_uid: uid.into(),
            ..Default::default()
        }
    }

    #[test]
    fn a_new_read_replaces_what_was_known_in_its_span_only() {
        let mut s = CalendarStore::in_memory().unwrap();
        s.set_events("c", "cal", 0, 100, &[ev("a", 10, 20, "u1"), ev("b", 150, 160, "u2")], 1)
            .unwrap();
        s.set_events("c", "cal", 0, 100, &[ev("c", 30, 40, "u3")], 2).unwrap();
        let ids: Vec<String> = s.events(0, 1000).unwrap().into_iter().map(|e| e.id).collect();
        assert_eq!(ids, ["c", "b"], "a is gone, b was outside the span");
        assert_eq!(s.synced("c", "cal").unwrap(), Some((0, 100, 2)));
        assert_eq!(s.by_uid("u2").unwrap().len(), 1);
    }

    #[test]
    fn an_event_just_written_takes_the_place_of_the_old_one() {
        let mut s = CalendarStore::in_memory().unwrap();
        s.set_events("c", "cal", 0, 100, &[ev("a", 10, 20, "u1"), ev("b", 30, 40, "u2")], 1)
            .unwrap();
        let moved = Event {
            conn: "c".into(),
            calendar: "cal".into(),
            ..ev("a2", 50, 60, "u1")
        };
        s.put_event(Some("a"), &moved).unwrap();
        let ids: Vec<String> = s.events(0, 1000).unwrap().into_iter().map(|e| e.id).collect();
        assert_eq!(ids, ["b", "a2"]);
    }

    #[test]
    fn a_calendar_that_is_gone_takes_its_events_away() {
        let mut s = CalendarStore::in_memory().unwrap();
        let cal = |id: &str| CalendarInfo {
            conn: "c".into(),
            id: id.into(),
            name: id.into(),
            color: String::new(),
            read_only: false,
            primary: false,
            meet: String::new(),
            meet_provider: String::new(),
        };
        s.set_calendars("c", &[cal("cal"), cal("other")]).unwrap();
        s.set_events("c", "cal", 0, 100, &[ev("a", 10, 20, "u1")], 1).unwrap();
        s.set_calendars("c", &[cal("other")]).unwrap();
        assert!(s.events(0, 1000).unwrap().is_empty());
        assert_eq!(s.calendars().unwrap().len(), 1);
    }

    #[test]
    fn meeting_links_are_found_in_the_place_or_the_notes() {
        assert_eq!(
            find_meeting("Room 4", "Join: https://teams.microsoft.com/l/meetup-join/abc."),
            ("https://teams.microsoft.com/l/meetup-join/abc".into(), "teams".into())
        );
        assert_eq!(find_meeting("https://zoom.us/j/123", "").1, "zoom");
        assert_eq!(find_meeting("https://example.com/room", "").1, "link");
        assert_eq!(
            find_meeting("", "see https://example.com/doc"),
            (String::new(), String::new())
        );
        assert_eq!(meeting_kind("https://evilteams.microsoft.com.example.org/x"), "link");
    }

    #[test]
    fn connections_have_one_name_for_keychain_and_copy() {
        let c = Connection {
            provider: Provider::Gmail,
            email: " Jane@Example.com ".into(),
        };
        assert_eq!(c.key(), "calendar:google:jane@example.com");
    }

    #[test]
    fn tasks_are_in_one_calendar_only() {
        let mut s = CalendarSettings::default();
        assert!(!s.has_tasks("calendar:google:jane@studio.example", ""));
        s.tasks_calendar = "calendar:google:jane@studio.example|tasks@group".into();
        assert!(s.has_tasks("calendar:google:jane@studio.example", "tasks@group"));
        assert!(!s.has_tasks("calendar:google:jane@studio.example", "other@group"));
        assert!(!s.has_tasks("calendar:google:jane@studio", "tasks@group"));
    }

    #[test]
    fn settings_have_sensible_defaults() {
        let s = CalendarSettings::default();
        assert_eq!((s.work_from.as_str(), s.work_to.as_str()), ("09:00", "18:00"));
        assert_eq!(s.work_days, [1, 2, 3, 4, 5]);
        assert_eq!(s.reminder_minutes, 10);
        assert!(s.count_maybe);
        assert!(s.tasks_calendar.is_empty(), "no tasks until a calendar is chosen");
        let s = CalendarSettings {
            tasks_calendar: "calendar:google:jane@studio.example|tasks@group".into(),
            task_days: [("ev1".to_string(), "2026-12-14".to_string())].into(),
            others_lane: true,
            ..s
        };
        let back: CalendarSettings = toml::from_str(&toml::to_string(&s).unwrap()).unwrap();
        assert_eq!(back, s);
    }
}
