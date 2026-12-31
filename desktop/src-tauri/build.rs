fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        windows_assets();
    }
    const COMMANDS: &[&str] = &[
        "dd_update_snapshot",
        "dd_update_respond",
        "dd_open_danmaku",
        "dd_window_action",
        "dd_clip_library",
        "dd_account_status",
        "dd_account_list",
        "dd_account_select",
        "dd_account_add",
        "dd_account_action",
        "dd_account_followings",
        "dd_account_emotes",
        "dd_account_danmaku_text_limit",
        "dd_account_playback",
        "dd_account_send_authorization",
        "dd_commerce",
        "dd_sc_review",
        "dd_account_send",
    ];
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("生成桌面权限");
}

// Both lists come from the build, never from a writable file in the installation.
fn windows_assets() {
    use sha2::{Digest, Sha256};
    use std::{collections::BTreeSet, env, fs, path::Path};

    println!("cargo:rerun-if-changed=payload");
    println!("cargo:rerun-if-changed=nsis/assets.sha256");
    let payload = Path::new("payload");
    let mut current = Vec::new();
    let mut in_use = BTreeSet::new();
    let mut old = Vec::new();
    if payload.join("pages/index.html").is_file() && payload.join("service.mjs").is_file() {
        let mut paths = vec![payload.join("pages"), payload.join("service.mjs")];
        while let Some(path) = paths.pop() {
            let kind = path.symlink_metadata().unwrap().file_type();
            if kind.is_dir() {
                paths.extend(
                    fs::read_dir(path)
                        .unwrap()
                        .map(|entry| entry.unwrap().path()),
                );
                continue;
            }
            assert!(kind.is_file(), "unexpected Windows payload entry");
            let name = path
                .strip_prefix(payload)
                .unwrap()
                .to_str()
                .unwrap()
                .replace('\\', "/");
            let data = fs::read(&path).unwrap();
            in_use.insert(
                path.file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .to_ascii_lowercase(),
            );
            // Also protect explicit references, even if an input is missing from the bundle.
            if let Ok(text) = std::str::from_utf8(&data) {
                for word in text.split(|c: char| !c.is_ascii_alphanumeric() && !"-_.".contains(c)) {
                    if word.contains('-') && word.contains('.') {
                        in_use.insert(word.to_ascii_lowercase());
                    }
                }
            }
            current.push((
                name,
                data.len() as u64,
                format!("{:x}", Sha256::digest(&data)),
            ));
        }
        current.sort();
        for row in include_str!("nsis/assets.sha256")
            .lines()
            .filter(|s| !s.starts_with('#'))
        {
            let mut fields = row.split_whitespace();
            let hash = fields.next().unwrap();
            let size = fields.next().unwrap().parse::<u64>().unwrap();
            let name = fields.next().unwrap();
            assert!(
                fields.next().is_none()
                    && hash.len() == 64
                    && hash.bytes().all(|b| b.is_ascii_hexdigit())
            );
            assert!(
                name.contains('-')
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            );
            if !in_use.contains(&name.to_ascii_lowercase()) {
                old.push((name, size, hash));
            }
        }
    }
    let out = env::var_os("OUT_DIR").unwrap();
    fs::write(
        Path::new(&out).join("assets.rs"),
        format!("(&{current:?}, &{old:?})"),
    )
    .unwrap();
}
