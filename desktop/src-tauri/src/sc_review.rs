// The main workbench may request or cancel a review, but cannot answer it.
// Only the bundled document in this one temporary child has that permission.
use serde_json::Value;
use std::{
    collections::VecDeque,
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

const UNAVAILABLE: &str = "无法打开消费核对页，本次未提交。";
const EXPIRED: &str = "本次核对已过期，请重新核对。";
const MIN_VIEW: Duration = Duration::from_millis(400);

enum Response {
    Ready,
    Decided(bool),
}

struct Review {
    label: String,
    request: String,
    detail: Value,
    deadline: Instant,
    shown: Option<Instant>,
    answer: mpsc::Sender<Response>,
}

// TRANSACTION serializes reviews. A unique label also disqualifies a delayed
// IPC from a previous window, even if it was closed just before this one.
struct Reviews {
    current: Option<Review>,
    cancelled: VecDeque<(String, Instant)>,
}

static REVIEWS: Mutex<Reviews> = Mutex::new(Reviews {
    current: None,
    cancelled: VecDeque::new(),
});

impl Reviews {
    fn start(&mut self, review: Review) -> Result<bool, String> {
        if self.current.is_some() {
            return Err(UNAVAILABLE.into());
        }
        self.cancelled
            .retain(|(_, at)| at.elapsed() < Duration::from_secs(180));
        if self.cancelled.iter().any(|(id, _)| id == &review.request) {
            return Ok(false);
        }
        self.current = Some(review);
        Ok(true)
    }

    // The two IPCs run on independent workers. A fast cancellation may arrive
    // while the quote is still being checked, before a child exists.
    fn cancel(&mut self, request: &str) {
        if self.current.as_ref().is_some_and(|r| r.request == request) {
            if let Some(review) = self.current.take() {
                let _ = review.answer.send(Response::Decided(false));
            }
        } else if !request.is_empty() && request.len() <= 128 {
            if self.cancelled.len() >= 32 {
                self.cancelled.pop_front();
            }
            self.cancelled.push_back((request.into(), Instant::now()));
        }
    }
}

fn is_review_page(url: &tauri::Url) -> bool {
    url.as_str()
        == if cfg!(windows) {
            "http://tauri.localhost/sc-review.html"
        } else {
            "tauri://localhost/sc-review.html"
        }
}

fn finish(matches: impl FnOnce(&Review) -> bool, accepted: bool) -> bool {
    let Ok(mut slot) = REVIEWS.lock() else {
        return false;
    };
    if slot.current.as_ref().is_some_and(matches) {
        if let Some(review) = slot.current.take() {
            return review.answer.send(Response::Decided(accepted)).is_ok();
        }
    }
    false
}

pub fn cancel(request: &str) {
    if let Ok(mut slot) = REVIEWS.lock() {
        slot.cancel(request);
    }
}

#[cfg(windows)]
fn foreground(window: &WebviewWindow) -> bool {
    // Keyboard focus belongs to WebView2's child HWND, not the owner HWND.
    window.hwnd().is_ok_and(|hwnd| {
        // SAFETY: GetForegroundWindow reads the current top-level handle.
        hwnd.0 == unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }
    })
}

#[cfg(not(windows))]
fn foreground(window: &WebviewWindow) -> bool {
    window.is_focused().unwrap_or(false)
}

#[tauri::command]
pub async fn dd_sc_review(window: WebviewWindow, action: String) -> Result<Value, String> {
    if !window.url().is_ok_and(|url| is_review_page(&url)) {
        return Err(UNAVAILABLE.into());
    }
    let label = window.label();
    match action.as_str() {
        "read" => {
            let slot = REVIEWS.lock().map_err(|_| UNAVAILABLE)?;
            let review = slot
                .current
                .as_ref()
                .filter(|r| r.label == label)
                .ok_or(EXPIRED)?;
            let mut detail = review.detail.clone();
            detail["remainingMs"] = serde_json::json!(review
                .deadline
                .saturating_duration_since(Instant::now())
                .as_millis());
            Ok(detail)
        }
        "ready" => {
            {
                let slot = REVIEWS.lock().map_err(|_| UNAVAILABLE)?;
                slot.current
                    .as_ref()
                    .filter(|r| r.label == label)
                    .ok_or(EXPIRED)?;
            }
            if let Some(parent) = window.app_handle().get_webview_window("main") {
                center_over(&parent, &window);
            }
            window.show().map_err(|_| UNAVAILABLE)?;
            window.set_focus().map_err(|_| UNAVAILABLE)?;
            let mut slot = REVIEWS.lock().map_err(|_| UNAVAILABLE)?;
            let review = slot
                .current
                .as_mut()
                .filter(|r| r.label == label && r.shown.is_none())
                .ok_or(EXPIRED)?;
            review.shown = Some(Instant::now());
            review.answer.send(Response::Ready).map_err(|_| EXPIRED)?;
            Ok(Value::Null)
        }
        "cancel" => {
            finish(|r| r.label == label, false);
            Ok(Value::Null)
        }
        "approve" if window.is_visible().unwrap_or(false) && foreground(&window) => {
            if !finish(
                |r| {
                    r.label == label
                        && Instant::now() < r.deadline
                        && r.shown.is_some_and(|at| at.elapsed() >= MIN_VIEW)
                },
                true,
            ) {
                return Err(EXPIRED.into());
            }
            Ok(Value::Null)
        }
        _ => Err(UNAVAILABLE.into()),
    }
}

fn center_over(parent: &WebviewWindow, sheet: &WebviewWindow) {
    let (Ok(origin), Ok(size), Ok(card)) = (
        parent.inner_position(),
        parent.inner_size(),
        sheet.outer_size(),
    ) else {
        return;
    };
    let _ = sheet.set_position(tauri::PhysicalPosition::new(
        origin.x + (size.width as i32 - card.width as i32) / 2,
        origin.y + (size.height as i32 - card.height as i32) / 2,
    ));
}

pub fn show(
    app: &AppHandle,
    request: &str,
    detail: Value,
    remaining: Duration,
) -> Result<bool, String> {
    if remaining <= MIN_VIEW {
        return Err(EXPIRED.into());
    }
    let title = if detail["kind"] == "gift" {
        "OpenVUP DD · 核对赠送"
    } else {
        "OpenVUP DD · 核对醒目留言"
    };
    let parent = app.get_webview_window("main").ok_or(UNAVAILABLE)?;
    crate::require_commerce_workbench(&parent)?;
    let label = format!("sc-review-{}", uuid::Uuid::new_v4().simple());
    let (answer, result) = mpsc::channel();
    let started = Instant::now();
    {
        let mut slot = REVIEWS.lock().map_err(|_| UNAVAILABLE)?;
        if !slot.start(Review {
            label: label.clone(),
            request: request.into(),
            detail,
            deadline: started + remaining,
            shown: None,
            answer,
        })? {
            return Ok(false);
        }
    }
    let (width, height) = match (parent.inner_size(), parent.scale_factor()) {
        (Ok(size), Ok(scale)) => {
            let bounds = size.to_logical::<f64>(scale);
            if bounds.width >= 580. {
                (
                    (bounds.width - 24.).clamp(480., 556.),
                    (bounds.height - 24.).clamp(268., 312.),
                )
            } else {
                (
                    (bounds.width - 24.).clamp(320., 404.),
                    (bounds.height - 24.).clamp(340., 426.),
                )
            }
        }
        _ => (556., 306.),
    };
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("sc-review.html".into()))
        .title(title)
        .inner_size(width, height)
        .center()
        .prevent_overflow()
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .on_navigation(is_review_page)
        .on_new_window(|_, _| NewWindowResponse::Deny);
    #[cfg(windows)]
    let builder = builder.transparent(true).shadow(false);
    let child = builder.parent(&parent).and_then(|builder| builder.build());
    let Ok(child) = child else {
        finish(|r| r.label == label, false);
        return Err(UNAVAILABLE.into());
    };
    // Clip the actual AppKit content, including the opaque WKWebView surface.
    #[cfg(target_os = "macos")]
    let _ = child.with_webview(|view| {
        use objc2_app_kit::{NSColor, NSWindow};
        // SAFETY: Tauri supplies the live NSWindow on the main thread for this callback.
        if let Some(window) = unsafe { view.ns_window().cast::<NSWindow>().as_ref() } {
            window.setOpaque(false);
            window.setBackgroundColor(Some(&NSColor::clearColor()));
            if let Some(content) = window.contentView() {
                content.setWantsLayer(true);
                if let Some(layer) = content.layer() {
                    layer.setCornerRadius(22.);
                    layer.setMasksToBounds(true);
                }
            }
        }
    });
    let id = label.clone();
    child.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
        ) {
            finish(|r| r.label == id, false);
        }
    });
    // Do not hold all commerce operations for the full quote lifetime if
    // loading the bundled document or its IPC fails.
    let left = || remaining.saturating_sub(started.elapsed());
    let decision = match result.recv_timeout(left().min(Duration::from_secs(8))) {
        Ok(Response::Ready) => match result.recv_timeout(left()) {
            Ok(Response::Decided(value)) => Ok(value),
            _ => Err(EXPIRED.into()),
        },
        Ok(Response::Decided(false)) => Ok(false),
        _ if left().is_zero() => Err(EXPIRED.into()),
        _ => Err(UNAVAILABLE.into()),
    };
    finish(|r| r.label == label, false);
    let _ = child.destroy();
    decision
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_bundled_review_page_can_answer() {
        let origin = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        for (path, expected) in [
            ("/sc-review.html", true),
            ("/sc-review.html?test", false),
            ("/sc-review.html#test", false),
            ("/index.html", false),
        ] {
            assert_eq!(
                is_review_page(&tauri::Url::parse(&format!("{origin}{path}")).unwrap()),
                expected
            );
        }
        assert!(!is_review_page(
            &tauri::Url::parse("http://127.0.0.1:5341/sc-review.html").unwrap()
        ));
    }

    #[test]
    fn cancelling_during_preflight_prevents_a_late_window() {
        let mut state = Reviews {
            current: None,
            cancelled: VecDeque::new(),
        };
        state.cancel("sc-early");
        let review = Review {
            label: "sc-review-not-yet-visible".into(),
            request: "sc-early".into(),
            detail: Value::Null,
            deadline: Instant::now() + Duration::from_secs(10),
            shown: None,
            answer: mpsc::channel().0,
        };
        assert!(!state.start(review).unwrap());
        assert!(state.current.is_none());
    }

    #[test]
    fn stale_windows_cannot_answer_and_cancellation_is_final() {
        let (answer, result) = mpsc::channel();
        let review = Review {
            label: "sc-review-new".into(),
            request: "sc-2".into(),
            detail: Value::Null,
            deadline: Instant::now() + Duration::from_secs(1),
            shown: None,
            answer,
        };
        REVIEWS.lock().unwrap().current = Some(review);
        assert!(!finish(|r| r.label == "sc-review-old", true));
        cancel("sc-1");
        assert!(result.try_recv().is_err());
        cancel("sc-2");
        assert!(matches!(result.try_recv(), Ok(Response::Decided(false))));
        assert!(!finish(|r| r.label == "sc-review-new", true));
    }
}
