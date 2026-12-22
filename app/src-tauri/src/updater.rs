//! Installs the newer version found by the daily check (see
//! `kanbanmail_core::updates`). Only the release saved by that check is used,
//! never a link from the interface, and its installer must match GitHub's digest.
//!
//! macOS: the contents of the app in the disk image replace this one's, inside
//! the same app folder (so the icon kept in the Dock still finds it), then the
//! app restarts. When that is not possible (no permission, a quarantined copy) the
//! disk image is opened in Finder instead.
//! Windows: the installer opens and the app closes so that it can be replaced.
//! Linux: a .deb or .rpm is installed by the system's package manager, which asks
//! for the password; an AppImage is replaced by the new one. Then the app restarts.

use kanbanmail_core::{advisories, updates};
use serde::Serialize;

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// One installation at a time.
static INSTALLING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Installed {
    /// The new version is in place: a restart starts it.
    #[cfg_attr(windows, allow(dead_code))]
    Restart,
    /// The disk image is open in Finder, for the user to drag the app.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Opened,
    /// The installer is open and the app is closing.
    #[cfg_attr(not(windows), allow(dead_code))]
    Closing,
}

#[tauri::command]
pub async fn install_update(app: tauri::AppHandle) -> Result<Installed, String> {
    let _one = INSTALLING
        .try_lock()
        .map_err(|_| "The update is already being installed.".to_string())?;
    let release = advisories::load()
        .update
        .filter(|r| updates::newer(&r.version, APP_VERSION))
        .ok_or("No newer version is known.")?;
    let asset = release
        .asset
        .ok_or("This version has no installer for this computer: download it from its page.")?;
    // Saved by an earlier check, perhaps by a copy installed in another way.
    if !updates::installer_suffix(updates::system(), std::env::consts::ARCH).is_some_and(|s| asset.name.ends_with(s)) {
        return Err("The installer found is for another kind of installation: press Check now, then try again.".into());
    }
    #[cfg(not(target_os = "linux"))]
    let dir = std::env::temp_dir().join("Pigeonhole-update");
    #[cfg(target_os = "linux")]
    let dir = linux::download_dir().map_err(|e| format!("{e:#}"))?;
    let path = updates::download(&asset, &dir).await.map_err(|e| format!("{e:#}"))?;
    let installed = tauri::async_runtime::spawn_blocking(move || install(&path))
        .await
        .map_err(|e| e.to_string())??;
    if matches!(installed, Installed::Closing) {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(800)).await;
            app.exit(0);
        });
    }
    Ok(installed)
}

/// Starts the app again (after the new version was put in place).
#[tauri::command]
pub fn restart_app(app: tauri::AppHandle) {
    // macOS: Tauri's restart runs `open -n` while this copy is still running,
    // and a second copy gets its own icon in the Dock. Instead a small waiter
    // opens the app once this one has closed, as if from the Dock or Finder.
    #[cfg(target_os = "macos")]
    if let Ok(bundle) = mac::running_bundle() {
        if mac::reopen_after_exit(&bundle).is_ok() {
            app.exit(0);
            return;
        }
    }
    // Linux: a second copy hands over to the one still running and closes, so
    // here too the new one waits for this one to end.
    #[cfg(target_os = "linux")]
    if let Some(program) = linux::program() {
        if run_after_exit(std::process::id(), &program, None).is_ok() {
            app.exit(0);
            return;
        }
    }
    app.restart();
}

#[cfg(target_os = "macos")]
fn install(dmg: &std::path::Path) -> Result<Installed, String> {
    match mac::replace_app(dmg) {
        Ok(()) => Ok(Installed::Restart),
        Err(e) => {
            eprintln!("update not put in place, opening the disk image: {e:#}");
            std::process::Command::new("open")
                .arg(dmg)
                .spawn()
                .map_err(|e| format!("cannot open the disk image: {e}"))?;
            Ok(Installed::Opened)
        }
    }
}

#[cfg(windows)]
fn install(installer: &std::path::Path) -> Result<Installed, String> {
    std::process::Command::new(installer)
        .spawn()
        .map_err(|e| format!("cannot start the installer: {e}"))?;
    Ok(Installed::Closing)
}

#[cfg(target_os = "linux")]
fn install(package: &std::path::Path) -> Result<Installed, String> {
    let done = match updates::running_appimage() {
        Some(current) => linux::replace_appimage(package, &current),
        None => linux::install_package(package),
    };
    done.map_err(|e| format!("{e:#}"))?;
    let _ = std::fs::remove_file(package);
    Ok(Installed::Restart)
}

/// Runs `program`, with `path` if given, once process `pid` has ended, from a
/// detached shell (both go in as arguments, never into the script).
#[cfg(unix)]
fn run_after_exit(pid: u32, program: &std::path::Path, path: Option<&std::path::Path>) -> anyhow::Result<()> {
    use anyhow::Context;
    use std::os::unix::process::CommandExt;
    let script = format!("while kill -0 {pid} 2>/dev/null; do sleep 0.2; done; exec \"$0\" \"$@\"");
    std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(script)
        .arg(program)
        .args(path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .spawn()
        .context("cannot start the app again")?;
    Ok(())
}

#[cfg(target_os = "linux")]
mod linux {
    use anyhow::{bail, Context, Result};
    use kanbanmail_core::updates;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    /// Only this user can write here. In the shared /tmp someone else could swap
    /// the package after it was checked, and it is installed as administrator.
    pub(super) fn download_dir() -> Result<PathBuf> {
        let dirs = directories::BaseDirs::new().context("no home folder")?;
        let dir = dirs.cache_dir().join("pigeonhole-update");
        fs::create_dir_all(&dir)?;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        Ok(dir)
    }

    /// What starts the app again: the AppImage, or the installed program.
    pub(super) fn program() -> Option<PathBuf> {
        updates::running_appimage().or_else(updates::running_file)
    }

    /// The new AppImage takes the place, and the name, of the one in use, so
    /// what points at it still works.
    pub(super) fn replace_appimage(new: &Path, current: &Path) -> Result<()> {
        // What it points at, when it is a link.
        let current = current.canonicalize()?;
        let folder = current.parent().context("the app has no folder")?;
        let staged = folder.join(".Pigeonhole-update.AppImage");
        // A full copy first: if it fails, nothing has changed.
        let result = fs::copy(new, &staged)
            .and_then(|_| fs::set_permissions(&staged, fs::Permissions::from_mode(0o755)))
            .and_then(|_| fs::rename(&staged, &current));
        if result.is_err() {
            let _ = fs::remove_file(&staged);
        }
        result.with_context(|| format!("cannot replace {}", current.display()))
    }

    /// The command that installs a package, run as administrator.
    pub(super) fn package_command(package: &Path, exists: impl Fn(&str) -> bool) -> Vec<String> {
        let command: &[&str] = if package.extension().is_some_and(|e| e == "deb") {
            // Waits a while when another update is running.
            &["/usr/bin/apt-get", "-o", "DPkg::Lock::Timeout=60", "install", "-y"]
        } else if exists("/usr/bin/dnf") {
            &["/usr/bin/dnf", "install", "-y"]
        } else if exists("/usr/bin/zypper") {
            &[
                "/usr/bin/zypper",
                "--non-interactive",
                "install",
                "--allow-unsigned-rpm",
            ]
        } else {
            &["/usr/bin/rpm", "-U"]
        };
        let mut command: Vec<String> = command.iter().map(|s| s.to_string()).collect();
        command.push(package.display().to_string());
        command
    }

    /// pkexec shows the system's password window.
    pub(super) fn install_package(package: &Path) -> Result<()> {
        let command = package_command(package, |p| Path::new(p).exists());
        let by_hand = || format!("install it from a terminal with: sudo {}", command.join(" "));
        let out = Command::new("pkexec")
            .args(&command)
            .output()
            .with_context(|| format!("the system cannot ask for the password; {}", by_hand()))?;
        match out.status.code() {
            Some(0) => Ok(()),
            Some(126) => bail!("the password was not given"),
            Some(127) => bail!("the system did not allow it; {}", by_hand()),
            _ => {
                let said = String::from_utf8_lossy(&out.stderr);
                let last = said
                    .lines()
                    .rev()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("no reason given");
                bail!("{}; {}", last.trim(), by_hand())
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use anyhow::{Context, Result};
    use std::ffi::OsStr;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    fn run<I, S>(program: &str, args: I) -> Result<String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let out = Command::new(program)
            .args(args)
            .output()
            .with_context(|| format!("cannot run {program}"))?;
        anyhow::ensure!(
            out.status.success(),
            "{program} failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    fn bundle_id(app: &Path) -> Result<String> {
        run(
            "/usr/libexec/PlistBuddy",
            [
                OsStr::new("-c"),
                OsStr::new("Print :CFBundleIdentifier"),
                app.join("Contents/Info.plist").as_os_str(),
            ],
        )
    }

    /// The .app this process runs from.
    pub(super) fn running_bundle() -> Result<PathBuf> {
        let exe = std::env::current_exe()?;
        let bundle = exe
            .ancestors()
            .nth(3)
            .filter(|p| p.extension() == Some(OsStr::new("app")))
            .context("not running from an app bundle")?;
        anyhow::ensure!(
            !bundle.to_string_lossy().contains("/AppTranslocation/"),
            "running from a quarantined copy"
        );
        Ok(bundle.to_path_buf())
    }

    /// Opens `bundle` with Launch Services once this process has ended: a
    /// detached shell waits for it (the path goes in as `$0`, never in the script).
    pub(super) fn reopen_after_exit(bundle: &Path) -> Result<()> {
        super::run_after_exit(std::process::id(), Path::new("/usr/bin/open"), Some(bundle))
    }

    pub fn replace_app(dmg: &Path) -> Result<()> {
        let bundle = running_bundle()?;
        let parent = bundle.parent().context("the app has no folder")?;
        let mount = std::env::temp_dir().join(format!("Pigeonhole-mount-{}", std::process::id()));
        fs::create_dir_all(&mount)?;
        run(
            "hdiutil",
            [
                OsStr::new("attach"),
                OsStr::new("-nobrowse"),
                OsStr::new("-readonly"),
                OsStr::new("-noautoopen"),
                OsStr::new("-mountpoint"),
                mount.as_os_str(),
                dmg.as_os_str(),
            ],
        )?;
        let result = swap(&mount, &bundle, parent);
        if result.is_ok() {
            // Finder, the Dock and Launch Services read the new version (icon, name, version).
            let _ = run(
                "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
                [OsStr::new("-f"), bundle.as_os_str()],
            );
            let _ = run("touch", [bundle.as_os_str()]);
        }
        let _ = run(
            "hdiutil",
            [OsStr::new("detach"), OsStr::new("-force"), mount.as_os_str()],
        );
        let _ = fs::remove_dir(&mount);
        result
    }

    pub(super) fn swap(mount: &Path, bundle: &Path, parent: &Path) -> Result<()> {
        let source = fs::read_dir(mount)?
            .flatten()
            .map(|e| e.path())
            .find(|p| p.extension() == Some(OsStr::new("app")))
            .context("no app in the disk image")?;
        anyhow::ensure!(
            bundle_id(&source)? == bundle_id(bundle)?,
            "the disk image holds another app"
        );
        // The app's folder stays the same folder and only its Contents change:
        // the Dock and Finder follow a folder, not its name, and a new folder
        // left the icon kept in the Dock pointing at the deleted one.
        let staged = parent.join(".Pigeonhole-update.app");
        let old = parent.join(".Pigeonhole-old-Contents");
        let _ = fs::remove_dir_all(&staged);
        let _ = fs::remove_dir_all(&old);
        // A full copy first: if it fails, nothing has changed.
        if let Err(e) = run("ditto", [source.as_os_str(), staged.as_os_str()]) {
            let _ = fs::remove_dir_all(&staged);
            return Err(e);
        }
        let contents = bundle.join("Contents");
        fs::rename(&contents, &old).context("cannot move the old version")?;
        if let Err(e) = fs::rename(staged.join("Contents"), &contents) {
            let _ = fs::rename(&old, &contents);
            let _ = fs::remove_dir_all(&staged);
            return Err(e).context("cannot put the new version in place");
        }
        let _ = fs::remove_dir_all(&staged);
        let _ = fs::remove_dir_all(&old);
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::path::Path;

    #[cfg(target_os = "macos")]
    fn fake_app(dir: &Path, id: &str, marker: &str) {
        fs::create_dir_all(dir.join("Contents/MacOS")).unwrap();
        fs::write(
            dir.join("Contents/Info.plist"),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{id}</string></dict></plist>"#
            ),
        )
        .unwrap();
        fs::write(dir.join("Contents/MacOS/marker"), marker).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_new_version_fills_the_same_app_folder_and_another_app_never_does() {
        let root = std::env::temp_dir().join(format!("pigeonhole-swap-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let (image, apps) = (root.join("image"), root.join("Applications"));
        let installed = apps.join("Pigeonhole.app");
        fake_app(&installed, "com.example.pigeonhole", "old");

        fake_app(&image.join("Other.app"), "com.example.other", "intruder");
        assert!(super::mac::swap(&image, &installed, &apps).is_err());
        assert_eq!(
            fs::read_to_string(installed.join("Contents/MacOS/marker")).unwrap(),
            "old"
        );

        fs::remove_dir_all(&image).unwrap();
        fake_app(&image.join("Pigeonhole.app"), "com.example.pigeonhole", "new");
        let folder = |p: &Path| std::os::unix::fs::MetadataExt::ino(&fs::metadata(p).unwrap());
        let before = folder(&installed);
        super::mac::swap(&image, &installed, &apps).unwrap();
        assert_eq!(
            fs::read_to_string(installed.join("Contents/MacOS/marker")).unwrap(),
            "new"
        );
        assert_eq!(folder(&installed), before, "the same app folder, as the Dock knows it");
        let inside: Vec<_> = fs::read_dir(&installed)
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert_eq!(
            inside,
            vec![std::ffi::OsString::from("Contents")],
            "nothing else in the app folder"
        );
        let left: Vec<_> = fs::read_dir(&apps).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(
            left,
            vec![std::ffi::OsString::from("Pigeonhole.app")],
            "no copies left behind"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn the_app_is_opened_again_only_after_this_one_has_closed() {
        let root = std::env::temp_dir().join(format!("pigeonhole-reopen-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let opened = root.join("opened 'quoted' $(app)");
        let mut running = std::process::Command::new("/bin/sleep").arg("1").spawn().unwrap();
        super::run_after_exit(running.id(), Path::new("/usr/bin/touch"), Some(&opened)).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(500));
        assert!(!opened.exists(), "not while the old copy runs");
        running.wait().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(800));
        assert!(opened.exists(), "once it has closed, with the path as it is");
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_new_appimage_takes_the_place_and_name_of_the_old_one() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("pigeonhole-appimage-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let apps = root.join("apps");
        fs::create_dir_all(&apps).unwrap();
        let (new, current, link) = (root.join("new"), apps.join("Mail.AppImage"), root.join("link"));
        fs::write(&new, "new").unwrap();
        fs::write(&current, "old").unwrap();
        std::os::unix::fs::symlink(&current, &link).unwrap();
        super::linux::replace_appimage(&new, &link).unwrap();
        assert_eq!(fs::read_to_string(&current).unwrap(), "new");
        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(fs::metadata(&current).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(fs::read_dir(&apps).unwrap().count(), 1, "no copies left behind");
        // A download that is gone leaves the app as it is.
        assert!(super::linux::replace_appimage(&root.join("missing"), &current).is_err());
        assert_eq!(fs::read_to_string(&current).unwrap(), "new");
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn each_distribution_installs_with_its_own_package_manager() {
        let command = |file: &str, has: &str| super::linux::package_command(Path::new(file), |p| p == has).join(" ");
        assert_eq!(
            command("/c/P_1_amd64.deb", ""),
            "/usr/bin/apt-get -o DPkg::Lock::Timeout=60 install -y /c/P_1_amd64.deb"
        );
        assert_eq!(command("/c/P.rpm", "/usr/bin/dnf"), "/usr/bin/dnf install -y /c/P.rpm");
        assert_eq!(
            command("/c/P.rpm", "/usr/bin/zypper"),
            "/usr/bin/zypper --non-interactive install --allow-unsigned-rpm /c/P.rpm"
        );
        assert_eq!(command("/c/P.rpm", ""), "/usr/bin/rpm -U /c/P.rpm");
    }
}
