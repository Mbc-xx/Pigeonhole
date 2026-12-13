//! Encrypted backups of everything the user set up: made by hand, or every
//! few minutes after a change into a folder of their choice (a synced one, for
//! a copy in their own cloud). See [`kanbanmail_core::backup`].

use kanbanmail_core::backup::{self, Contents, Summary};
use kanbanmail_core::secret;
use serde::Serialize;
use std::time::Duration;
use tauri::AppHandle;

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// What the Storage settings show.
#[derive(Serialize)]
pub struct Status {
    folder: String,
    last_at: i64,
    last_error: String,
    passphrase: bool,
}

#[tauri::command]
pub fn backup_status() -> CmdResult<Status> {
    let c = backup::load_config().map_err(err)?;
    Ok(Status {
        folder: c.folder,
        last_at: c.last_at,
        last_error: c.last_error,
        passphrase: secret::get_password(backup::SECRET_NAME).map_err(err)?.is_some(),
    })
}

/// Keeps the passphrase in the keychain, for the automatic backups.
#[tauri::command]
pub fn backup_set_passphrase(passphrase: String) -> CmdResult<()> {
    if passphrase.chars().count() < 8 {
        return Err("the passphrase needs at least 8 characters".into());
    }
    secret::set_password(backup::SECRET_NAME, &passphrase).map_err(err)?;
    // The next backup is made with it, even if nothing else changed.
    let mut c = backup::load_config().map_err(err)?;
    c.last_fingerprint.clear();
    backup::save_config(&c).map_err(err)
}

/// Chooses the folder of the automatic backups, and makes one there soon.
#[tauri::command]
pub async fn backup_pick_folder(window: tauri::Window) -> CmdResult<Option<String>> {
    let Some(folder) = rfd::AsyncFileDialog::new()
        .set_title("Folder for the backups")
        .set_parent(&window)
        .pick_folder()
        .await
    else {
        return Ok(None);
    };
    let path = folder.path().display().to_string();
    let mut c = backup::load_config().map_err(err)?;
    c.folder = path.clone();
    c.last_fingerprint.clear();
    c.last_error.clear();
    backup::save_config(&c).map_err(err)?;
    Ok(Some(path))
}

/// No more automatic backups; those already made stay where they are.
#[tauri::command]
pub fn backup_stop() -> CmdResult<()> {
    let mut c = backup::load_config().map_err(err)?;
    c.folder.clear();
    c.last_error.clear();
    backup::save_config(&c).map_err(err)
}

fn snapshot() -> anyhow::Result<Contents> {
    Ok(Contents {
        created: now(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        files: backup::collect(&backup::root()?)?,
    })
}

/// Makes a backup now: into the backup folder, or one asked for now.
/// Returns where it went (None when the question was cancelled).
#[tauri::command]
pub async fn backup_now(window: tauri::Window) -> CmdResult<Option<String>> {
    let pass = secret::get_password(backup::SECRET_NAME)
        .map_err(err)?
        .ok_or("choose a passphrase first")?;
    let mut c = backup::load_config().map_err(err)?;
    let folder = if c.folder.is_empty() {
        match rfd::AsyncFileDialog::new()
            .set_title("Save the backup in")
            .set_parent(&window)
            .pick_folder()
            .await
        {
            Some(f) => f.path().to_path_buf(),
            None => return Ok(None),
        }
    } else {
        std::path::PathBuf::from(&c.folder)
    };
    let auto = !c.folder.is_empty();
    let path = tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<_> {
        let contents = snapshot()?;
        let fp = backup::fingerprint(&contents.files);
        let path = backup::write_to(&folder, &contents, &pass, backup::ITERATIONS)?;
        Ok((path, fp, contents.created))
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    if auto {
        c.last_at = path.2;
        c.last_fingerprint = path.1;
        c.last_error.clear();
        backup::save_config(&c).map_err(err)?;
    }
    Ok(Some(path.0.display().to_string()))
}

/// Opens a backup to show what it holds, before restoring it.
#[tauri::command]
pub async fn backup_inspect(text: String, passphrase: String) -> CmdResult<Summary> {
    tauri::async_runtime::spawn_blocking(move || backup::open(&text, &passphrase).map(|c| backup::summary(&c)))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Puts a backup's settings back, keeps its passphrase for the next backups,
/// and starts the app again to read them.
#[tauri::command]
pub async fn backup_restore(app: AppHandle, text: String, passphrase: String) -> CmdResult<()> {
    let pass = passphrase.clone();
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<()> {
        let contents = backup::open(&text, &pass)?;
        backup::restore(&backup::root()?, &contents)
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    secret::set_password(backup::SECRET_NAME, &passphrase).ok();
    app.restart()
}

/// One automatic backup, if there is a folder and something changed.
fn auto_once() -> anyhow::Result<()> {
    let mut c = backup::load_config()?;
    if c.folder.is_empty() {
        return Ok(());
    }
    let result = (|| -> anyhow::Result<Option<(i64, String)>> {
        let pass = secret::get_password(backup::SECRET_NAME)?
            .ok_or_else(|| anyhow::anyhow!("no passphrase: choose one in Settings → Storage"))?;
        let contents = snapshot()?;
        let fp = backup::fingerprint(&contents.files);
        if fp == c.last_fingerprint {
            return Ok(None);
        }
        backup::write_to(std::path::Path::new(&c.folder), &contents, &pass, backup::ITERATIONS)?;
        Ok(Some((contents.created, fp)))
    })();
    match result {
        Ok(None) => {
            if c.last_error.is_empty() {
                return Ok(());
            }
            c.last_error.clear();
        }
        Ok(Some((at, fp))) => {
            c.last_at = at;
            c.last_fingerprint = fp;
            c.last_error.clear();
        }
        Err(e) => c.last_error = e.to_string(),
    }
    backup::save_config(&c)
}

/// Checks every few minutes, the first time shortly after the start.
pub fn start() {
    tauri::async_runtime::spawn(async {
        tokio::time::sleep(Duration::from_secs(90)).await;
        loop {
            tauri::async_runtime::spawn_blocking(|| auto_once().ok()).await.ok();
            tokio::time::sleep(Duration::from_secs(5 * 60)).await;
        }
    });
}
