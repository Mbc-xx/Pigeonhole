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
    /// My answer when I am invited: "accepted", "declined", "tentative" or "".
    pub my_response: String,
    /// The repeating event this one belongs to.
    pub series: Option<String>,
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
    /// "", "weekly", "weekdays" or "monthly"; only when creating.
    #[serde(default)]
    pub repeat: String,
    /// Adding an invitation: its UID and organizer, to stay the same event.
    #[serde(default)]
    pub ical_uid: Option<String>,
    #[serde(default)]
    pub organizer: Option<Person>,
    /// Whether the event already has a meeting of the service (none is created again).
    #[serde(default)]
    pub has_meet: bool,
}

/// Which events a change of a repeating event touches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    #[default]
    One,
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
    /// With `Scope::All`: seconds to move the series' start and end by.
    #[serde(default)]
    pub shift: Option<(i64, i64)>,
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
/// each (read side by side). A calendar that cannot be read is left out with its error.
pub async fn fetch(conn: &Connection, api: &Api, from: i64, to: i64) -> Result<Fetched> {
    let calendars = list_calendars(conn, api).await?;
    let reads = futures::future::join_all(calendars.iter().map(|c| list_events(conn, api, &c.id, from, to))).await;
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
        for e in list {
            tx.execute(
                "INSERT OR REPLACE INTO events (conn, calendar, id, start, end, uid, event) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![conn, calendar, e.id, e.start, e.end, e.ical_uid, serde_json::to_string(e)?],
            )?;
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
    fn settings_have_sensible_defaults() {
        let s = CalendarSettings::default();
        assert_eq!((s.work_from.as_str(), s.work_to.as_str()), ("09:00", "18:00"));
        assert_eq!(s.work_days, [1, 2, 3, 4, 5]);
        assert_eq!(s.reminder_minutes, 10);
        assert!(s.count_maybe);
        let back: CalendarSettings = toml::from_str(&toml::to_string(&s).unwrap()).unwrap();
        assert_eq!(back, s);
    }
}
