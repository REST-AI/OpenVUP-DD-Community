fn main() {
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
        "dd_account_send",
    ];
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("生成桌面权限");
}
