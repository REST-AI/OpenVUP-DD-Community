//! NSIS /S cannot request elevation. Its registered destination must be the
//! installation that is actually running. No path is accepted from the WebView.
use super::{stable_version, Update};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

const HANDOFF: &str = "pending-update-version";

// Best effort only. This marker cannot authorize a download or supply any
// installer input. The only bytes written are a canonical stable version.
pub(super) fn save_handoff(data: &Path, version: &str) -> Option<PathBuf> {
    stable_version(version)?;
    let path = data.join(HANDOFF);
    let mut file = fs::File::create_new(&path).ok()?;
    if file.write_all(version.as_bytes()).is_err() {
        drop(file);
        clear_handoff(Some(path));
        return None;
    }
    Some(path)
}

pub(super) fn clear_handoff(marker: Option<PathBuf>) {
    if let Some(path) = marker {
        let _ = fs::remove_file(path);
    }
}

pub(super) fn take_handoff(data: &Path, current: &str) -> Option<String> {
    let path = data.join(HANDOFF);
    let meta = path.symlink_metadata().ok()?;
    let value = if meta.is_file() && meta.len() <= 17 {
        // 65535.65535.65535
        fs::read_to_string(&path).ok()
    } else {
        None
    };
    // Consume on startup even after success or malformed data. A cleanup
    // error must not keep showing the same warning on every launch.
    fs::remove_file(path).ok()?;
    let target = value?;
    (stable_version(&target)? > stable_version(current)?).then_some(target)
}

pub(super) fn resume_notice(
    unfinished: Option<String>,
    candidate: Option<Update>,
) -> Option<Update> {
    let mut update = candidate?;
    if unfinished.as_deref() == Some(&update.version) {
        let notes = update.body.take().unwrap_or_default();
        update.body = Some(format!("上次安装未完成，可以重新尝试更新。\n{notes}"));
    }
    Some(update)
}

#[cfg(windows)]
fn registered_destination() -> Result<(PathBuf, winreg::RegKey), super::Failure> {
    use std::path::{Component, Prefix};
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};

    let fail = |_| super::Failure::Destination;
    let user = RegKey::predef(HKEY_CURRENT_USER);
    // Tauri's current-user NSIS installer restores the product key's default
    // value. Its uninstall entry quotes the same directory in InstallLocation.
    let destination: String = user
        .open_subkey(r"Software\openvup\OpenVUP DD")
        .and_then(|k| k.get_value(""))
        .map_err(fail)?;
    let uninstall = user
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenVUP DD")
        .map_err(fail)?;
    let registered: String = uninstall.get_value("InstallLocation").map_err(fail)?;
    let dir = Path::new(&destination);
    if !dir.is_absolute()
        || !matches!(dir.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
        || dir.components().any(|part| part == Component::ParentDir)
        || dir.parent().is_none()
        || !same_directory(&destination, &registered)
    {
        return Err(super::Failure::Destination);
    }
    Ok((dir.to_owned(), uninstall))
}

#[cfg(windows)]
pub(super) fn check() -> Result<(), super::Failure> {
    let (dir, _) = registered_destination()?;
    let running = std::env::current_exe().map_err(|_| super::Failure::Destination)?;
    writable_install(&dir, &running)
        .then_some(())
        .ok_or(super::Failure::Destination)
}

#[cfg(windows)]
pub(super) fn current_install() -> Option<PathBuf> {
    let (dir, uninstall) = registered_destination().ok()?;
    let version: String = uninstall.get_value("DisplayVersion").ok()?;
    (version == env!("CARGO_PKG_VERSION") && installed_copy(&dir, &std::env::current_exe().ok()?))
        .then_some(dir)
}

fn same_directory(destination: &str, registered: &str) -> bool {
    let registered = registered
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(registered);
    destination
        .trim_end_matches('\\')
        .eq_ignore_ascii_case(registered.trim_end_matches('\\'))
}

fn installed_copy(dir: &Path, running: &Path) -> bool {
    let exe = dir.join("openvup-dd.exe");
    if !exe
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && !m.permissions().readonly())
    {
        return false;
    }
    // A portable copy must never silently replace the user's registered DD.
    // Resolve both paths before touching the destination, including junctions
    // and the extended-length path prefix used by Windows.
    let (Ok(installed), Ok(active)) = (exe.canonicalize(), running.canonicalize()) else {
        return false;
    };
    installed == active
}

fn writable_install(dir: &Path, running: &Path) -> bool {
    if !installed_copy(dir, running) {
        return false;
    }
    // A directory's read-only attribute does not establish effective access
    // under Windows ACLs. Only create and remove our own exclusive probe.
    let probe = dir.join(format!(".dd-update-{}.tmp", uuid::Uuid::new_v4()));
    let Ok(file) = fs::File::create_new(&probe) else {
        return false;
    };
    drop(file);
    fs::remove_file(&probe).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handoff_contains_only_a_version_and_is_consumed_once() {
        let dir = std::env::temp_dir().join(format!("dd-resume-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let marker = dir.join(HANDOFF);
        save_handoff(&dir, "1.10.0").unwrap();
        assert_eq!(fs::read(&marker).unwrap(), b"1.10.0");
        assert_eq!(take_handoff(&dir, "1.9.9").as_deref(), Some("1.10.0"));
        assert_eq!(take_handoff(&dir, "1.9.9"), None);
        for current in ["1.10.0", "2.0.0", "invalid"] {
            save_handoff(&dir, "1.10.0").unwrap();
            assert_eq!(take_handoff(&dir, current), None);
            assert!(!marker.exists());
        }
        clear_handoff(save_handoff(&dir, "1.10.0")); // NSIS failed to start.
        assert_eq!(take_handoff(&dir, "1.9.9"), None);
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn malformed_or_inaccessible_markers_are_ignored() {
        let dir = std::env::temp_dir().join(format!("dd-invalid-{}", uuid::Uuid::new_v4()));
        assert!(save_handoff(&dir, "2.0.0").is_none());
        fs::create_dir(&dir).unwrap();
        let marker = dir.join(HANDOFF);
        for bad in [
            "",
            "2.00.0",
            "2.0.0\n",
            "2.0.0-rc",
            "2.0.0/anything",
            "65536.65536.65536.1",
        ] {
            assert!(save_handoff(&dir, bad).is_none());
            fs::write(&marker, bad).unwrap();
            assert_eq!(take_handoff(&dir, "1.0.0"), None);
            assert!(!marker.exists());
        }
        fs::create_dir(&marker).unwrap();
        assert!(save_handoff(&dir, "2.0.0").is_none());
        assert_eq!(take_handoff(&dir, "1.0.0"), None);
        fs::remove_dir(marker).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn checks_the_registered_directory_without_requiring_a_particular_drive() {
        assert!(same_directory(r"F:\Games\DD", r#""f:\games\DD""#));
        assert!(same_directory(
            r"C:\Users\玩家\OpenVUP DD",
            r"C:\Users\玩家\OpenVUP DD\"
        ));
        assert!(!same_directory(r"E:\DD", r#""E:\DD-older""#));
        assert!(!same_directory(r"E:\DD", r#""E:\DD"#));
    }

    #[test]
    fn write_probe_requires_an_install_and_leaves_existing_files_untouched() {
        let dir = std::env::temp_dir().join(format!("dd-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let exe = dir.join("openvup-dd.exe");
        assert!(!writable_install(&dir, &exe));
        fs::write(&exe, b"unchanged").unwrap();
        assert!(writable_install(
            &dir,
            &dir.join(".").join("openvup-dd.exe")
        ));
        assert_eq!(fs::read(&exe).unwrap(), b"unchanged");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_file(exe).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn another_copy_cannot_replace_the_registered_install() {
        let dir = std::env::temp_dir().join(format!("dd-path-test-{}", uuid::Uuid::new_v4()));
        let portable = dir.join("portable");
        fs::create_dir(&dir).unwrap();
        fs::create_dir(&portable).unwrap();
        let registered = dir.join("openvup-dd.exe");
        let copy = portable.join("openvup-dd.exe");
        fs::write(&registered, b"same bytes").unwrap();
        assert!(!writable_install(&dir, &copy));
        fs::copy(&registered, &copy).unwrap();
        assert!(!writable_install(&dir, &copy));
        assert!(!writable_install(&portable, &registered));
        assert!(writable_install(&dir, &registered.canonicalize().unwrap()));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_file(copy).unwrap();
        fs::remove_file(registered).unwrap();
        fs::remove_dir(portable).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
