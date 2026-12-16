//! Backups: everything the user set up, for every account and calendar, in one
//! file encrypted with a passphrase. Passwords and sign-in tokens stay in the
//! keychain and are never in it; emails stay on the server.
//!
//! The file is JSON: a few plain fields to recognise it, then the data,
//! encrypted with AES-256-GCM under a key derived from the passphrase with
//! PBKDF2-HMAC-SHA256.

use anyhow::{anyhow, bail, ensure, Context, Result};
use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};

/// Files of the main folder that are the user's (the first account's, and the shared ones).
const ROOT_FILES: [&str; 9] = [
    "account.toml",
    "board.toml",
    "settings.toml",
    "tasks.json",
    "notes.json",
    "snoozed.json",
    "calendar.toml",
    "account-icons.toml",
    "active-account",
];
/// Files of every other account, in `accounts/<name>/`.
const ACCOUNT_FILES: [&str; 6] = [
    "account.toml",
    "board.toml",
    "settings.toml",
    "tasks.json",
    "notes.json",
    "snoozed.json",
];

/// How hard the passphrase is made to guess: OWASP's advice for PBKDF2-SHA256.
pub const ITERATIONS: u32 = 600_000;
/// Backups kept in the folder; older ones are deleted.
pub const KEEP: usize = 14;
/// Name of the passphrase in the keychain, for the automatic backups.
pub const SECRET_NAME: &str = "backup-passphrase";
const PREFIX: &str = "Pigeonhole-backup-";
pub const EXTENSION: &str = "pigeonhole-backup";

/// What is inside, once opened.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Contents {
    /// Unix seconds.
    pub created: i64,
    pub app_version: String,
    /// Path inside the configuration folder, with `/`, to the file's text.
    pub files: BTreeMap<String, String>,
}

/// The file as written.
#[derive(Serialize, Deserialize)]
struct Envelope {
    app: String,
    kind: String,
    version: u32,
    created: i64,
    kdf: String,
    iterations: u32,
    salt: String,
    nonce: String,
    data: String,
}

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// Is this the path of a file a backup may hold? Never anything outside the
/// configuration folder.
fn allowed(path: &str) -> bool {
    if ROOT_FILES.contains(&path) {
        return true;
    }
    let parts: Vec<&str> = path.split('/').collect();
    matches!(parts.as_slice(), ["accounts", name, file]
        if !name.is_empty() && !name.starts_with('.') && crate::account::safe_name(name) == *name
            && ACCOUNT_FILES.contains(file))
}

/// The user's files in the configuration folder `root`.
pub fn collect(root: &Path) -> Result<BTreeMap<String, String>> {
    let mut files = BTreeMap::new();
    let mut add = |rel: String, path: PathBuf| -> Result<()> {
        if path.is_file() {
            let text = std::fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))?;
            files.insert(rel, text);
        }
        Ok(())
    };
    for name in ROOT_FILES {
        add(name.to_string(), root.join(name))?;
    }
    if let Ok(list) = std::fs::read_dir(root.join("accounts")) {
        for dir in list.flatten().filter(|e| e.path().is_dir()) {
            let name = dir.file_name().to_string_lossy().to_string();
            for file in ACCOUNT_FILES {
                let rel = format!("accounts/{name}/{file}");
                if allowed(&rel) {
                    add(rel, dir.path().join(file))?;
                }
            }
        }
    }
    Ok(files)
}

/// A fingerprint of the files, to back up only when something changed.
pub fn fingerprint(files: &BTreeMap<String, String>) -> String {
    let mut h = Sha256::new();
    for (k, v) in files {
        h.update(k.as_bytes());
        h.update([0]);
        h.update(v.as_bytes());
        h.update([0]);
    }
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn key_for(passphrase: &str, salt: &[u8], iterations: u32) -> Result<LessSafeKey> {
    let mut key = [0u8; 32];
    let rounds = NonZeroU32::new(iterations).context("no iterations")?;
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA256,
        rounds,
        salt,
        passphrase.as_bytes(),
        &mut key,
    );
    let unbound = UnboundKey::new(&AES_256_GCM, &key).map_err(|_| anyhow!("cannot make the key"))?;
    Ok(LessSafeKey::new(unbound))
}

/// The backup file of `contents`, locked with `passphrase`.
pub fn seal(contents: &Contents, passphrase: &str, iterations: u32) -> Result<String> {
    ensure!(!passphrase.is_empty(), "the passphrase is empty");
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; NONCE_LEN];
    getrandom::fill(&mut salt).map_err(|e| anyhow!("no randomness: {e}"))?;
    getrandom::fill(&mut nonce).map_err(|e| anyhow!("no randomness: {e}"))?;
    let mut data = serde_json::to_vec(contents)?;
    key_for(passphrase, &salt, iterations)?
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(b"Pigeonhole backup 1"),
            &mut data,
        )
        .map_err(|_| anyhow!("cannot encrypt the backup"))?;
    let env = Envelope {
        app: "Pigeonhole".into(),
        kind: "backup".into(),
        version: 1,
        created: contents.created,
        kdf: "pbkdf2-sha256".into(),
        iterations,
        salt: B64.encode(salt),
        nonce: B64.encode(nonce),
        data: B64.encode(&data),
    };
    Ok(serde_json::to_string_pretty(&env)?)
}

/// Opens a backup file. A wrong passphrase and a damaged file look the same.
pub fn open(text: &str, passphrase: &str) -> Result<Contents> {
    let env: Envelope = serde_json::from_str(text).map_err(|_| anyhow!("this is not a Pigeonhole backup"))?;
    ensure!(
        env.app == "Pigeonhole" && env.kind == "backup",
        "this is not a Pigeonhole backup"
    );
    if env.version != 1 || env.kdf != "pbkdf2-sha256" {
        bail!("this backup was made by a newer Pigeonhole: update it first");
    }
    let bad = || anyhow!("this backup is damaged");
    let salt = B64.decode(&env.salt).map_err(|_| bad())?;
    let nonce: [u8; NONCE_LEN] = B64
        .decode(&env.nonce)
        .map_err(|_| bad())?
        .try_into()
        .map_err(|_| bad())?;
    let mut data = B64.decode(&env.data).map_err(|_| bad())?;
    let plain = key_for(passphrase, &salt, env.iterations)?
        .open_in_place(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(b"Pigeonhole backup 1"),
            &mut data,
        )
        .map_err(|_| anyhow!("wrong passphrase, or a damaged backup"))?;
    let contents: Contents = serde_json::from_slice(plain).map_err(|_| bad())?;
    ensure!(
        contents.files.keys().all(|k| allowed(k)),
        "this backup holds files it should not"
    );
    Ok(contents)
}

/// What a backup holds, in words for the person restoring it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Summary {
    pub created: i64,
    pub accounts: Vec<String>,
    pub calendars: Vec<String>,
    pub links: usize,
    pub notes: usize,
    pub snoozed: usize,
}

pub fn summary(c: &Contents) -> Summary {
    let mut s = Summary {
        created: c.created,
        accounts: vec![],
        calendars: vec![],
        links: 0,
        notes: 0,
        snoozed: 0,
    };
    let count = |text: &str| -> usize {
        match serde_json::from_str::<serde_json::Value>(text) {
            Ok(serde_json::Value::Array(a)) => a.len(),
            Ok(serde_json::Value::Object(o)) => o
                .values()
                .map(|v| match v {
                    serde_json::Value::Object(m) => m.len(),
                    serde_json::Value::Array(a) => a.len(),
                    _ => 0,
                })
                .max()
                .unwrap_or(0),
            _ => 0,
        }
    };
    for (path, text) in &c.files {
        let file = path.rsplit('/').next().unwrap_or(path);
        match file {
            "account.toml" => {
                if let Ok(a) = toml::from_str::<crate::account::Account>(text) {
                    s.accounts.push(a.email);
                }
            }
            "tasks.json" => s.links += count(text),
            "notes.json" => s.notes += count(text),
            "snoozed.json" => s.snoozed += count(text),
            "calendar.toml" => {
                if let Ok(cal) = toml::from_str::<crate::calendar::CalendarSettings>(text) {
                    s.calendars = cal.connections.iter().map(|c| c.email.clone()).collect();
                }
            }
            _ => {}
        }
    }
    s
}

/// Writes the backup's files into the configuration folder `root`. Accounts
/// that are not in the backup are left as they are.
pub fn restore(root: &Path, contents: &Contents) -> Result<()> {
    for (rel, text) in &contents.files {
        ensure!(allowed(rel), "this backup holds files it should not");
        crate::files::write_atomic(&root.join(rel), text)?;
    }
    Ok(())
}

/// The name of a backup made at `created` (Unix seconds, UTC).
pub fn file_name(created: i64) -> String {
    let days = created.div_euclid(86_400);
    let secs = created.rem_euclid(86_400);
    // Civil date from days since 1970 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{PREFIX}{y:04}-{m:02}-{d:02}-{:02}{:02}{:02}.{EXTENSION}",
        secs / 3600,
        secs % 3600 / 60,
        secs % 60
    )
}

/// Writes a backup into `folder`, then keeps only the newest [`KEEP`].
pub fn write_to(folder: &Path, contents: &Contents, passphrase: &str, iterations: u32) -> Result<PathBuf> {
    ensure!(folder.is_dir(), "the backup folder {} is not there", folder.display());
    let path = folder.join(file_name(contents.created));
    crate::files::write_atomic(&path, seal(contents, passphrase, iterations)?)?;
    let mut old: Vec<PathBuf> = std::fs::read_dir(folder)?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            let n = p
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            n.starts_with(PREFIX) && n.ends_with(&format!(".{EXTENSION}"))
        })
        .collect();
    old.sort();
    let extra = old.len().saturating_sub(KEEP);
    for p in &old[..extra] {
        std::fs::remove_file(p).ok();
    }
    Ok(path)
}

/// Where and when the automatic backups go; in the main folder, outside the backup.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Config {
    /// Empty: no automatic backups.
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub last_at: i64,
    #[serde(default)]
    pub last_fingerprint: String,
    #[serde(default)]
    pub last_error: String,
}

fn config_path() -> Result<PathBuf> {
    Ok(crate::account::root_dir()?.join("backup.toml"))
}

pub fn load_config() -> Result<Config> {
    let path = config_path()?;
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(toml::from_str(&text).unwrap_or_default()),
        Err(_) => Ok(Config::default()),
    }
}

pub fn save_config(c: &Config) -> Result<()> {
    crate::files::write_atomic(&config_path()?, toml::to_string_pretty(c)?)
}

/// The configuration folder, for the backups.
pub fn root() -> Result<PathBuf> {
    crate::account::root_dir()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pigeonhole-backup-{name}-{}", std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_backup_holds_every_account_and_comes_back_only_with_its_passphrase() {
        let root = tmp("round");
        std::fs::write(
            root.join("account.toml"),
            "server = \"imap.example.com\"\nemail = \"jane@example.com\"\n",
        )
        .unwrap();
        std::fs::write(root.join("tasks.json"), "[{\"a\":1},{\"b\":2}]").unwrap();
        std::fs::write(
            root.join("calendar.toml"),
            "tasks_calendar = \"calendar:google:jane@example.com|tasks\"\n[[connections]]\nprovider = \"gmail\"\nemail = \"jane@example.com\"\n[task_days]\nev1 = \"2026-12-14\"\n",
        )
        .unwrap();
        std::fs::write(root.join("cache.sqlite"), "not mine to back up").unwrap();
        let other = root.join("accounts").join("bob@example.org");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(
            other.join("account.toml"),
            "server = \"imap.example.org\"\nemail = \"bob@example.org\"\n",
        )
        .unwrap();
        std::fs::write(other.join("notes.json"), "{\"next\":{\"x\":\"call back\"}}").unwrap();
        let files = collect(&root).unwrap();
        assert!(!files.contains_key("cache.sqlite"));
        assert_eq!(files.len(), 5);
        let c = Contents {
            created: 1_797_000_000,
            app_version: "3.6.0".into(),
            files,
        };
        let sealed = seal(&c, "correct horse", 1000).unwrap();
        assert!(
            !sealed.contains("jane@example.com"),
            "nothing readable without the passphrase"
        );
        assert!(open(&sealed, "wrong").is_err());
        let back = open(&sealed, "correct horse").unwrap();
        assert_eq!(back, c);
        let s = summary(&back);
        assert_eq!(
            s.accounts,
            ["jane@example.com", "bob@example.org"],
            "the first account first"
        );
        assert_eq!(s.calendars, ["jane@example.com"]);
        assert_eq!((s.links, s.notes), (2, 1));
        // Restored on a new computer.
        let fresh = tmp("fresh");
        restore(&fresh, &back).unwrap();
        assert_eq!(collect(&fresh).unwrap(), c.files);
        let text = std::fs::read_to_string(fresh.join("calendar.toml")).unwrap();
        let cal: crate::calendar::CalendarSettings = toml::from_str(&text).unwrap();
        assert!(cal.has_tasks("calendar:google:jane@example.com", "tasks"));
        assert_eq!(
            cal.task_days["ev1"], "2026-12-14",
            "since when a task waits comes back too"
        );
    }

    #[test]
    fn a_backup_never_writes_outside_the_configuration_folder() {
        for bad in [
            "../evil",
            "accounts/../../x/account.toml",
            "accounts/a/b/account.toml",
            "accounts/.x/account.toml",
            "accounts/a/cache.sqlite",
            "/etc/passwd",
        ] {
            assert!(!allowed(bad), "{bad}");
        }
        assert!(allowed("accounts/bob@example.org/notes.json"));
        let mut files = BTreeMap::new();
        files.insert("../evil".to_string(), "x".to_string());
        let c = Contents {
            created: 0,
            app_version: String::new(),
            files,
        };
        let sealed = seal(&c, "p", 1000).unwrap();
        assert!(open(&sealed, "p").is_err());
        assert!(restore(&tmp("evil"), &c).is_err());
    }

    #[test]
    fn the_folder_keeps_the_newest_backups() {
        let dir = tmp("keep");
        std::fs::write(dir.join("my-own-file.txt"), "stays").unwrap();
        for i in 0..(KEEP as i64 + 3) {
            let c = Contents {
                created: 1_797_000_000 + i * 3600,
                app_version: String::new(),
                files: BTreeMap::new(),
            };
            write_to(&dir, &c, "p", 1000).unwrap();
        }
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        assert_eq!(names.len(), KEEP + 1);
        assert!(names.contains(&"my-own-file.txt".to_string()));
        assert_eq!(
            file_name(1_797_000_000 + 16 * 3600),
            *names.iter().rev().nth(1).unwrap()
        );
        assert_eq!(file_name(0), "Pigeonhole-backup-1970-01-01-000000.pigeonhole-backup");
        assert_eq!(
            file_name(1_797_163_200),
            "Pigeonhole-backup-2026-12-13-120000.pigeonhole-backup"
        );
    }
}
