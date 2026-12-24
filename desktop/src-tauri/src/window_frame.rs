use tauri::WebviewWindow;

fn allowed(label: &str, url: &tauri::Url) -> bool {
    matches!(label, "main" | "danmaku-wall") && super::local_page(url)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum WindowAction {
    Attach,
    SystemFrame,
    IsMaximized,
    Drag,
    Minimize,
    ToggleMaximize,
    Close,
}

// Never accept a window label from JS. In particular, closing the wall cannot
// target the main window, an account webview or the service recovery window.
#[tauri::command]
pub(crate) async fn dd_window_action(
    window: WebviewWindow,
    action: WindowAction,
) -> Result<bool, String> {
    if !window.url().is_ok_and(|url| allowed(window.label(), &url)) {
        return Err("当前页面不能控制窗口。".into());
    }
    operate(&window, action).map_err(|_| "无法操作当前窗口。".into())
}

fn operate(window: &WebviewWindow, action: WindowAction) -> tauri::Result<bool> {
    match action {
        WindowAction::Attach => {
            let maximized = window.is_maximized()?;
            window.set_decorations(false)?;
            return Ok(maximized);
        }
        WindowAction::IsMaximized => return window.is_maximized(),
        WindowAction::SystemFrame => window.set_decorations(true)?,
        WindowAction::Drag => window.start_dragging()?,
        WindowAction::Minimize => window.minimize()?,
        WindowAction::ToggleMaximize => {
            if window.is_maximized()? {
                window.unmaximize()?;
            } else {
                window.maximize()?;
            }
        }
        // Keep the main window's CloseRequested / updater veto in the loop.
        WindowAction::Close => window.close()?,
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_actions_stay_on_local_workbench_windows() {
        let home = tauri::Url::parse(super::super::HOME_PAGE).unwrap();
        assert!(allowed("main", &home));
        assert!(allowed(
            "danmaku-wall",
            &home.join("?view=danmaku").unwrap()
        ));
        for label in ["account", "unavailable", "other"] {
            assert!(!allowed(label, &home));
        }
        for url in [
            "https://openvup.app/",
            "http://127.0.0.1:4173/",
            "http://127.0.0.1:5341/other",
            "http://user@127.0.0.1:5341/",
        ] {
            assert!(!allowed("main", &tauri::Url::parse(url).unwrap()));
        }
    }
}
