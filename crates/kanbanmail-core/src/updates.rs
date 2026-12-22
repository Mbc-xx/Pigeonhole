//! New versions of the app, as published on GitHub. The check asks the GitHub API
//! for the latest release (nothing about the user is sent); the installer is
//! downloaded only from this repository's releases and is used only when its
//! SHA-256 matches the digest GitHub lists for it.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const REPO: &str = "Mbc-xx/Pigeonhole";
const LATEST: &str = "https://api.github.com/repos/Mbc-xx/Pigeonhole/releases/latest";
/// Installers come only from here (GitHub then redirects to its file storage).
const DOWNLOADS: &str = "https://github.com/Mbc-xx/Pigeonhole/releases/download/";
/// Far above the size of an installer: anything bigger is not one of ours.
const MAX_SIZE: u64 = 300 * 1024 * 1024;
/// How much of the release notes is kept for the bell.
const NOTES_MAX: usize = 1500;

/// The installer of a release for this computer.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Asset {
    pub name: String,
    pub url: String,
    pub size: u64,
    /// Lowercase hex, from GitHub's "sha256:…" digest.
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Release {
    /// Without the leading "v".
    pub version: String,
    /// The release page on GitHub.
    pub page: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub published: String,
    /// None when the release has no installer for this system (or no digest for it).
    #[serde(default)]
    pub asset: Option<Asset>,
}

/// The system whose installer this copy of the app needs, for `installer_suffix`:
/// on Linux it depends on how the app was installed.
pub fn system() -> &'static str {
    #[cfg(target_os = "linux")]
    return linux_package();
    #[cfg(not(target_os = "linux"))]
    std::env::consts::OS
}

/// The file this process runs from. After an update Linux adds " (deleted)" to it.
#[cfg(target_os = "linux")]
pub fn running_file() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let text = exe.to_str()?;
    Some(PathBuf::from(text.strip_suffix(" (deleted)").unwrap_or(text)))
}

/// The AppImage this process runs from. Its variables are inherited by the
/// programs it starts, so they count only when this one is inside it.
#[cfg(target_os = "linux")]
pub fn running_appimage() -> Option<PathBuf> {
    let inside = std::env::var_os("APPDIR").filter(|d| !d.is_empty())?;
    running_file()?.starts_with(inside).then_some(())?;
    std::env::var_os("APPIMAGE").map(PathBuf::from).filter(|p| p.is_file())
}

/// Asked once: the package manager that owns the running file does not change.
#[cfg(target_os = "linux")]
fn linux_package() -> &'static str {
    static KIND: std::sync::OnceLock<&str> = std::sync::OnceLock::new();
    KIND.get_or_init(|| {
        let owned = |program: &str, query: &str| {
            running_file().is_some_and(|exe| {
                std::process::Command::new(program)
                    .arg(query)
                    .arg(exe)
                    .output()
                    .is_ok_and(|o| o.status.success())
            })
        };
        if running_appimage().is_some() {
            "linux-appimage"
        } else if owned("dpkg-query", "-S") {
            "linux-deb"
        } else if owned("rpm", "-qf") {
            "linux-rpm"
        } else {
            // Built from source, for example: only the release page is offered.
            "linux"
        }
    })
}

/// The end of the installer's name for a system (see `system`) and processor
/// (`std::env::consts::ARCH`).
pub fn installer_suffix(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Some("_aarch64.dmg"),
        ("macos", "x86_64") => Some("_x64.dmg"),
        ("windows", "x86_64") => Some("_x64-setup.exe"),
        ("windows", "aarch64") => Some("_arm64-setup.exe"),
        ("linux-deb", "x86_64") => Some("_amd64.deb"),
        ("linux-deb", "aarch64") => Some("_arm64.deb"),
        ("linux-rpm", "x86_64") => Some(".x86_64.rpm"),
        ("linux-rpm", "aarch64") => Some(".aarch64.rpm"),
        ("linux-appimage", "x86_64") => Some("_amd64.AppImage"),
        ("linux-appimage", "aarch64") => Some("_aarch64.AppImage"),
        _ => None,
    }
}

/// "2.20.0" → [2, 20, 0]; None for anything else (a pre-release among them).
fn parts(version: &str) -> Option<Vec<u64>> {
    let v = version.trim().trim_start_matches('v');
    let p: Option<Vec<u64>> = v.split('.').map(|n| n.parse().ok()).collect();
    p.filter(|p| !p.is_empty() && p.len() <= 4)
}

/// `candidate` is a later version than `running`.
pub fn newer(candidate: &str, running: &str) -> bool {
    match (parts(candidate), parts(running)) {
        (Some(mut a), Some(mut b)) => {
            let n = a.len().max(b.len());
            a.resize(n, 0);
            b.resize(n, 0);
            a > b
        }
        _ => false,
    }
}

/// A release as the GitHub API describes it, with the installer for this system.
pub fn parse_release(v: &Value, os: &str, arch: &str) -> Option<Release> {
    if v["draft"].as_bool() == Some(true) || v["prerelease"].as_bool() == Some(true) {
        return None;
    }
    let version = v["tag_name"].as_str()?.trim_start_matches('v').to_string();
    parts(&version)?;
    let page = v["html_url"].as_str().unwrap_or_default();
    let page = if page.starts_with(&format!("https://github.com/{REPO}/releases/")) {
        page.to_string()
    } else {
        format!("https://github.com/{REPO}/releases/tag/v{version}")
    };
    let mut notes: String = v["body"].as_str().unwrap_or_default().to_string();
    if notes.len() > NOTES_MAX {
        let mut end = NOTES_MAX;
        while !notes.is_char_boundary(end) {
            end -= 1;
        }
        notes.truncate(end);
        notes.push('…');
    }
    let suffix = installer_suffix(os, arch);
    let asset = v["assets"].as_array().and_then(|list| {
        list.iter().find_map(|a| {
            let name = a["name"].as_str()?;
            if !suffix.is_some_and(|s| name.ends_with(s)) || !safe_name(name) {
                return None;
            }
            let url = a["browser_download_url"].as_str()?;
            if !url.starts_with(DOWNLOADS) {
                return None;
            }
            let sha256 = a["digest"].as_str()?.strip_prefix("sha256:")?.to_ascii_lowercase();
            if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            let size = a["size"].as_u64()?;
            (size > 0 && size <= MAX_SIZE).then(|| Asset {
                name: name.to_string(),
                url: url.to_string(),
                size,
                sha256,
            })
        })
    });
    Some(Release {
        version,
        page,
        notes,
        published: v["published_at"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(10)
            .collect(),
        asset,
    })
}

/// A file name that is only a file name.
fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name.len() <= 100
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// The latest release published on GitHub.
pub async fn latest() -> Result<Release> {
    let reply = crate::advisories::http()?
        .get(LATEST)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .context("GitHub could not be reached")?;
    anyhow::ensure!(reply.status().is_success(), "GitHub answered {}", reply.status());
    let v: Value = serde_json::from_slice(&reply.bytes().await?)?;
    parse_release(&v, system(), std::env::consts::ARCH).context("GitHub's answer is not a release")
}

/// The bytes are the installer GitHub lists.
pub fn verify(bytes: &[u8], asset: &Asset) -> Result<()> {
    anyhow::ensure!(bytes.len() as u64 == asset.size, "the download is incomplete");
    let sum = format!("{:x}", Sha256::digest(bytes));
    anyhow::ensure!(
        sum == asset.sha256,
        "the downloaded file does not match the one published"
    );
    Ok(())
}

/// Downloads the installer into `dir` and checks it; returns its path.
pub async fn download(asset: &Asset, dir: &Path) -> Result<PathBuf> {
    anyhow::ensure!(
        asset.url.starts_with(DOWNLOADS) && safe_name(&asset.name),
        "not an installer of Pigeonhole"
    );
    let reply = crate::advisories::http_slow()?
        .get(&asset.url)
        .send()
        .await
        .context("GitHub could not be reached")?;
    anyhow::ensure!(reply.status().is_success(), "GitHub answered {}", reply.status());
    anyhow::ensure!(
        reply.content_length().is_none_or(|n| n <= MAX_SIZE),
        "the file is too big"
    );
    let bytes = reply.bytes().await.context("the download stopped")?;
    verify(&bytes, asset)?;
    std::fs::create_dir_all(dir)?;
    let path = dir.join(&asset.name);
    std::fs::write(&path, &bytes).with_context(|| format!("cannot write {}", path.display()))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SUM: &str = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"; // "test"

    fn release(tag: &str) -> Value {
        json!({
            "tag_name": tag,
            "html_url": format!("https://github.com/Mbc-xx/Pigeonhole/releases/tag/{tag}"),
            "body": "## What's new\n- Thinner scrollbars",
            "published_at": "2026-12-01T10:00:00Z",
            "draft": false, "prerelease": false,
            "assets": [
                { "name": "Pigeonhole_2.21.0_aarch64.dmg", "size": 4, "digest": format!("sha256:{SUM}"),
                  "browser_download_url": "https://github.com/Mbc-xx/Pigeonhole/releases/download/v2.21.0/Pigeonhole_2.21.0_aarch64.dmg" },
                { "name": "Pigeonhole_2.21.0_x64-setup.exe", "size": 4, "digest": format!("sha256:{SUM}"),
                  "browser_download_url": "https://github.com/Mbc-xx/Pigeonhole/releases/download/v2.21.0/Pigeonhole_2.21.0_x64-setup.exe" }
            ]
        })
    }

    #[test]
    fn versions_compare_by_number_not_by_text() {
        assert!(newer("2.20.0", "2.19.2"));
        assert!(newer("v2.10.0", "2.9.9"));
        assert!(newer("3.0", "2.99.99"));
        assert!(!newer("2.20.0", "2.20.0"));
        assert!(!newer("2.19.9", "2.20.0"));
        assert!(!newer("2.21.0-beta.1", "2.20.0"), "a pre-release is never offered");
        assert!(!newer("garbage", "2.20.0"));
    }

    #[test]
    fn each_system_gets_its_own_installer() {
        let mac = parse_release(&release("v2.21.0"), "macos", "aarch64").unwrap();
        assert_eq!(mac.version, "2.21.0");
        assert_eq!(mac.published, "2026-12-01");
        assert_eq!(mac.asset.as_ref().unwrap().name, "Pigeonhole_2.21.0_aarch64.dmg");
        assert_eq!(mac.asset.unwrap().sha256, SUM);
        let win = parse_release(&release("v2.21.0"), "windows", "x86_64").unwrap();
        assert_eq!(win.asset.unwrap().name, "Pigeonhole_2.21.0_x64-setup.exe");
        assert!(parse_release(&release("v2.21.0"), "linux-deb", "x86_64")
            .unwrap()
            .asset
            .is_none());
    }

    #[test]
    fn linux_gets_the_package_it_was_installed_from() {
        // The names the Linux workflow gives them.
        let names = [
            "Pigeonhole_2.21.0_amd64.deb",
            "Pigeonhole_2.21.0_arm64.deb",
            "Pigeonhole-2.21.0-1.x86_64.rpm",
            "Pigeonhole-2.21.0-1.aarch64.rpm",
            "Pigeonhole_2.21.0_amd64.AppImage",
            "Pigeonhole_2.21.0_aarch64.AppImage",
        ];
        let mut v = release("v2.21.0");
        for name in names {
            v["assets"].as_array_mut().unwrap().push(json!({
                "name": name, "size": 4, "digest": format!("sha256:{SUM}"),
                "browser_download_url": format!("{DOWNLOADS}v2.21.0/{name}")
            }));
        }
        let mut offered = Vec::new();
        for system in ["linux-deb", "linux-rpm", "linux-appimage"] {
            for arch in ["x86_64", "aarch64"] {
                offered.push(parse_release(&v, system, arch).unwrap().asset.unwrap().name);
            }
        }
        assert_eq!(offered, names);
        assert!(parse_release(&v, "linux", "x86_64").unwrap().asset.is_none());
    }

    #[test]
    fn installers_from_elsewhere_or_without_a_digest_are_not_offered() {
        let mut v = release("v2.21.0");
        v["assets"][0]["browser_download_url"] = json!("https://example.com/Pigeonhole_2.21.0_aarch64.dmg");
        assert!(parse_release(&v, "macos", "aarch64").unwrap().asset.is_none());
        let mut v = release("v2.21.0");
        v["assets"][0]["digest"] = Value::Null;
        assert!(parse_release(&v, "macos", "aarch64").unwrap().asset.is_none());
        let mut v = release("v2.21.0");
        v["assets"][0]["name"] = json!("../../evil_aarch64.dmg");
        assert!(parse_release(&v, "macos", "aarch64").unwrap().asset.is_none());
        let mut v = release("v2.21.0");
        v["html_url"] = json!("https://evil.example/");
        assert_eq!(
            parse_release(&v, "macos", "aarch64").unwrap().page,
            "https://github.com/Mbc-xx/Pigeonhole/releases/tag/v2.21.0"
        );
        let mut v = release("v2.21.0");
        v["prerelease"] = json!(true);
        assert!(parse_release(&v, "macos", "aarch64").is_none());
    }

    #[test]
    fn a_download_is_used_only_if_it_matches_the_published_digest() {
        let asset = parse_release(&release("v2.21.0"), "macos", "aarch64")
            .unwrap()
            .asset
            .unwrap();
        assert!(verify(b"test", &asset).is_ok());
        assert!(verify(b"tesT", &asset).is_err());
        assert!(verify(b"tes", &asset).is_err());
    }

    /// Asks GitHub for real: `cargo test -p kanbanmail-core live_latest -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn live_latest() {
        let r = latest().await.unwrap();
        println!("{} {} {:?}", r.version, r.page, r.asset);
        let asset = r.asset.expect("the latest release has an installer for this computer");
        let dir = std::env::temp_dir().join("pigeonhole-live-download");
        let path = download(&asset, &dir).await.unwrap();
        println!("downloaded and checked: {}", path.display());
        let _ = std::fs::remove_dir_all(dir);
    }
}
