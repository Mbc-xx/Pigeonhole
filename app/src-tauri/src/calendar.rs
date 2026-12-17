//! The calendars, for the window: connecting a Google or Microsoft account, the
//! local copy, reading and saving events. See `kanbanmail_core::calendar`.

use crate::{err, AppState, CmdResult, CANCELLED};
use kanbanmail_core::account::Provider;
use kanbanmail_core::calendar::{
    self, recent::Recent, repeat::Repeat, Api, CalendarInfo, CalendarSettings, CalendarStore, Change, Connection,
    Event, EventInput, Scope, Series,
};
use kanbanmail_core::{oauth, secret};
use serde::Serialize;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, State};

/// The local copy, opened on first use (None if it cannot be opened: then nothing is kept).
fn store() -> &'static Mutex<Option<CalendarStore>> {
    static STORE: OnceLock<Mutex<Option<CalendarStore>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(CalendarStore::open().ok()))
}

fn with_store<T: Default>(f: impl FnOnce(&mut CalendarStore) -> anyhow::Result<T>) -> T {
    let mut guard = store().lock().unwrap_or_else(|p| p.into_inner());
    guard.as_mut().and_then(|s| f(s).ok()).unwrap_or_default()
}

/// What was just written, so that a list older than it does not undo it.
fn recent<T>(f: impl FnOnce(&mut Recent) -> T) -> T {
    static RECENT: OnceLock<Mutex<Recent>> = OnceLock::new();
    f(&mut RECENT
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner()))
}

/// Keeps a list of events read from a service; false if it is older than what is known.
fn keep(reading: u64, conn: &str, calendar: &str, (from, to): (i64, i64), list: Vec<Event>) -> bool {
    with_store(|st| {
        let Some(list) = recent(|r| r.settle(reading, (conn, calendar), (from, to), list, now())) else {
            return Ok(false);
        };
        st.set_events(conn, calendar, from, to, &list, now())?;
        Ok(true)
    })
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// How far back the tasks' calendar is read, in seconds: a task left behind during a
/// long absence is still found.
const TASKS_BACK: i64 = 200 * 86400;

/// From when a calendar is read, `from` being the moment asked for.
fn reads_from(settings: &CalendarSettings, conn: &str, calendar: &str, from: i64) -> i64 {
    if settings.has_tasks(conn, calendar) {
        from.min(now() - TASKS_BACK)
    } else {
        from
    }
}

fn find_conn(settings: &CalendarSettings, key: &str) -> CmdResult<Connection> {
    settings
        .connections
        .iter()
        .find(|c| c.key() == key)
        .cloned()
        .ok_or_else(|| "This calendar account is no longer connected".to_string())
}

/// A signed-in way to the service of a connection.
async fn api(conn: &Connection) -> anyhow::Result<Api> {
    let token = oauth::calendar_token(conn).await?;
    let base = match conn.provider {
        Provider::Microsoft => calendar::GRAPH_BASE,
        _ => calendar::GOOGLE_BASE,
    };
    Api::new(base, &token, &conn.email)
}

/// Runs a call, renewing the access token once if the service refused it.
async fn with_api<T, F, Fut>(conn: &Connection, f: F) -> anyhow::Result<T>
where
    F: Fn(Api) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<T>>,
{
    match f(api(conn).await?).await {
        Err(e) if calendar::is_unauthorized(&e) => {
            oauth::forget(&conn.key()).await;
            f(api(conn).await?).await.map_err(|e| {
                if calendar::is_unauthorized(&e) {
                    anyhow::anyhow!(
                        "Your calendar sign-in to {} has expired. {}.",
                        conn.email,
                        oauth::SIGN_IN_AGAIN
                    )
                } else {
                    e
                }
            })
        }
        r => r,
    }
}

/// The services whose calendars this build can read.
#[tauri::command]
pub fn calendar_providers() -> Vec<Provider> {
    oauth::calendar_available()
}

#[tauri::command]
pub fn calendar_settings() -> CmdResult<CalendarSettings> {
    calendar::load_settings().map_err(err)
}

/// Saves the choices; the connections are changed only by connecting and removing.
#[tauri::command]
pub fn save_calendar_settings(settings: CalendarSettings) -> CmdResult<()> {
    let mut s = settings;
    s.connections = calendar::load_settings().map_err(err)?.connections;
    s.work_days.retain(|d| (1..=7).contains(d));
    s.reminder_minutes = s.reminder_minutes.min(24 * 60);
    s.slot_minutes = s.slot_minutes.clamp(15, 8 * 60);
    calendar::save_settings(&s).map_err(err)
}

/// Signs in to the calendars of a Google or Microsoft account with the browser.
#[tauri::command]
pub async fn calendar_connect(
    provider: Provider,
    email: String,
    state: State<'_, AppState>,
) -> CmdResult<CalendarSettings> {
    let signed = tokio::select! {
        r = oauth::sign_in_calendar(provider, email.trim(), crate::open_in_browser) => r.map_err(err)?,
        _ = state.sign_in_cancel.notified() => return Err(CANCELLED.into()),
    };
    let conn = Connection {
        provider,
        email: signed.email.trim().to_lowercase(),
    };
    secret::set_refresh_token(&conn.key(), &signed.refresh_token).map_err(err)?;
    let mut s = calendar::load_settings().map_err(err)?;
    if !s.connections.iter().any(|c| c.key() == conn.key()) {
        s.connections.push(conn.clone());
    }
    // The calendars are known at once, and the first main one takes new events.
    let list = with_api(&conn, |api| {
        let conn = conn.clone();
        async move { calendar::list_calendars(&conn, &api).await }
    })
    .await
    .map_err(err)?;
    with_store(|st| st.set_calendars(&conn.key(), &list));
    if s.default_calendar.is_empty() {
        if let Some(c) = list.iter().find(|c| c.primary && !c.read_only) {
            s.default_calendar = format!("{}|{}", conn.key(), c.id);
        }
    }
    calendar::save_settings(&s).map_err(err)?;
    Ok(s)
}

/// Removes a calendar account: its sign-in and its local copy go too.
#[tauri::command]
pub async fn calendar_disconnect(conn: String) -> CmdResult<CalendarSettings> {
    // Only a calendar sign-in can be forgotten here, never a mailbox's.
    if !conn.starts_with("calendar:") {
        return Err("This is not a calendar account".into());
    }
    let mut s = calendar::load_settings().map_err(err)?;
    s.connections.retain(|c| c.key() != conn);
    s.calendars.retain(|k, _| !k.starts_with(&format!("{conn}|")));
    if s.default_calendar.starts_with(&format!("{conn}|")) {
        s.default_calendar.clear();
    }
    if s.tasks_calendar.starts_with(&format!("{conn}|")) {
        s.tasks_calendar.clear();
    }
    calendar::save_settings(&s).map_err(err)?;
    secret::delete_refresh_token(&conn).ok();
    oauth::forget(&conn).await;
    with_store(|st| st.forget(&conn));
    Ok(s)
}

#[derive(Serialize, Default)]
pub struct Snapshot {
    calendars: Vec<CalendarInfo>,
    events: Vec<Event>,
    /// Calendars or accounts that could not be read: { conn, calendar, error }.
    errors: Vec<SyncError>,
    /// When the copy was last brought up to date (seconds), 0 if never.
    synced: i64,
}

#[derive(Serialize, Clone)]
pub struct SyncError {
    conn: String,
    calendar: String,
    error: String,
}

/// What the local copy knows between two moments: shown at once, also offline.
#[tauri::command]
pub fn calendar_cached(from: i64, to: i64) -> CmdResult<Snapshot> {
    let settings = calendar::load_settings().map_err(err)?;
    let keys: Vec<String> = settings.connections.iter().map(Connection::key).collect();
    let earliest = if settings.tasks_calendar.is_empty() {
        from
    } else {
        from.min(now() - TASKS_BACK)
    };
    Ok(with_store(|st| {
        let calendars: Vec<CalendarInfo> = st.calendars()?.into_iter().filter(|c| keys.contains(&c.conn)).collect();
        let synced = calendars
            .iter()
            .filter_map(|c| st.synced(&c.conn, &c.id).ok().flatten().map(|s| s.2))
            .min()
            .unwrap_or(0);
        Ok(Snapshot {
            events: st
                .events(earliest, to)?
                .into_iter()
                .filter(|e| keys.contains(&e.conn))
                .filter(|e| e.end > from || settings.has_tasks(&e.conn, &e.calendar))
                .collect(),
            calendars,
            errors: Vec::new(),
            synced,
        })
    }))
}

/// Reads every connected calendar between two moments, then answers like `calendar_cached`.
#[tauri::command]
pub async fn calendar_sync(from: i64, to: i64) -> CmdResult<Snapshot> {
    let settings = &calendar::load_settings().map_err(err)?;
    let reading = recent(Recent::reading);
    let reads = one_by_one(settings.connections.iter().map(|conn| async move {
        let r = with_api(conn, |api| {
            let conn = conn.clone();
            async move {
                let key = conn.key();
                calendar::fetch(&conn, &api, |id| reads_from(settings, &key, id, from), to).await
            }
        })
        .await;
        (conn.key(), r)
    }))
    .await;
    let mut errors = Vec::new();
    for (conn, (key, r)) in settings.connections.iter().zip(reads) {
        match r {
            Ok(f) => {
                with_store(|st| st.set_calendars(&key, &f.calendars));
                for (cal, list) in f.events {
                    let span = (reads_from(settings, &key, &cal, from), to);
                    // Changed here while it was being read: read again.
                    if !keep(reading, &key, &cal, span, list) {
                        read_again(conn, &cal, span).await.ok();
                    }
                }
                errors.extend(f.errors.into_iter().map(|(calendar, error)| SyncError {
                    conn: key.clone(),
                    calendar,
                    error,
                }));
            }
            Err(e) => errors.push(SyncError {
                conn: key,
                calendar: String::new(),
                error: format!("{e:#}"),
            }),
        }
    }
    let mut snap = calendar_cached(from, to)?;
    snap.errors = errors;
    Ok(snap)
}

/// The accounts are read one after the other (each one's calendars side by side).
async fn one_by_one<F: std::future::Future>(it: impl Iterator<Item = F>) -> Vec<F::Output> {
    let handles: Vec<_> = it.collect();
    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        out.push(h.await);
    }
    out
}

/// Reads one calendar again over the span already known (after a change).
async fn refresh(conn: &Connection, calendar_id: &str) -> anyhow::Result<()> {
    let span = with_store(|st| st.synced(&conn.key(), calendar_id)).map(|(a, b, _)| (a, b));
    read_again(
        conn,
        calendar_id,
        span.unwrap_or((now() - 35 * 86400, now() + 200 * 86400)),
    )
    .await
}

async fn read_again(conn: &Connection, calendar_id: &str, (from, to): (i64, i64)) -> anyhow::Result<()> {
    let reading = recent(Recent::reading);
    let list = with_api(conn, |api| {
        let conn = conn.clone();
        let cal = calendar_id.to_string();
        async move { calendar::list_events(&conn, &api, &cal, from, to).await }
    })
    .await?;
    keep(reading, &conn.key(), calendar_id, (from, to), list);
    Ok(())
}

/// The services can list a change some seconds after accepting it: the calendar is read
/// once more then, and the window told. Of several changes in a row, only after the last.
fn refresh_later(app: AppHandle, conn: Connection, calendar: String, change: u64) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        if recent(|r| r.is_last(&conn.key(), &calendar, change)) && refresh(&conn, &calendar).await.is_ok() {
            app.emit("calendar-changed", ()).ok();
        }
    });
}

fn calendar_info(conn: &str, id: &str) -> CmdResult<CalendarInfo> {
    with_store(|st| Ok(st.calendars()?.into_iter().find(|c| c.conn == conn && c.id == id)))
        .ok_or_else(|| "This calendar is not known yet: refresh the calendar".to_string())
}

/// Creates or changes an event. Moving one to another calendar is a new event there
/// and the old one deleted (two calls).
#[tauri::command]
pub async fn calendar_save_event(
    app: AppHandle,
    conn: String,
    calendar: String,
    change: Change,
    input: EventInput,
) -> CmdResult<Option<Event>> {
    let settings = calendar::load_settings().map_err(err)?;
    let c = find_conn(&settings, &conn)?;
    let cal = calendar_info(&conn, &calendar)?;
    if cal.read_only {
        return Err(format!("{} is read only", cal.name));
    }
    let mut saved = with_api(&c, |api| {
        let (c, cal, change, input) = (c.clone(), cal.clone(), change.clone(), input.clone());
        async move { calendar::save_event(&c, &api, &cal, &change, &input).await }
    })
    .await
    .map_err(err)?;
    let last = recent(|r| r.changed(&conn, &calendar));
    // One event is known as it was written, and shown at once; of a series, only the
    // service knows.
    let one = change.scope == Scope::One && input.repeat.as_ref().is_none_or(|r| r.rule.is_empty());
    let old = change.id.as_deref();
    match saved.as_mut().filter(|_| one) {
        Some(e) => {
            if e.series.is_none() {
                e.series = change.series.clone();
            }
            recent(|r| r.saved(old, e, now()));
            with_store(|st| st.put_event(old, e));
        }
        None => {
            if let Some(id) = old {
                recent(|r| r.forget(&conn, &calendar, id));
            }
            if let Some(series) = &change.series {
                recent(|r| r.forget_series(series));
            }
            refresh(&c, &calendar).await.ok();
        }
    }
    refresh_later(app, c, calendar, last);
    Ok(saved)
}

#[tauri::command]
pub async fn calendar_delete_event(conn: String, calendar: String, id: String) -> CmdResult<()> {
    let settings = calendar::load_settings().map_err(err)?;
    let c = find_conn(&settings, &conn)?;
    with_api(&c, |api| {
        let (c, calendar, id) = (c.clone(), calendar.clone(), id.clone());
        async move { calendar::delete_event(&c, &api, &calendar, &id).await }
    })
    .await
    .map_err(err)?;
    recent(|r| {
        r.changed(&conn, &calendar);
        r.forget_series(&id);
        r.wrote(&conn, &calendar, &id, None, now());
    });
    refresh(&c, &calendar).await.ok();
    Ok(())
}

/// A repeating event as a whole: its first event and its rule.
#[tauri::command]
pub async fn calendar_series(conn: String, calendar: String, id: String) -> CmdResult<Series> {
    let settings = calendar::load_settings().map_err(err)?;
    let c = find_conn(&settings, &conn)?;
    with_api(&c, |api| {
        let (c, calendar, id) = (c.clone(), calendar.clone(), id.clone());
        async move { calendar::series(&c, &api, &calendar, &id).await }
    })
    .await
    .map_err(err)
}

/// Deletes an event of a series and those after it: the series ends before it.
#[tauri::command]
pub async fn calendar_end_series(conn: String, calendar: String, id: String, rule: Repeat) -> CmdResult<()> {
    let settings = calendar::load_settings().map_err(err)?;
    let c = find_conn(&settings, &conn)?;
    with_api(&c, |api| {
        let (c, calendar, id, rule) = (c.clone(), calendar.clone(), id.clone(), rule.clone());
        async move { calendar::end_series(&c, &api, &calendar, &id, &rule).await }
    })
    .await
    .map_err(err)?;
    recent(|r| {
        r.changed(&conn, &calendar);
        r.forget_series(&id);
    });
    refresh(&c, &calendar).await.ok();
    Ok(())
}

/// Answers an invitation that is in a calendar: the service tells the organizer.
#[tauri::command]
pub async fn calendar_respond(conn: String, calendar: String, id: String, response: String) -> CmdResult<()> {
    let settings = calendar::load_settings().map_err(err)?;
    let c = find_conn(&settings, &conn)?;
    with_api(&c, |api| {
        let (c, calendar, id, response) = (c.clone(), calendar.clone(), id.clone(), response.clone());
        async move { calendar::respond(&c, &api, &calendar, &id, &response).await }
    })
    .await
    .map_err(err)?;
    recent(|r| {
        r.changed(&conn, &calendar);
        r.forget(&conn, &calendar, &id);
    });
    refresh(&c, &calendar).await.ok();
    Ok(())
}

/// The events of the connected calendars with an invitation's UID.
#[tauri::command]
pub fn calendar_by_uid(uid: String) -> Vec<Event> {
    if uid.trim().is_empty() {
        return Vec::new();
    }
    with_store(|st| st.by_uid(uid.trim()))
}
