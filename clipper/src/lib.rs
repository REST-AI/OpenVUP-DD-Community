//! Private loopback worker. Only the owning gateway can register capture sources;
//! the public API accepts source/session IDs, never paths or upstream URLs.
mod capture;
mod dialogue;
mod export;
pub mod library;
mod media;
mod relay;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
pub use export::offline::finish;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    env, io,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    sync::{Semaphore, broadcast},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
struct Error(StatusCode, &'static str);
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"code":self.1}))).into_response()
    }
}
const BAD: Error = Error(StatusCode::BAD_REQUEST, "INVALID_RANGE");
const MISSING: Error = Error(StatusCode::NOT_FOUND, "SOURCE_NOT_FOUND");
const EXPIRED: Error = Error(StatusCode::CONFLICT, "BUFFER_EXPIRED");
const BUSY: Error = Error(StatusCode::SERVICE_UNAVAILABLE, "WORKER_BUSY");
const IO: Error = Error(StatusCode::INTERNAL_SERVER_ERROR, "MEDIA_IO");
type Result<T> = std::result::Result<T, Error>;

struct App {
    key: String,
    output: PathBuf,
    dvr_root: Option<PathBuf>,
    can_burn: bool,
    sources: Mutex<HashMap<String, capture::Source>>,
    jobs: Mutex<VecDeque<export::Job>>,
    updates: broadcast::Sender<Value>,
    encoder: Semaphore,
    preview: Semaphore,
    shutdown: CancellationToken,
}
type Shared = Arc<App>;

async fn auth(State(app): State<Shared>, req: Request, next: Next) -> Response {
    if req.headers().get("x-dd-clipper").map(|h| h.as_bytes()) != Some(app.key.as_bytes()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(req).await;
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}

fn routes(app: Shared) -> Router {
    Router::new()
        .route("/api/dd/dvr/sources", get(capture::sources))
        .route("/api/dd/dvr/preview", get(media::preview))
        .route("/api/dd/dvr/sprite/{session}/{file}", get(media::sprite))
        .route("/api/dd/dvr/stream/{session}/{file}", get(capture::stream))
        .route(
            "/api/dd/clips/export",
            post(export::submit).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route("/api/dd/clips/jobs", get(export::list))
        .route("/api/dd/clips/jobs/stream", get(export::events))
        .route("/api/dd/clips/jobs/{id}", delete(export::remove))
        .route("/api/dd/clips/files/{id}/{file}", get(export::download))
        .layer(DefaultBodyLimit::max(32768))
        .route(
            "/api/dd/dvr/fragment/{room}/{stream}/{seq}",
            post(relay::fragment).layer(DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .layer(middleware::from_fn_with_state(app.clone(), auth))
        .with_state(app)
}

pub fn run() -> io::Result<()> {
    run_with_dvr_root(None)
}

/// The host selects the scratch directory, independently of export preferences.
#[tokio::main(worker_threads = 2)]
pub async fn run_with_dvr_root(dvr_root: Option<PathBuf>) -> io::Result<()> {
    let output = PathBuf::from(
        env::var_os("DD_CLIP_OUTPUT")
            .ok_or_else(|| io::Error::other("missing output directory"))?,
    );
    if !output.is_absolute() {
        return Err(io::Error::other("absolute output directory required"));
    }
    let key = env::var("DD_CLIP_TOKEN")
        .ok()
        .filter(|v| v.len() >= 32)
        .ok_or_else(|| io::Error::other("missing gateway key"))?;
    for tool in ["ffmpeg", "ffprobe"] {
        let status = media::command(tool).arg("-version").status().await?;
        if !status.success() {
            return Err(io::Error::other("media tool unavailable"));
        }
    }
    let app = Arc::new(App {
        key,
        output,
        dvr_root,
        can_burn: dialogue::can_burn().await,
        sources: Mutex::default(),
        jobs: Mutex::default(),
        updates: broadcast::channel(256).0,
        encoder: Semaphore::new(1),
        preview: Semaphore::new(2),
        shutdown: CancellationToken::new(),
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    println!("{}", listener.local_addr()?.port());
    let (tx, mut rx) = tokio::sync::mpsc::channel(16);
    std::thread::spawn(move || {
        use std::io::BufRead;
        for line in io::stdin().lock().lines().map_while(|line| line.ok()) {
            if line.len() <= 1024 * 1024 && tx.blocking_send(line).is_err() {
                break;
            }
        }
    });
    let server = axum::serve(listener, routes(app.clone()));
    tokio::select! {
        outcome=server=>outcome?,
        _=async {
            while let Some(line)=rx.recv().await {
                if let Ok(msg)=serde_json::from_str(&line) {capture::control(&app,msg)}
            }
        }=>{}
    }
    app.shutdown.cancel();
    app.sources.lock().unwrap().clear();
    // Let running tasks kill/reap children and release their temporary files.
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while Arc::strong_count(&app) > 1 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await
        }
    })
    .await;
    Ok(())
}
