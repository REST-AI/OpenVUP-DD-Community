use std::{
    path::PathBuf,
    process::{Command, Stdio},
};
use tauri::WebviewWindow;

// Installation paths come from the OS, never workbench input or PATH.
#[cfg(windows)]
fn installed() -> Option<PathBuf> {
    use winreg::{
        enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
        RegKey,
    };
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        let root = RegKey::predef(hive);
        for (key, value) in [
            (r"Software\openvup\OpenVUP Danmaku", ""),
            (
                r"Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenVUP Danmaku",
                "InstallLocation",
            ),
        ] {
            if let Ok(dir) = root
                .open_subkey(key)
                .and_then(|k| k.get_value::<String, _>(value))
            {
                let exe = PathBuf::from(dir.trim_matches('"')).join("openvup-danmaku.exe");
                if matches!(exe.components().next(), Some(std::path::Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_)))
                    && exe.is_absolute()
                    && exe.is_file()
                {
                    return Some(exe);
                }
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn installed() -> Option<PathBuf> {
    let mut dirs = vec![PathBuf::from("/Applications")];
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(home).join("Applications"));
    }
    dirs.into_iter()
        .map(|dir| dir.join("OpenVUP Danmaku.app/Contents/MacOS/openvup-danmaku"))
        .find(|p| p.is_absolute() && p.is_file())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn installed() -> Option<PathBuf> {
    None
}

fn valid_ticket(ticket: &str) -> bool {
    ticket.len() == 32
        && ticket
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[tauri::command]
pub(crate) fn dd_open_danmaku(window: WebviewWindow, ticket: String) -> Result<(), String> {
    if !valid_ticket(&ticket)
        || !window.url().is_ok_and(|url| match window.label() {
            "main" => super::local_page(&url),
            "danmaku-wall" => super::danmaku_wall_url(&url),
            _ => false,
        })
    {
        return Err("当前窗口无法打开弹幕机。".into());
    }
    let exe = installed().ok_or("未找到本机 OpenVUP 弹幕机，请先安装。")?;
    let mut child = Command::new(&exe)
        .arg(format!("--dd-handoff={ticket}"))
        .current_dir(exe.parent().ok_or("弹幕机安装目录无效。")?)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法启动弹幕机，请检查安装。")?;
    // Returning here only means launched. The web UI waits for a separate receipt.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn accepts_only_fixed_lower_hex() {
        let good = "0123456789abcdef0123456789abcdef";
        assert!(super::valid_ticket(good));
        for bad in [
            "",
            &good[..31],
            &good.to_uppercase(),
            &format!("{good} --debug"),
        ] {
            assert!(!super::valid_ticket(bad));
        }
    }
}
