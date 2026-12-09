//! The local HTTP server: settings, limits, events, Anki status, courses, lesson reading, the map
//! routes, exercises, sync, transcription, updates, `/files` and the built UI.

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::multipart::MultipartRejection;
use axum::extract::rejection::{PathRejection, QueryRejection};
use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, RawQuery, Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::middleware::Next;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use futures_util::stream::Stream;
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::sync::OnceCell;
use tokio::task::JoinHandle;
use tower_http::services::{ServeDir, ServeFile};

use crate::agy;
use crate::anki_client::{self, AnkiClient};
use crate::anki_import::ImportRegistry;
use crate::anki_status::{start_review, status_all, status_for_course, ReviewStart};
use crate::claude::{self, ClaudeBin};
use crate::claude_status;
use crate::course_data::{course_deck_name_for, valid_course, DECK_ROOT};
use crate::courses::{self, CoursesError};
use crate::data_root::{self, DataRootSource, DATA_ROOT_ENV};
use crate::embeddings::{models_dir, EmbeddingConfig};
use crate::events::{self, EventBus};
use crate::exercises;
use crate::files;
use crate::graph::store::GraphStore;
use crate::js;
use crate::knowledge;
use crate::lesson;
use crate::limits::{self, LimitsCache};
use crate::model_download;
use crate::opencode;
use crate::protocol::{
    ClaudeStatusResponse, GlobalEvent, LearnerSettings, SettingsResponse, SyncStatus,
    UpdateStatusResponse, DEFAULT_PORT,
};
use crate::semantic::SemanticSearch;
use crate::sessions::{AttachmentUpload, CallRequests, ManagerOptions, SessionManager};
use crate::settings::{self, SettingsError};
use crate::stt;
use crate::jobs::{JobManager, JobManagerOptions};
use crate::jobs::render::Renderer;
use crate::sync::gdrive::GoogleEndpoints;
use crate::sync::github::{GithubEndpoints, real_sleeper};
use crate::sync::routes::spawn_auto;
use crate::sync::secrets::{ElectronDecryptor, KeychainStore, MemoryStore, SecretStore};
use crate::sync::service::{SyncConfig, SyncService};
use crate::tools::tools_for;
use crate::update::{self, ActiveWork, UpdateConfig, UpdateManager, DEFAULT_LATEST_JSON, UPDATER_PUBKEY};

/// Shown instead of the SPA when `app/web/dist` has not been built (main.ts:536-537).
const MISSING_UI: &str = "Proxi: la UI non è stata compilata. Esegui `npm run app:build` e riapri questa pagina.";

/// Base URLs for tests; `None` = the real service. Anki, GitHub, Google, Hugging Face, releases and
/// transcription are honoured now; the rest by the issue that ports each client.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Endpoints {
    pub anki: Option<String>,
    pub github: Option<String>,
    pub google: Option<String>,
    pub huggingface: Option<String>,
    pub releases: Option<String>,
    pub transcription: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EngineBins {
    pub claude: Option<PathBuf>,
    pub claude_args: Vec<String>,
    pub agy: Option<PathBuf>,
    pub agy_args: Vec<String>,
    pub opencode: Option<PathBuf>,
    pub opencode_args: Vec<String>,
    pub npm: Option<PathBuf>,
}

pub struct ServerOptions {
    pub repo_root: PathBuf,
    pub data_root: Option<PathBuf>,
    pub port: u16,
    pub dist_dir: Option<PathBuf>,
    /// None = the repo's parent, the Node default.
    pub add_dirs: Option<Vec<PathBuf>>,
    pub keep_alive: Duration,
    pub endpoints: Endpoints,
    pub bins: EngineBins,
    /// Edge/Chrome for the job renderer; None = the installed one.
    pub browser: Option<PathBuf>,
    pub memory_secrets: bool,
    /// None = no relaunch signal (library and tests).
    pub relaunch: Option<Arc<dyn Fn() + Send + Sync>>,
    pub update_pubkey: Option<String>,
    pub check_update_on_start: bool,
    /// Mirrors Node `fetchModelOnStart` (main.ts:569); `None` = decide from the repo root and the
    /// Hugging Face URL.
    pub fetch_model_on_start: Option<bool>,
}

impl ServerOptions {
    pub fn new(repo_root: PathBuf) -> Self {
        Self {
            repo_root,
            data_root: None,
            port: 0,
            dist_dir: None,
            add_dirs: None,
            keep_alive: events::KEEP_ALIVE,
            endpoints: Endpoints::default(),
            bins: EngineBins::default(),
            browser: None,
            memory_secrets: false,
            relaunch: None,
            update_pubkey: None,
            check_update_on_start: false,
            fetch_model_on_start: None,
        }
    }
}

pub struct RunningServer {
    pub port: u16,
    pub url: String,
    pub events: EventBus,
    pub sessions: SessionManager,
    pub jobs: Arc<JobManager>,
    sync: SyncService,
    auto: JoinHandle<()>,
    task: JoinHandle<()>,
}

impl RunningServer {
    pub fn close(self) {
        self.task.abort();
        self.auto.abort();
    }

    /// Stop the sessions (children and final state), one last auto pass, then stop serving.
    pub async fn shutdown(self) {
        tokio::join!(self.sessions.shutdown(), self.jobs.shutdown());
        self.auto.abort();
        if self.sync.auto_enabled() {
            let sync = self.sync.clone();
            let _ = tokio::time::timeout(
                Duration::from_secs(15),
                tokio::task::spawn_blocking(move || sync.run(false)),
            )
            .await;
        }
        self.close();
    }
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        self.task.abort();
        self.auto.abort();
    }
}

struct AppState {
    repo_root: PathBuf,
    repo_str: String,
    data_root: PathBuf,
    data_str: String,
    port: u16,
    dist: PathBuf,
    events: EventBus,
    keep_alive: Duration,
    limits: Arc<LimitsCache>,
    update: Arc<UpdateManager>,
    transcription: Option<String>,
    http: reqwest::Client,
    anki: AnkiClient,
    imports: ImportRegistry,
    graph: Arc<GraphStore>,
    sessions: SessionManager,
    claude_bin: String,
    agy_bin: ClaudeBin,
    opencode_bin: ClaudeBin,
    agy_models: OnceCell<Vec<String>>,
    opencode_models: OnceCell<Vec<String>>,
    npm_bin: Option<PathBuf>,
    installs: exercises::Installs,
    touched: std::sync::Mutex<HashMap<String, std::time::Instant>>,
}

struct LiveWork {
    sessions: SessionManager,
    jobs: Arc<JobManager>,
}

impl ActiveWork for LiveWork {
    fn count(&self) -> usize {
        self.sessions.live_count() + self.jobs.unsettled_count()
    }

    fn shutdown(&self) -> futures_util::future::BoxFuture<'_, ()> {
        Box::pin(async {
            tokio::join!(self.sessions.shutdown(), self.jobs.shutdown());
        })
    }
}

pub async fn start(opts: ServerOptions) -> std::io::Result<RunningServer> {
    let repo_root = data_root::resolve_path(&opts.repo_root);
    let (data_root, data_root_from_env) = match &opts.data_root {
        Some(path) => (data_root::resolve_path(path), false),
        None => {
            let resolved = data_root::resolve_data_root(
                &repo_root,
                std::env::var(DATA_ROOT_ENV).ok().as_deref(),
                &data_root::home_dir(),
            );
            let from_env = resolved.source == DataRootSource::Env;
            (resolved.data_root, from_env)
        }
    };
    let dist = opts
        .dist_dir
        .unwrap_or_else(|| repo_root.join("app").join("web").join("dist"));
    let transcription = opts.endpoints.transcription.clone();

    // The flag wins over the env, read once at start (Node read it per request; flags are the test seam).
    let anki_url = anki_client::resolve_anki_url(
        opts.endpoints.anki.as_deref(),
        std::env::var(anki_client::ANKI_URL_ENV).ok().as_deref(),
    );
    let anki = AnkiClient::new(anki_url).map_err(std::io::Error::other)?;

    let events = EventBus::new();
    let store: Arc<dyn SecretStore> = if opts.memory_secrets {
        Arc::new(MemoryStore::default())
    } else {
        Arc::new(KeychainStore::new())
    };
    let status_events = events.clone();
    let pulled_events = events.clone();
    // Bound before the service: the Google redirect URI points back at this port.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", opts.port)).await?;
    let port = listener.local_addr()?.port();
    let check_update_on_start = opts.check_update_on_start;

    // Node starts the fetch after listen and never waits for it (main.ts:569-570). Detached on purpose:
    // it is not part of RunningServer, so close() neither waits for it nor aborts it.
    if should_fetch_model(
        &repo_root,
        &data_root::repo_root(),
        opts.endpoints.huggingface.as_deref(),
        std::env::var(model_download::SKIP_MODEL_ENV).ok().as_deref(),
        opts.fetch_model_on_start,
    ) {
        if let Ok(cfg) = EmbeddingConfig::load(&repo_root) {
            let models = models_dir(&repo_root);
            let url = opts.endpoints.huggingface.clone();
            tokio::spawn(async move {
                let _ = model_download::ensure_model(&models, &cfg, url.as_deref()).await;
            });
        }
    }

    let sync_cfg = SyncConfig {
        repo_root: repo_root.clone(),
        data_root: data_root.clone(),
        data_root_from_env,
        github: GithubEndpoints::from_override(opts.endpoints.github.as_deref()),
        google: GoogleEndpoints::from_override(opts.endpoints.google.as_deref()),
        port,
        sleep: real_sleeper(),
        store,
        decryptor: Arc::new(ElectronDecryptor {
            profiles: ElectronDecryptor::default_profiles(),
        }),
        make_provider: None,
        relaunch: None,
        on_status: Arc::new(move |status: &SyncStatus| {
            status_events.emit(&GlobalEvent::Sync {
                status: status.clone(),
            });
        }),
        on_pulled: Arc::new(move || {
            pulled_events.emit(&json!({ "type": "courses" }));
        }),
    };
    // The keychain and the legacy migration are blocking: off the worker threads.
    let sync = tokio::task::spawn_blocking(move || SyncService::new(sync_cfg))
        .await
        .map_err(std::io::Error::other)?;

    // Sessions, pinned at start like Node's `bins` (main.ts:167-171). The manager loads the saved
    // sessions: blocking, and after listen because the port ends up in the prompt and `mcp.json`.
    let token = random_token();
    let claude = ClaudeBin {
        cmd: opts
            .bins
            .claude
            .as_ref()
            .map(|path| path.display().to_string())
            .or_else(claude::locate_from_process)
            .unwrap_or_else(|| "claude".to_string()),
        args: opts.bins.claude_args.clone(),
    };
    let agy = ClaudeBin {
        cmd: opts
            .bins
            .agy
            .as_ref()
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| "agy".to_string()),
        args: opts.bins.agy_args.clone(),
    };
    let opencode = ClaudeBin {
        cmd: opts
            .bins
            .opencode
            .as_ref()
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| "opencode".to_string()),
        args: opts.bins.opencode_args.clone(),
    };
    // The engine may read the folder that holds this repo (sibling checkouts); a repo pinned at a
    // filesystem root is its own add-dir. The flag/env override wins when set.
    let add_dirs = opts.add_dirs.clone().unwrap_or_else(|| {
        vec![repo_root
            .parent()
            .map_or_else(|| repo_root.clone(), std::path::Path::to_path_buf)]
    });
    let limits = Arc::new(LimitsCache::new());
    let graph = Arc::new(GraphStore::new(data_root.clone()));
    let renderer = Arc::new(Renderer::new(opts.browser.clone()));
    let imports = ImportRegistry::new();
    // One registry for the routes and the `run_exercise` tool: a second install would race the first.
    let installs = exercises::Installs::default();
    let claude_cmd = claude.cmd.clone();
    let job_token = token.clone();
    let job_opts = JobManagerOptions {
        repo_root: repo_root.clone(),
        data_root: data_root.clone(),
        code_root: data_root::repo_root(),
        port,
        token: job_token,
        claude: claude.clone(),
        agy: agy.clone(),
        opencode: opencode.clone(),
        events: events.clone(),
        limits: limits.clone(),
        graph: graph.clone(),
        renderer,
        max_concurrent: 2,
        job_timeout: Duration::from_secs(600),
    };
    let jobs = tokio::task::spawn_blocking(move || JobManager::new(job_opts))
        .await
        .map_err(std::io::Error::other)?;
    let manager_opts = ManagerOptions {
        repo_root: repo_root.clone(),
        data_root: data_root.clone(),
        code_root: data_root::repo_root(),
        port,
        token,
        claude,
        agy: agy.clone(),
        opencode: opencode.clone(),
        add_dirs,
        events: events.clone(),
        limits: limits.clone(),
        anki: anki.clone(),
        imports: imports.clone(),
        jobs: jobs.clone(),
        npm_bin: opts.bins.npm.clone(),
        installs: installs.clone(),
        semantic: Arc::new(SemanticSearch::for_repo(
            &repo_root,
            EmbeddingConfig::load(&repo_root).map_err(std::io::Error::other)?,
        )),
    };
    let sessions = tokio::task::spawn_blocking(move || SessionManager::new(manager_opts))
        .await
        .map_err(std::io::Error::other)?;
    let bound = sessions.clone();
    jobs.bind_sessions(Arc::new(move |job| bound.on_job(job)));

    let http = reqwest::Client::new();
    let update = Arc::new(UpdateManager::new(UpdateConfig {
        repo_root: repo_root.clone(),
        releases_url: opts
            .endpoints
            .releases
            .unwrap_or_else(|| DEFAULT_LATEST_JSON.to_string()),
        pubkey: opts
            .update_pubkey
            .unwrap_or_else(|| UPDATER_PUBKEY.to_string()),
        http: http.clone(),
        events: events.clone(),
        active_work: Arc::new(LiveWork {
            sessions: sessions.clone(),
            jobs: jobs.clone(),
        }),
        relaunch: opts.relaunch,
    }));

    let state = Arc::new(AppState {
        repo_str: repo_root.display().to_string(),
        data_str: data_root.display().to_string(),
        repo_root,
        data_root: data_root.clone(),
        port,
        dist,
        events: events.clone(),
        keep_alive: opts.keep_alive,
        // One cache per server: Node keys it by repo root, and a server serves one repo. The session
        // manager records Claude's reports into this same instance.
        limits,
        update: update.clone(),
        transcription,
        http,
        anki,
        imports,
        graph,
        sessions: sessions.clone(),
        claude_bin: claude_cmd,
        agy_bin: agy,
        opencode_bin: opencode,
        agy_models: OnceCell::new(),
        opencode_models: OnceCell::new(),
        npm_bin: opts.bins.npm,
        installs,
        touched: std::sync::Mutex::new(HashMap::new()),
    });

    let app = router(state, sync.clone(), jobs.clone());
    let auto = spawn_auto(sync.clone(), events.clone());
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    if check_update_on_start {
        tokio::spawn(async move {
            let _ = update.check().await;
        });
    }

    Ok(RunningServer {
        port,
        url: format!("http://127.0.0.1:{port}"),
        events,
        sessions,
        jobs,
        sync,
        auto,
        task,
    })
}

/// Node's `randomBytes(24).toString("hex")`: the shared secret written into `mcp.json`.
fn random_token() -> String {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).expect("system randomness");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Mirrors Node's startup gate (main.ts:569-570): fetch when the code root is the repo too, or when a
/// Hugging Face URL is configured. `PROXI_SKIP_MODEL=1` always wins.
pub fn should_fetch_model(
    repo_root: &std::path::Path,
    code_root: &std::path::Path,
    huggingface: Option<&str>,
    skip_env: Option<&str>,
    fetch_on_start: Option<bool>,
) -> bool {
    skip_env != Some("1")
        && fetch_on_start.unwrap_or(repo_root == code_root || huggingface.is_some())
}

fn router(state: Arc<AppState>, sync: SyncService, jobs: Arc<JobManager>) -> Router {
    Router::new()
        .route(
            "/api/settings",
            get(get_settings).post(post_settings).fallback(not_found),
        )
        .route("/api/limits", get(get_limits).fallback(not_found))
        .route("/api/agy/models", get(get_agy_models).fallback(not_found))
        .route(
            "/api/opencode/models",
            get(get_opencode_models).fallback(not_found),
        )
        .route(
            "/api/claude/status",
            get(get_claude_status).fallback(not_found),
        )
        .route("/api/events", get(events_handler).fallback(not_found))
        .route(
            "/api/transcribe",
            post(transcribe)
                // axum's 2 MB default would reject long dictations; Node has no limit.
                .layer(DefaultBodyLimit::max(100 * 1024 * 1024))
                .fallback(not_found),
        )
        .route("/api/update", get(get_update).fallback(not_found))
        .route("/api/update/check", post(post_update_check).fallback(not_found))
        .route("/api/update/apply", post(post_update_apply).fallback(not_found))
        .route("/api/anki", get(get_anki).fallback(not_found))
        .route(
            "/api/anki/review",
            post(post_anki_review).fallback(not_found),
        )
        .route(
            "/api/anki/import",
            post(post_anki_import).fallback(not_found),
        )
        .route("/api/courses", get(get_courses).fallback(not_found))
        .route(
            "/api/standalone-lessons",
            get(get_standalone_lessons).fallback(not_found),
        )
        .route("/api/lesson", get(get_lesson).fallback(not_found))
        .route("/api/doc", get(get_doc).fallback(not_found))
        .route("/api/reference", get(get_reference).fallback(not_found))
        .route("/api/map", get(get_map).fallback(not_found))
        .route("/api/graph", get(get_graph).fallback(not_found))
        .route(
            "/api/graph/positions",
            post(post_positions).fallback(not_found),
        )
        .route(
            "/api/graph/nodes/{id}/delete",
            post(delete_graph_node).fallback(not_found),
        )
        .route(
            "/api/sessions",
            get(get_sessions).post(post_sessions).fallback(not_found),
        )
        .route(
            "/api/sessions/{id}",
            get(get_session).delete(delete_session).fallback(not_found),
        )
        .route(
            "/api/sessions/{id}/events",
            get(get_session_events).fallback(not_found),
        )
        .route(
            "/api/sessions/{id}/message",
            post(post_session_message).fallback(not_found),
        )
        .route(
            "/api/sessions/{id}/answer",
            post(post_session_answer).fallback(not_found),
        )
        .route(
            "/api/sessions/{id}/attachments",
            post(post_session_attachments)
                // Node has no body cap on uploads; axum's 2 MB default would refuse a PDF.
                .layer(DefaultBodyLimit::max(100 * 1024 * 1024))
                .fallback(not_found),
        )
        .route(
            "/api/sessions/{id}/retry",
            post(post_session_retry).fallback(not_found),
        )
        .route(
            "/api/sessions/{id}/interrupt",
            post(post_session_interrupt).fallback(not_found),
        )
        .route(
            "/api/sessions/{id}/close",
            post(post_session_close).fallback(not_found),
        )
        .route(
            "/api/exercises/{course}",
            get(get_exercises).post(post_exercise).fallback(not_found),
        )
        .route(
            "/api/exercises/{course}/{name}",
            get(get_workspace).fallback(not_found),
        )
        .route("/files/", get(get_file))
        .route("/files/{*rest}", get(get_file))
        .route(
            "/mcp/{id}",
            post(post_mcp)
                // A lesson payload or a batch can be large; Node has no limit.
                .layer(DefaultBodyLimit::max(100 * 1024 * 1024))
                .fallback(not_found),
        )
        .route("/api/", any(not_found))
        .route("/api/{*rest}", any(not_found))
        // Merged before the layer so the host/CSRF guards still cover it.
        .merge(crate::sync::routes::router(sync))
        .merge(crate::jobs::routes::router(jobs))
        .fallback_service(
            ServeDir::new(&state.dist).fallback(ServeFile::new(state.dist.join("index.html"))),
        )
        .layer(axum::middleware::from_fn_with_state(state.clone(), front))
        .with_state(state)
}

pub(crate) fn json_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

fn not_found_response() -> Response {
    json_error(StatusCode::NOT_FOUND, "Not found")
}

pub(crate) async fn not_found() -> Response {
    not_found_response()
}

/// Read routes ported from main.ts:204-205,483-535. Sync file I/O like the Node handlers; the
/// data folder is small and this is a personal app.
fn courses_response(result: Result<Vec<Value>, CoursesError>) -> Response {
    match result {
        Ok(list) => Json(Value::Array(list)).into_response(),
        // Node: a SyntaxError from JSON.parse becomes 400 in onError (main.ts:184).
        Err(CoursesError::Syntax) => json_error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
        Err(CoursesError::Other(message)) => {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, &message)
        }
    }
}

async fn get_courses(State(state): State<Arc<AppState>>) -> Response {
    courses_response(courses::list_courses(&state.data_root))
}

async fn get_standalone_lessons(State(state): State<Arc<AppState>>) -> Response {
    courses_response(courses::list_standalone_lessons(&state.data_root))
}

/// Hono's query decoding, not axum's `Query` (whose rejection is a non-JSON 400).
fn query_path(query: Option<&str>) -> String {
    js::query_param(query, "path").unwrap_or_default()
}

async fn get_lesson(State(state): State<Arc<AppState>>, RawQuery(query): RawQuery) -> Response {
    let raw = query_path(query.as_deref());
    let Some(rel) = lesson::lesson_rel(&raw) else {
        return json_error(StatusCode::BAD_REQUEST, "Percorso della lezione non valido");
    };
    match lesson::read_lesson(&state.data_root, &rel) {
        Ok(Some(lesson)) => Json(lesson.doc).into_response(),
        // A malformed island throws in Node: onError answers 422 with its message.
        Err(message) => json_error(StatusCode::UNPROCESSABLE_ENTITY, &message),
        Ok(None) => match lesson::read_lesson_html(&state.data_root, &rel) {
            // Node reads the file again: a missing file is a 404, EISDIR a 500.
            Ok(None) => json_error(StatusCode::NOT_FOUND, "Lezione non trovata"),
            Err(message) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &message),
            Ok(Some(_)) => json_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "La lezione non ha dati strutturati",
            ),
        },
    }
}

async fn get_doc(State(state): State<Arc<AppState>>, RawQuery(query): RawQuery) -> Response {
    let raw = query_path(query.as_deref());
    let Some(rel) = lesson::doc_rel(&raw) else {
        return json_error(StatusCode::BAD_REQUEST, "Percorso del documento non valido");
    };
    match lesson::read_doc_body(&state.data_root, &rel) {
        Some(doc) => Json(doc).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "Documento non trovato"),
    }
}

async fn get_reference(State(state): State<Arc<AppState>>, RawQuery(query): RawQuery) -> Response {
    let raw = query_path(query.as_deref());
    let Some(rel) = lesson::doc_rel(&raw) else {
        return json_error(StatusCode::BAD_REQUEST, "Percorso del documento non valido");
    };
    match lesson::read_reference_document(&state.data_root, &rel) {
        Ok(Some(reference)) => Json(reference).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "Sintesi non trovata"),
        Err(message) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &message),
    }
}

/// The raw URI path is decoded inside `files::serve`: a `Path` extractor would reject bad escapes
/// before the handler sees them.
async fn get_file(State(state): State<Arc<AppState>>, uri: Uri) -> Response {
    let raw = uri.path().strip_prefix("/files/").unwrap_or("");
    files::serve(&state.data_root, &state.repo_root, raw)
}

/// Same guards as main.ts:189-198 (DNS rebinding + CSRF), plus the SPA fallbacks.
async fn front(State(state): State<Arc<AppState>>, request: Request, next: Next) -> Response {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    let loopback = format!("127.0.0.1:{}", state.port);
    let localhost = format!("localhost:{}", state.port);
    if host != Some(loopback.as_str()) && host != Some(localhost.as_str()) {
        return json_error(StatusCode::FORBIDDEN, "Forbidden host");
    }

    let path = request.uri().path().to_string();
    let method = request.method();
    let is_read = method == Method::GET || method == Method::HEAD;
    if !is_read && path.starts_with("/api/") {
        let client = request
            .headers()
            .get("x-learner-client")
            .and_then(|value| value.to_str().ok());
        if client != Some("1") {
            return json_error(StatusCode::FORBIDDEN, "Missing x-learner-client header");
        }
    }

    // MCP speaks JSON-RPC to the engine: its own secret instead of the CSRF header, and one
    // session per path (`POST /mcp/<id>`). It is not the SPA, so it skips the branch below.
    if path.starts_with("/mcp/") {
        let token = state.sessions.token();
        let sent = request
            .headers()
            .get("x-learner-token")
            .and_then(|value| value.to_str().ok());
        if sent != Some(token.as_str()) {
            return json_error(StatusCode::UNAUTHORIZED, "Unauthorized");
        }
        if method != Method::POST || !is_mcp_path(&path) {
            return not_found_response();
        }
    } else if !path.starts_with("/api/") {
        if !is_read {
            return not_found_response();
        }
        // /files is served from the data folder and the repo, not from the built UI.
        // The Google OAuth callback answers itself even when the UI is not built.
        if !path.starts_with("/files/")
            && path != "/oauth/google/callback"
            && !state.dist.join("index.html").is_file()
        {
            return (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                MISSING_UI,
            )
                .into_response();
        }
    }

    next.run(request).await
}

fn format_settings(state: &AppState, mut settings: LearnerSettings) -> SettingsResponse {
    settings.anthropic_api_key = settings::mask_api_key(&settings.anthropic_api_key);
    SettingsResponse {
        settings,
        repo_root: state.repo_str.clone(),
        data_root: state.data_str.clone(),
    }
}

async fn get_settings(State(state): State<Arc<AppState>>) -> Json<SettingsResponse> {
    Json(format_settings(
        &state,
        settings::read_settings(&state.repo_root),
    ))
}

async fn post_settings(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    // Raw bytes on purpose: the Node server ignores the content-type (c.req.json()).
    let patch: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
    };
    let saved = match settings::write_settings(&state.repo_root, &patch) {
        Ok(saved) => saved,
        Err(SettingsError::Invalid(message)) => {
            return json_error(StatusCode::BAD_REQUEST, &message);
        }
        Err(SettingsError::Io(error)) => {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string());
        }
    };

    if limits::limits_disabled(&saved) {
        state.events.emit(&GlobalEvent::Limits {
            limits: json!({ "at": events::iso_now() }),
        });
    }
    let response = format_settings(&state, saved);
    state.events.emit(&GlobalEvent::Settings {
        settings: response.clone(),
    });
    Json(response).into_response()
}

async fn get_limits(State(state): State<Arc<AppState>>) -> Json<Value> {
    if limits::limits_disabled(&settings::read_settings(&state.repo_root)) {
        return Json(Value::Null);
    }
    // Mirror Node's cache (limits.ts:24-33): never read the file per request.
    Json(state.limits.get(&state.repo_root).unwrap_or(Value::Null))
}

/// Node caches the launch list for the process; a per-server cache keeps in-process Rust tests apart.
async fn get_agy_models(State(state): State<Arc<AppState>>) -> Json<Vec<String>> {
    Json(state.agy_models.get_or_init(|| agy::list_agy_models(&state.agy_bin)).await.clone())
}

async fn get_opencode_models(State(state): State<Arc<AppState>>) -> Json<Vec<String>> {
    Json(
        state
            .opencode_models
            .get_or_init(|| opencode::list_opencode_models(&state.opencode_bin))
            .await
            .clone(),
    )
}

async fn get_claude_status(State(state): State<Arc<AppState>>) -> Json<ClaudeStatusResponse> {
    Json(claude_status::probe_claude_cli(&state.claude_bin, Duration::from_secs(5)).await)
}

/// JSON parse then object check, with zod's texts on a bad body; `Err` is the 400 to send.
fn body_object(bytes: &Bytes) -> Result<serde_json::Map<String, Value>, Response> {
    let value: Value = match serde_json::from_slice(bytes) {
        Ok(value) => value,
        Err(_) => return Err(json_error(StatusCode::BAD_REQUEST, "Invalid JSON body")),
    };
    match value {
        Value::Object(object) => Ok(object),
        other => Err(json_error(
            StatusCode::BAD_REQUEST,
            &format!(
                ": Invalid input: expected object, received {}",
                js::js_type(&other)
            ),
        )),
    }
}

/// The shape every Anki POST shares: `{"course": <slug>}`, with zod's texts on a bad body.
fn course_from_body(body: &Bytes) -> Result<String, Response> {
    let object = body_object(body)?;
    let mut issues = Vec::new();
    let course = required_string(&object, "course", &mut issues);
    if let Some(course) = &course {
        if !valid_course(course) {
            push_issue(&mut issues, "course", COURSE_PATTERN);
        }
    }
    if !issues.is_empty() {
        return Err(json_error(StatusCode::BAD_REQUEST, &issues.join("; ")));
    }
    Ok(course.expect("a required string"))
}

/// `{"course"?: <slug>}`: no `course` key is `None` (the whole `Proxi` deck); a present one is checked as in `course_from_body`.
fn optional_course_from_body(body: &Bytes) -> Result<Option<String>, Response> {
    let object = body_object(body)?;
    if !object.contains_key("course") {
        return Ok(None);
    }
    course_from_body(body).map(Some)
}

/// `GET /api/anki`: one course's deck, else every course (Hono's `c.req.query` reads the first one).
async fn get_anki(
    State(state): State<Arc<AppState>>,
    query: Result<Query<Vec<(String, String)>>, QueryRejection>,
) -> Response {
    let pairs = match query {
        Ok(Query(pairs)) => pairs,
        // A query axum cannot decode is no query, as Hono reads it.
        Err(_) => Vec::new(),
    };
    let course = pairs
        .iter()
        .find(|(key, _)| key == "course")
        .map(|(_, value)| value.clone());
    match course {
        Some(course) => {
            if !valid_course(&course) {
                return json_error(StatusCode::BAD_REQUEST, "Corso non valido");
            }
            Json(status_for_course(&state.anki, &state.data_root, &course).await).into_response()
        }
        None => Json(status_all(&state.anki, &state.data_root).await).into_response(),
    }
}

async fn post_anki_review(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let course = match optional_course_from_body(&body) {
        Ok(course) => course,
        Err(response) => return response,
    };
    let deck = match &course {
        Some(course) => course_deck_name_for(&state.data_root, course),
        None => DECK_ROOT.to_string(),
    };
    match start_review(&state.anki, &deck).await {
        ReviewStart::Started => Json(json!({ "ok": true })).into_response(),
        ReviewStart::NoDeck => {
            let message = if course.is_some() {
                "Nessun mazzo Anki per questo corso"
            } else {
                "Nessun mazzo Proxi in Anki"
            };
            json_error(StatusCode::NOT_FOUND, message)
        }
        ReviewStart::Failed(error) => json_error(StatusCode::BAD_GATEWAY, &error),
    }
}

async fn post_anki_import(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let course = match course_from_body(&body) {
        Ok(course) => course,
        Err(response) => return response,
    };
    Json(
        state
            .imports
            .import(state.anki.clone(), state.data_root.clone(), course)
            .await,
    )
    .into_response()
}

async fn events_handler(
    State(state): State<Arc<AppState>>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>> + Send> {
    // Subscribe before the response is built: a POST right after the headers must be seen.
    let rx = state.events.subscribe();
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(payload) => {
                    return Some((Ok::<_, Infallible>(Event::default().data(payload)), rx));
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
            }
        }
    });

    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(state.keep_alive)
            .text("keep-alive"),
    )
}

/// Node takes the first `audio` file field; anything else is ignored.
async fn transcribe(
    State(state): State<Arc<AppState>>,
    multipart: Result<Multipart, MultipartRejection>,
) -> Response {
    let Ok(mut multipart) = multipart else {
        return json_error(StatusCode::BAD_REQUEST, "Errore di trascrizione");
    };
    let audio = loop {
        let field = match multipart.next_field().await {
            Ok(Some(field)) => field,
            Ok(None) => return json_error(StatusCode::BAD_REQUEST, "File audio mancante"),
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "Errore di trascrizione"),
        };
        if field.name() != Some("audio") || field.file_name().is_none() {
            continue;
        }
        let content_type = field.content_type().map(str::to_string);
        match field.bytes().await {
            Ok(bytes) => break stt::Audio { bytes, content_type },
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "Errore di trascrizione"),
        }
    };

    let settings = settings::read_settings(&state.repo_root);
    match stt::transcribe(
        &state.http,
        state.transcription.as_deref(),
        &settings,
        audio,
        |key| std::env::var(key).ok(),
    )
    .await
    {
        Ok(text) => Json(json!({ "text": text })).into_response(),
        Err(message) => json_error(StatusCode::BAD_REQUEST, &message),
    }
}

fn update_response(update: &UpdateManager) -> Json<UpdateStatusResponse> {
    Json(UpdateStatusResponse {
        status: update.status(),
        active_sessions: update.active_sessions(),
    })
}

async fn get_update(State(state): State<Arc<AppState>>) -> Json<UpdateStatusResponse> {
    update_response(&state.update)
}

async fn post_update_check(State(state): State<Arc<AppState>>) -> Json<UpdateStatusResponse> {
    state.update.check().await;
    update_response(&state.update)
}

async fn post_update_apply(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    match state.update.apply(update::force_from_body(&body)).await {
        Ok(response) => Json(response).into_response(),
        Err(error) => {
            let status =
                StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let mut payload = json!({ "error": error.message });
            if let Some(code) = error.code {
                payload["code"] = Value::String(code.to_string());
            }
            (status, Json(payload)).into_response()
        }
    }
}

/// `GET /api/map`: scan the lessons and the progress ledger, derive the knowledge map.
async fn get_map(State(state): State<Arc<AppState>>) -> Response {
    let data_root = state.data_root.clone();
    match tokio::task::spawn_blocking(move || knowledge::build_knowledge_map(&data_root)).await {
        Ok(Ok(map)) => Json(map.to_json()).into_response(),
        Ok(Err(message)) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &message),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal error"),
    }
}

/// `GET /api/graph`: lay out whatever has no position yet, then the snapshot.
async fn get_graph(State(state): State<Arc<AppState>>) -> Response {
    let store = state.graph.clone();
    let snapshot = tokio::task::spawn_blocking(move || {
        store.ensure_layout();
        store.read_snapshot().to_json()
    })
    .await;
    match snapshot {
        Ok(value) => Json(value).into_response(),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal error"),
    }
}

async fn post_positions(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    // Raw bytes on purpose: the Node server ignores the content-type (c.req.json()).
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "positions mancante"),
    };
    let Some(positions) = parsed.get("positions") else {
        return json_error(StatusCode::BAD_REQUEST, "positions mancante");
    };
    if !positions.is_object() && !positions.is_array() {
        return json_error(StatusCode::BAD_REQUEST, "positions mancante");
    }
    let update = positions.clone();
    let store = state.graph.clone();
    match tokio::task::spawn_blocking(move || store.save_positions(&update)).await {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err(error)) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal error"),
    }
}

/// `^(n|arg)_[\w-]+$`, hand-rolled: the crate has no regex.
fn valid_graph_id(id: &str) -> bool {
    let rest = id
        .strip_prefix("arg_")
        .or_else(|| id.strip_prefix("n_"));
    rest.is_some_and(|rest| {
        !rest.is_empty()
            && rest
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    })
}

async fn delete_graph_node(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    if !valid_graph_id(&id) {
        return json_error(StatusCode::BAD_REQUEST, "id non valido");
    }
    let store = state.graph.clone();
    match tokio::task::spawn_blocking(move || store.delete_node(&id)).await {
        Ok(Ok(_)) => {
            state.events.emit(&GlobalEvent::Graph {
                revision: state.graph.next_revision(),
            });
            Json(json!({ "ok": true })).into_response()
        }
        Ok(Err(error)) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()),
        Err(_) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal error"),
    }
}

/// The session routes (main.ts:354-409): list, create, read, per-session SSE, message, attachments,
/// retry, interrupt, close and delete.
async fn get_sessions(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(state.sessions.list())
}

async fn post_sessions(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    // Raw bytes on purpose: the Node server ignores the content-type (c.req.json()).
    let body: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
    };
    match state.sessions.create(body).await {
        Ok(id) => Json(json!({ "id": id })).into_response(),
        Err(error) => json_error(error.status, &error.message),
    }
}

async fn get_session(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match state.sessions.get(&id) {
        Some(session) => Json(session).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "Session not found"),
    }
}

/// The manager sends the full state first, then the live events, into this channel.
async fn get_session_events(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    let Some(rx) = state.sessions.subscribe(&id) else {
        return json_error(StatusCode::NOT_FOUND, "Session not found");
    };
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|payload| (Ok::<_, Infallible>(Event::default().data(payload)), rx))
    });
    Sse::new(stream)
        .keep_alive(
            KeepAlive::new()
                .interval(state.keep_alive)
                .text("keep-alive"),
        )
        .into_response()
}

async fn post_session_message(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Response {
    let body: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
    };
    // The manager checks the body before the id, as Node's `textBody` runs before `manager.message`.
    match state.sessions.message(&id, body).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(error) => json_error(error.status, &error.message),
    }
}

/// `POST /api/sessions/:id/answer`: the learner's answer to the card the turn is waiting on.
async fn post_session_answer(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Response {
    let body: Value = match js::parse(&String::from_utf8_lossy(&body)) {
        Ok(value) => value,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
    };
    match state.sessions.answer(&id, body) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(error) => json_error(error.status, &error.message),
    }
}

/// Node's `c.req.formData()` throws this on a body it cannot parse; `onError` answers 500 (A16).
const FORM_DATA_ERROR: &str = "Failed to parse body as FormData.";

/// `POST /api/sessions/:id/attachments` (main.ts:374-384): every `files` part comes before the `file`
/// ones in the answer, whatever order the body used.
async fn post_session_attachments(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    multipart: Result<Multipart, MultipartRejection>,
) -> Response {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    // Node parses a form-urlencoded body into a FormData with no files; axum refuses it outright.
    if content_type.starts_with("application/x-www-form-urlencoded") {
        return json_error(StatusCode::BAD_REQUEST, "Nessun file caricato");
    }
    let Ok(mut multipart) = multipart else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, FORM_DATA_ERROR);
    };
    let mut files_group = Vec::new();
    let mut file_group = Vec::new();
    loop {
        let field = match multipart.next_field().await {
            Ok(Some(field)) => field,
            Ok(None) => break,
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, FORM_DATA_ERROR),
        };
        // Only a part carrying a filename is a file; a plain field counts for nothing, as in Node.
        let Some(name) = field.file_name().map(str::to_string) else {
            continue;
        };
        let group = match field.name() {
            Some("files") => 0,
            Some("file") => 1,
            _ => continue,
        };
        // Node's `File.type` follows the WHATWG parser: `text/plain` when the part has no
        // `Content-Type`, `""` when the header is empty (the manager answers octet-stream).
        let mime_type = Some(match field.headers().get(header::CONTENT_TYPE) {
            None => "text/plain".to_string(),
            Some(value) => value.to_str().unwrap_or_default().to_string(),
        });
        match field.bytes().await {
            Ok(bytes) => {
                let upload = AttachmentUpload {
                    name,
                    mime_type,
                    bytes: bytes.to_vec(),
                };
                if group == 0 {
                    files_group.push(upload);
                } else {
                    file_group.push(upload);
                }
            }
            Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, FORM_DATA_ERROR),
        }
    }
    let mut uploads = files_group;
    uploads.extend(file_group);
    if uploads.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Nessun file caricato");
    }
    match state.sessions.save_attachments(&id, uploads) {
        Ok(metas) => Json(metas).into_response(),
        Err(error) => json_error(error.status, &error.message),
    }
}

/// `POST /api/sessions/:id/retry`: no body read, as in Node (main.ts:390-393).
async fn post_session_retry(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match state.sessions.retry(&id).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(error) => json_error(error.status, &error.message),
    }
}

/// `POST /api/sessions/:id/interrupt`: in-band for Claude, so the engine stays up.
async fn post_session_interrupt(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Response {
    match state.sessions.interrupt(&id) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(error) => json_error(error.status, &error.message),
    }
}

async fn post_session_close(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match state.sessions.close(&id).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(error) => json_error(error.status, &error.message),
    }
}

/// `DELETE /api/sessions/:id`: the saved dir goes with the session.
async fn delete_session(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match state.sessions.delete(&id).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(error) => json_error(error.status, &error.message),
    }
}

/// `true` for `/mcp/<id>` and `/mcp/job/<id>`: the only MCP paths the server serves.
fn is_mcp_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/mcp/") else {
        return false;
    };
    if rest.starts_with("job/") {
        let id = &rest["job/".len()..];
        !id.is_empty() && !id.contains('/')
    } else {
        !rest.is_empty() && !rest.contains('/')
    }
}

/// Cancels the cards one `/mcp` call created when axum drops the handler (the engine went away),
/// like Node's abort listener on `c.req.raw.signal`.
struct CallGuard {
    sessions: SessionManager,
    id: String,
    call: CallRequests,
    armed: bool,
}

impl Drop for CallGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let ids = self.call.lock().expect("call lock").clone();
        self.sessions.cancel_requests(&self.id, &ids);
    }
}

/// `POST /mcp/:id`: the engine's JSON-RPC endpoint (main.ts:464-481).
async fn post_mcp(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Response {
    let call: CallRequests = CallRequests::default();
    let Some(host) = state.sessions.tool_host(&id, call.clone()) else {
        return json_error(StatusCode::NOT_FOUND, "Session not found");
    };
    let mut guard = CallGuard {
        sessions: state.sessions.clone(),
        id: id.clone(),
        call,
        armed: true,
    };
    let body: Value = match js::parse(&String::from_utf8_lossy(&body)) {
        Ok(value) => value,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "Invalid JSON body"),
    };
    let config = state.sessions.session_config(&id).unwrap_or_default();
    let tools = tools_for(&config, &state.data_root);
    let out = crate::mcp::handle(&body, &tools, &host).await;
    guard.armed = false;
    match out {
        Some(answer) => Json(answer).into_response(),
        // A notification (or a batch of only notifications): 202 with an empty body.
        None => StatusCode::ACCEPTED.into_response(),
    }
}

/// `^[a-z0-9]+(?:-[a-z0-9]+)*$` as zod words it; a bad path segment has an empty issue path.
const COURSE_PATTERN: &str = "Invalid string: must match pattern /^[a-z0-9]+(?:-[a-z0-9]+)*$/";
const NAME_PATTERN: &str = "Invalid string: must match pattern /^[A-Za-z0-9._-]+$/";

/// Exercise autosave fires per keystroke: `courses` at most once per 10 s per exercise (main.ts:417-424).
fn touch_courses(state: &AppState, key: String) {
    let now = std::time::Instant::now();
    let mut touched = state.touched.lock().expect("touched map lock");
    if let Some(last) = touched.get(&key) {
        if now.duration_since(*last) < Duration::from_secs(10) {
            return;
        }
    }
    touched.insert(key, now);
    drop(touched);
    state.events.emit(&json!({ "type": "courses" }));
}

/// `GET /api/exercises/:course`: the listed exercises, `[]` when the course has none.
async fn get_exercises(
    State(state): State<Arc<AppState>>,
    course: Result<Path<String>, PathRejection>,
) -> Response {
    let Ok(Path(course)) = course else {
        return not_found_response();
    };
    if !valid_course(&course) {
        return json_error(StatusCode::BAD_REQUEST, &format!(": {COURSE_PATTERN}"));
    }
    match exercises::list_exercises(&state.data_root, &course) {
        Ok(list) => Json(Value::Array(list)).into_response(),
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()),
    }
}

/// `GET /api/exercises/:course/:name`: the workspace (info plus editable files).
async fn get_workspace(
    State(state): State<Arc<AppState>>,
    path: Result<Path<(String, String)>, PathRejection>,
) -> Response {
    let Ok(Path((course, name))) = path else {
        return not_found_response();
    };
    if !valid_course(&course) {
        return json_error(StatusCode::BAD_REQUEST, &format!(": {COURSE_PATTERN}"));
    }
    match exercises::get_workspace(&state.data_root, &course, &name) {
        Ok(Some(workspace)) => Json(workspace).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "Esercizio non trovato"),
        Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()),
    }
}

/// One of `exerciseSave` / `exerciseRef` (main.ts:115-116); `sessionId` is accepted and ignored.
#[derive(Debug)]
struct ExerciseBody {
    course: String,
    name: String,
    path: String,
    content: String,
    base_version: Option<String>,
}

/// Zod's `.min`/`.max` count JS string length, which is UTF-16 code units.
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn push_issue(issues: &mut Vec<String>, key: &str, message: &str) {
    issues.push(format!("{key}: {message}"));
}

/// A required string key, with zod's text for a missing or non-string value.
fn required_string(
    object: &serde_json::Map<String, Value>,
    key: &str,
    issues: &mut Vec<String>,
) -> Option<String> {
    match object.get(key) {
        Some(Value::String(text)) => Some(text.clone()),
        Some(other) => {
            push_issue(
                issues,
                key,
                &format!(
                    "Invalid input: expected string, received {}",
                    js::js_type(other)
                ),
            );
            None
        }
        None => {
            push_issue(
                issues,
                key,
                "Invalid input: expected string, received undefined",
            );
            None
        }
    }
}

/// Hand-rolled zod: schema key order, issues joined by `"; "`. `Err` is the 400 to send.
fn exercise_body(bytes: &Bytes, save: bool) -> Result<ExerciseBody, Response> {
    let object = body_object(bytes)?;

    let mut issues = Vec::new();
    let course = required_string(&object, "course", &mut issues);
    if let Some(course) = &course {
        if !valid_course(course) {
            push_issue(&mut issues, "course", COURSE_PATTERN);
        }
    }
    let name = required_string(&object, "name", &mut issues);
    if let Some(name) = &name {
        if !exercises::safe_name(name) {
            push_issue(&mut issues, "name", NAME_PATTERN);
        }
    }

    let mut path = String::new();
    let mut content = String::new();
    let mut base_version = None;
    if save {
        if let Some(value) = required_string(&object, "path", &mut issues) {
            let len = utf16_len(&value);
            if len < 1 {
                push_issue(
                    &mut issues,
                    "path",
                    "Too small: expected string to have >=1 characters",
                );
            } else if len > 200 {
                push_issue(
                    &mut issues,
                    "path",
                    "Too big: expected string to have <=200 characters",
                );
            }
            path = value;
        }
        if let Some(value) = required_string(&object, "content", &mut issues) {
            if utf16_len(&value) > 200_000 {
                push_issue(
                    &mut issues,
                    "content",
                    "Too big: expected string to have <=200000 characters",
                );
            }
            content = value;
        }
        match object.get("baseVersion") {
            None => {}
            Some(Value::String(value)) => {
                if utf16_len(value) > 64 {
                    push_issue(
                        &mut issues,
                        "baseVersion",
                        "Too big: expected string to have <=64 characters",
                    );
                }
                base_version = Some(value.clone());
            }
            Some(other) => push_issue(
                &mut issues,
                "baseVersion",
                &format!(
                    "Invalid input: expected string, received {}",
                    js::js_type(other)
                ),
            ),
        }
    } else if let Some(other) = object.get("sessionId") {
        if !other.is_string() {
            push_issue(
                &mut issues,
                "sessionId",
                &format!(
                    "Invalid input: expected string, received {}",
                    js::js_type(other)
                ),
            );
        }
    }

    if !issues.is_empty() {
        return Err(json_error(StatusCode::BAD_REQUEST, &issues.join("; ")));
    }
    Ok(ExerciseBody {
        course: course.expect("a required string"),
        name: name.expect("a required string"),
        path,
        content,
        base_version,
    })
}

/// Reads and throws away the request body. A response sent while the body is unread makes hyper
/// drop the connection, which the client sees as a reset (ECONNRESET in the TS test).
async fn drain_body(body: Body) {
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        if chunk.is_err() {
            break;
        }
    }
}

/// `POST /api/exercises/:action` with `run|open|save|hint` (main.ts:411-460).
async fn post_exercise(
    State(state): State<Arc<AppState>>,
    action: Result<Path<String>, PathRejection>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Ok(Path(action)) = action else {
        return not_found_response();
    };
    if !matches!(action.as_str(), "run" | "open" | "save" | "hint") {
        return not_found_response();
    }
    let save = action == "save";
    if save {
        // Node checks the advertised length before reading: a 600 kB autosave is refused early.
        let too_big = headers
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .map(|value| value.trim().parse::<f64>().unwrap_or(0.0))
            .unwrap_or(0.0)
            > 600_000.0;
        if too_big {
            // Answering before reading makes hyper close the socket while the client still writes,
            // which undici reports as ECONNRESET; Node reads the body first, so drain it here.
            drain_body(body).await;
            return json_error(StatusCode::PAYLOAD_TOO_LARGE, "File troppo grande");
        }
    }
    let bytes = match axum::body::to_bytes(body, 16 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => return json_error(StatusCode::PAYLOAD_TOO_LARGE, "File troppo grande"),
    };
    let parsed = match exercise_body(&bytes, save) {
        Ok(parsed) => parsed,
        Err(response) => return response,
    };
    let course = parsed.course;
    let name = parsed.name;

    match action.as_str() {
        "run" => {
            if let Err(response) = exercise_dir(&state, &course, &name) {
                return response;
            }
            let cfg = exercises::default_run_config(state.npm_bin.as_deref());
            // Awaited here: a dropped request drops this future and kills the vitest tree.
            Json(
                exercises::run_exercise(&state.data_root, &course, &name, &cfg, &state.installs)
                    .await,
            )
            .into_response()
        }
        "open" => {
            let dir = match exercise_dir(&state, &course, &name) {
                Ok(dir) => dir,
                Err(response) => return response,
            };
            exercises::open_in_editor(&dir);
            Json(json!({ "ok": true })).into_response()
        }
        "save" => {
            let dir = match exercise_dir(&state, &course, &name) {
                Ok(dir) => dir,
                Err(response) => return response,
            };
            match exercises::save_exercise_file(
                &state.data_root,
                &course,
                &name,
                &parsed.path,
                &parsed.content,
                parsed.base_version.as_deref(),
            ) {
                Ok(()) => {
                    touch_courses(&state, format!("{course}/{name}"));
                    Json(json!({
                        "ok": true,
                        "version": exercises::file_version(&dir.join(&parsed.path)),
                    }))
                    .into_response()
                }
                Err(exercises::SaveError::Conflict) => (
                    StatusCode::CONFLICT,
                    Json(json!({ "error": exercises::CONFLICT, "code": "stale" })),
                )
                    .into_response(),
                Err(exercises::SaveError::Invalid(message)) => {
                    json_error(StatusCode::BAD_REQUEST, &message)
                }
                Err(exercises::SaveError::Io(error)) => {
                    json_error(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string())
                }
            }
        }
        "hint" => {
            if let Err(response) = exercise_dir(&state, &course, &name) {
                return response;
            }
            match exercises::reveal_hint(&state.data_root, &course, &name) {
                Ok(Some(info)) => {
                    touch_courses(&state, format!("{course}/{name}"));
                    Json(info).into_response()
                }
                Ok(None) => json_error(
                    StatusCode::NOT_FOUND,
                    "Nessun suggerimento per questo esercizio",
                ),
                Err(error) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()),
            }
        }
        _ => not_found_response(),
    }
}

/// The exercise directory, or Node's 404 (`exerciseDir`, main.ts:412-416).
fn exercise_dir(state: &AppState, course: &str, name: &str) -> Result<PathBuf, Response> {
    let dir = state
        .data_root
        .join("courses")
        .join(course)
        .join("exercises")
        .join(name);
    if dir.is_dir() {
        Ok(dir)
    } else {
        Err(json_error(StatusCode::NOT_FOUND, "Esercizio non trovato"))
    }
}

/// Mirrors `Number(env.LEARNER_PORT) || DEFAULT_PORT` followed by `listen` (main.ts:628,549-560).
///
/// Two documented divergences from JS `Number`: `0x`/`0o`/`0b` literals and `Infinity` are
/// non-numeric here, so they fall back to the default instead of picking a port or exiting.
pub fn port_from_env(v: Option<&str>) -> Result<u16, String> {
    let Some(raw) = v else {
        return Ok(DEFAULT_PORT);
    };
    let t = raw.trim();
    let numeric_chars = t
        .chars()
        .all(|c| matches!(c, '0'..='9' | '+' | '-' | '.' | 'e' | 'E'));
    if t.is_empty() || !numeric_chars {
        return Ok(DEFAULT_PORT);
    }
    let Ok(n) = t.parse::<f64>() else {
        return Ok(DEFAULT_PORT);
    };
    if n.is_nan() || n == 0.0 {
        return Ok(DEFAULT_PORT);
    }
    if n.is_finite() && n.fract() == 0.0 && (1.0..=65535.0).contains(&n) {
        return Ok(n as u16);
    }
    Err(format!("LEARNER_PORT non valido: {raw}"))
}

/// `proxi serve` flags. Help text is English: the CLI is a dev tool, not learner copy.
/// The doc comments are the help text.
#[derive(clap::Args, Debug, Default)]
pub struct ServeArgs {
    /// Code repo root (default: LEARNER_REPO_ROOT, then the binary's repo)
    #[arg(long, value_name = "PATH")]
    pub repo_root: Option<PathBuf>,
    /// Data folder (default: LEARNER_DATA_ROOT, .learner/config.json, ~/Documents/proxi-data)
    #[arg(long, value_name = "PATH")]
    pub data_root: Option<PathBuf>,
    /// Port; 0 = a free port (default: LEARNER_PORT, then 4317)
    #[arg(long, value_name = "PORT")]
    pub port: Option<u16>,
    /// Built UI folder (default: <repo root>/app/web/dist)
    #[arg(long, value_name = "PATH")]
    pub dist_dir: Option<PathBuf>,
    /// Extra folder the engine may read (repeatable; default: LEARNER_ADD_DIRS, then the repo's parent)
    #[arg(long, value_name = "PATH")]
    pub add_dir: Vec<PathBuf>,
    /// Claude executable (tests: a fake)
    #[arg(long, value_name = "PATH")]
    pub claude_bin: Option<PathBuf>,
    /// Extra argument before Claude's own (repeatable; tests: the fake script)
    #[arg(long = "claude-bin-arg", value_name = "ARG", allow_hyphen_values = true)]
    pub claude_bin_arg: Vec<String>,
    /// Antigravity executable (tests: a fake)
    #[arg(long, value_name = "PATH")]
    pub agy_bin: Option<PathBuf>,
    /// Extra argument before Antigravity's own (repeatable; tests: the fake script)
    #[arg(long = "agy-bin-arg", value_name = "ARG", allow_hyphen_values = true)]
    pub agy_bin_arg: Vec<String>,
    /// OpenCode executable (tests: a fake)
    #[arg(long, value_name = "PATH")]
    pub opencode_bin: Option<PathBuf>,
    /// Extra argument before OpenCode's own (repeatable; tests: the fake script)
    #[arg(long = "opencode-bin-arg", value_name = "ARG", allow_hyphen_values = true)]
    pub opencode_bin_arg: Vec<String>,
    /// npm executable (tests: a fake)
    #[arg(long, value_name = "PATH")]
    pub npm_bin: Option<PathBuf>,
    /// GitHub Releases latest.json URL (tests: a local fake)
    #[arg(long, value_name = "URL")]
    pub releases_url: Option<String>,
    /// Update public key file (tests: a custom key)
    #[arg(long, value_name = "PATH")]
    pub update_pubkey: Option<PathBuf>,
    /// AnkiConnect base URL (tests: a local fake)
    #[arg(long, value_name = "URL")]
    pub anki_url: Option<String>,
    /// GitHub base URL for the API and OAuth (tests: a local fake)
    #[arg(long, value_name = "URL")]
    pub github_url: Option<String>,
    /// Google base URL for OAuth and Drive (tests: a local fake)
    #[arg(long, value_name = "URL")]
    pub google_url: Option<String>,
    /// Hugging Face base URL (tests: a local fake)
    #[arg(long, value_name = "URL")]
    pub huggingface_url: Option<String>,
    /// Transcription service base URL (tests: a local fake)
    #[arg(long, value_name = "URL")]
    pub transcription_url: Option<String>,
    /// Keep secrets in memory instead of the OS store (tests)
    #[arg(long)]
    pub memory_secrets: bool,
    /// Skip the update check at startup (tests)
    #[arg(long)]
    pub no_update_check: bool,
}

/// The environment `proxi serve` reads, captured once (main.ts:627-636). No opencode fields: Node
/// hard-wires it to `"opencode"`.
#[derive(Debug, Default, Clone)]
pub struct ServeEnv {
    pub port: Option<String>,
    pub claude_bin_args: Option<String>,
    pub agy_bin: Option<String>,
    pub agy_bin_args: Option<String>,
    pub add_dirs: Option<String>,
}

impl ServeEnv {
    pub fn from_process() -> Self {
        let read = |name: &str| std::env::var(name).ok();
        Self {
            port: read("LEARNER_PORT"),
            claude_bin_args: read("LEARNER_CLAUDE_BIN_ARGS"),
            agy_bin: read("LEARNER_AGY_BIN"),
            agy_bin_args: read("LEARNER_AGY_BIN_ARGS"),
            add_dirs: read("LEARNER_ADD_DIRS"),
        }
    }
}

impl ServeArgs {
    /// The flag wins over the env; 0 stays 0 (ephemeral port).
    pub fn into_options(self, env: &ServeEnv) -> Result<ServerOptions, String> {
        let port = match self.port {
            Some(port) => port,
            None => port_from_env(env.port.as_deref())?,
        };
        // Flags win over the env (Node's `claudeBinArgs`: main.ts:170,631).
        let claude_args = bin_args(
            self.claude_bin_arg,
            "LEARNER_CLAUDE_BIN_ARGS",
            env.claude_bin_args.as_deref(),
        )?;
        let agy_args = bin_args(
            self.agy_bin_arg,
            "LEARNER_AGY_BIN_ARGS",
            env.agy_bin_args.as_deref(),
        )?;
        let agy = self.agy_bin.or_else(|| {
            env.agy_bin
                .as_deref()
                .filter(|raw| !raw.is_empty())
                .map(PathBuf::from)
        });
        // Flags win over the env (Node's `LEARNER_ADD_DIRS`, main.mjs); `None` keeps the
        // repo-parent default in `start`.
        let add_dirs = if !self.add_dir.is_empty() {
            Some(self.add_dir)
        } else {
            match env.add_dirs.as_deref() {
                Some(raw) if !raw.is_empty() => Some(
                    parse_bin_args_env("LEARNER_ADD_DIRS", raw)?
                        .into_iter()
                        .map(PathBuf::from)
                        .collect(),
                ),
                _ => None,
            }
        };
        let mut options = ServerOptions::new(self.repo_root.unwrap_or_else(data_root::repo_root));
        // `None` here keeps the env/config resolution in `start`.
        options.data_root = self.data_root;
        options.dist_dir = self.dist_dir;
        options.add_dirs = add_dirs;
        options.port = port;
        let update_pubkey = match self.update_pubkey {
            Some(path) => Some(
                std::fs::read_to_string(&path)
                    .map_err(|err| format!("{}: {err}", path.display()))?,
            ),
            None => None,
        };
        options.endpoints = Endpoints {
            anki: self.anki_url,
            github: self.github_url,
            google: self.google_url,
            huggingface: self.huggingface_url,
            releases: self.releases_url,
            transcription: self.transcription_url,
        };
        options.bins = EngineBins {
            claude: self.claude_bin,
            claude_args,
            agy,
            agy_args,
            // Node never reads an opencode env (main.ts:627-636): flags only.
            opencode: self.opencode_bin,
            opencode_args: self.opencode_bin_arg,
            npm: self.npm_bin,
        };
        options.update_pubkey = update_pubkey;
        options.memory_secrets = self.memory_secrets;
        options.check_update_on_start = !self.no_update_check;
        Ok(options)
    }
}

/// Flags win over the env; an unset or empty env value is no argument at all (Node's `||`).
fn bin_args(flags: Vec<String>, name: &str, env: Option<&str>) -> Result<Vec<String>, String> {
    if !flags.is_empty() {
        return Ok(flags);
    }
    match env {
        Some(raw) if !raw.is_empty() => parse_bin_args_env(name, raw),
        _ => Ok(Vec::new()),
    }
}

/// `LEARNER_<ENGINE>_BIN_ARGS`: JSON array of strings, like Node's `JSON.parse` (main.ts:631).
fn parse_bin_args_env(name: &str, raw: &str) -> Result<Vec<String>, String> {
    let invalid = || format!("{name} non valido: {raw}");
    let value: Value = serde_json::from_str(raw).map_err(|_| invalid())?;
    let Some(items) = value.as_array() else {
        return Err(invalid());
    };
    items
        .iter()
        .map(|item| item.as_str().map(str::to_string))
        .collect::<Option<Vec<String>>>()
        .ok_or_else(invalid)
}

pub fn serve_cli(args: ServeArgs) -> i32 {
    let opts = match args.into_options(&ServeEnv::from_process()) {
        Ok(opts) => opts,
        Err(message) => {
            eprintln!("Error: {message}");
            return 1;
        }
    };

    let runtime = match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("Error: {error}");
            return 1;
        }
    };

    let code = runtime.block_on(async move {
        let notify = Arc::new(tokio::sync::Notify::new());
        let mut opts = opts;
        let signal = notify.clone();
        opts.relaunch = Some(Arc::new(move || signal.notify_one()));
        match start(opts).await {
            Ok(server) => {
                println!("Proxi: {}", server.url);
                // The shell restarts the app after this exit (D9).
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = notify.notified() => {}
                }
                server.shutdown().await;
                0
            }
            Err(error) => {
                eprintln!("Error: {error}");
                1
            }
        }
    });
    // Do not wait for the blocking pool: a pass stuck on GitHub would keep quitting for minutes.
    runtime.shutdown_timeout(Duration::from_secs(1));
    code
}

#[cfg(test)]
mod tests {
    use clap::Parser;

    use super::*;

    /// Parses `serve` flags the way clap does inside `proxi serve`.
    #[derive(Parser)]
    struct ServeArgsParser {
        #[command(flatten)]
        args: ServeArgs,
    }

    fn parse_serve_args(args: &[&str]) -> Result<ServeArgs, clap::Error> {
        ServeArgsParser::try_parse_from(std::iter::once("proxi-serve").chain(args.iter().copied()))
            .map(|parsed| parsed.args)
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "proxi-server-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = std::fs::create_dir_all(&path);
        path
    }

    #[test]
    fn serve_args_port_flag_wins_over_env() {
        let env = ServeEnv {
            port: Some("5000".to_string()),
            ..Default::default()
        };
        let args = parse_serve_args(&["--port", "0"]).expect("parse --port 0");
        assert_eq!(args.into_options(&env).unwrap().port, 0);

        let args = parse_serve_args(&[]).expect("parse without a port");
        assert_eq!(args.into_options(&env).unwrap().port, 5000);

        let args = parse_serve_args(&[]).expect("parse without a port");
        assert_eq!(
            args.into_options(&ServeEnv::default()).unwrap().port,
            DEFAULT_PORT
        );
    }

    #[test]
    fn serve_args_invalid_env_port_is_an_error() {
        let args = parse_serve_args(&[]).expect("parse without a port");
        let Err(message) = args.into_options(&ServeEnv {
            port: Some("70000".to_string()),
            ..Default::default()
        }) else {
            panic!("expected an invalid LEARNER_PORT error");
        };
        assert!(message.starts_with("LEARNER_PORT non valido:"), "{message}");
    }

    #[test]
    fn serve_args_fill_endpoints_bins_and_secrets() {
        let args = parse_serve_args(&[
            "--repo-root",
            "r",
            "--data-root",
            "x",
            "--port",
            "4321",
            "--claude-bin",
            "c",
            "--claude-bin-arg",
            "x",
            "--claude-bin-arg",
            "--env-out",
            "--agy-bin",
            "a",
            "--agy-bin-arg",
            "x",
            "--opencode-bin",
            "o",
            "--opencode-bin-arg",
            "y",
            "--npm-bin",
            "n",
            "--releases-url",
            "http://releases",
            "--anki-url",
            "http://anki",
            "--github-url",
            "http://github",
            "--google-url",
            "http://google",
            "--huggingface-url",
            "http://hf",
            "--transcription-url",
            "http://stt",
            "--memory-secrets",
            "--no-update-check",
        ])
        .expect("parse full flags");
        let opts = args
            .into_options(&ServeEnv::default())
            .expect("into options");

        assert_eq!(opts.port, 4321);
        assert_eq!(opts.repo_root, PathBuf::from("r"));
        assert_eq!(opts.data_root, Some(PathBuf::from("x")));
        assert_eq!(
            opts.endpoints,
            Endpoints {
                anki: Some("http://anki".to_string()),
                github: Some("http://github".to_string()),
                google: Some("http://google".to_string()),
                huggingface: Some("http://hf".to_string()),
                releases: Some("http://releases".to_string()),
                transcription: Some("http://stt".to_string()),
            }
        );
        assert_eq!(
            opts.bins,
            EngineBins {
                claude: Some(PathBuf::from("c")),
                claude_args: vec!["x".to_string(), "--env-out".to_string()],
                agy: Some(PathBuf::from("a")),
                agy_args: vec!["x".to_string()],
                opencode: Some(PathBuf::from("o")),
                opencode_args: vec!["y".to_string()],
                npm: Some(PathBuf::from("n")),
            }
        );
        assert_eq!(opts.update_pubkey, None);
        assert!(opts.memory_secrets);
        assert!(!opts.check_update_on_start);
    }

    #[test]
    fn serve_args_update_pubkey_reads_file() {
        let dir = temp_dir("pubkey-read");
        let key_file = dir.join("test.pub");
        std::fs::write(&key_file, "custom-pubkey-content").expect("write test.pub");
        let path_str = key_file.display().to_string();

        let args = parse_serve_args(&["--update-pubkey", &path_str]).expect("parse flags");
        let opts = args
            .into_options(&ServeEnv::default())
            .expect("into options");
        assert_eq!(opts.update_pubkey, Some("custom-pubkey-content".to_string()));
    }

    #[test]
    fn serve_args_update_pubkey_missing_file_is_an_error() {
        let dir = temp_dir("pubkey-missing");
        let key_file = dir.join("nonexistent.pub");
        let path_str = key_file.display().to_string();

        let args = parse_serve_args(&["--update-pubkey", &path_str]).expect("parse flags");
        let Err(err) = args.into_options(&ServeEnv::default()) else {
            panic!("expected error on missing pubkey file");
        };
        assert!(err.contains(&path_str), "{err}");
    }

    #[test]
    fn serve_args_check_update_by_default() {
        let args = parse_serve_args(&[]).expect("parse without flags");
        assert!(
            args.into_options(&ServeEnv::default())
                .unwrap()
                .check_update_on_start
        );
    }

    #[test]
    fn serve_args_claude_args_fall_back_to_the_env_json() {
        let args = parse_serve_args(&["--claude-bin", "c"]).expect("parse the bin");
        let opts = args
            .into_options(&ServeEnv {
                claude_bin_args: Some(r#"["node","fake.mjs","--env-out"]"#.to_string()),
                ..Default::default()
            })
            .expect("into options");
        assert_eq!(opts.bins.claude_args, ["node", "fake.mjs", "--env-out"]);

        let args = parse_serve_args(&[]).expect("parse no flags");
        let opts = args
            .into_options(&ServeEnv {
                claude_bin_args: Some("[]".to_string()),
                ..Default::default()
            })
            .expect("into options");
        assert!(opts.bins.claude_args.is_empty());
    }

    #[test]
    fn serve_args_claude_args_flags_win_over_the_env() {
        let args = parse_serve_args(&["--claude-bin-arg", "flag"]).expect("parse the bin argument");
        let opts = args
            .into_options(&ServeEnv {
                claude_bin_args: Some(r#"["from-env"]"#.to_string()),
                ..Default::default()
            })
            .expect("into options");
        assert_eq!(opts.bins.claude_args, ["flag"]);
    }

    #[test]
    fn serve_args_invalid_claude_args_env_is_an_error() {
        for raw in ["not json", r#"{"args":["x"]}"#, r#"["x",1]"#] {
            let args = parse_serve_args(&[]).expect("parse no flags");
            let Err(message) = args.into_options(&ServeEnv {
                claude_bin_args: Some(raw.to_string()),
                ..Default::default()
            }) else {
                panic!("expected an invalid LEARNER_CLAUDE_BIN_ARGS error for {raw}");
            };
            assert!(
                message.starts_with("LEARNER_CLAUDE_BIN_ARGS non valido:"),
                "{message}"
            );
            assert!(message.contains(raw), "{message}");
        }
    }

    #[test]
    fn serve_args_agy_falls_back_to_the_env() {
        let args = parse_serve_args(&[]).expect("parse no flags");
        let opts = args
            .into_options(&ServeEnv {
                agy_bin: Some("a".to_string()),
                agy_bin_args: Some(r#"["node","fake-agy.mjs"]"#.to_string()),
                ..Default::default()
            })
            .expect("into options");
        assert_eq!(opts.bins.agy, Some(PathBuf::from("a")));
        assert_eq!(opts.bins.agy_args, ["node", "fake-agy.mjs"]);
        // No opencode env: without flags the bin is unset and its args empty.
        assert_eq!(opts.bins.opencode, None);
        assert!(opts.bins.opencode_args.is_empty());
    }

    #[test]
    fn serve_args_engine_flags_win_over_the_env() {
        let args = parse_serve_args(&[
            "--agy-bin",
            "flag",
            "--agy-bin-arg",
            "x",
            "--opencode-bin",
            "flag-oc",
            "--opencode-bin-arg",
            "y",
        ])
        .expect("parse the engine flags");
        let opts = args
            .into_options(&ServeEnv {
                agy_bin: Some("env".to_string()),
                agy_bin_args: Some(r#"["from-env"]"#.to_string()),
                ..Default::default()
            })
            .expect("into options");
        assert_eq!(opts.bins.agy, Some(PathBuf::from("flag")));
        assert_eq!(opts.bins.agy_args, ["x"]);
        assert_eq!(opts.bins.opencode, Some(PathBuf::from("flag-oc")));
        assert_eq!(opts.bins.opencode_args, ["y"]);
    }

    #[test]
    fn serve_args_invalid_agy_args_env_is_an_error() {
        for raw in ["not json", r#"{"args":["x"]}"#, r#"["x",1]"#] {
            let args = parse_serve_args(&[]).expect("parse no flags");
            let Err(message) = args.into_options(&ServeEnv {
                agy_bin_args: Some(raw.to_string()),
                ..Default::default()
            }) else {
                panic!("expected an invalid LEARNER_AGY_BIN_ARGS error for {raw}");
            };
            assert!(
                message.starts_with("LEARNER_AGY_BIN_ARGS non valido:"),
                "{message}"
            );
            assert!(message.contains(raw), "{message}");
        }
    }

    #[test]
    fn serve_args_empty_env_values_are_unset() {
        let args = parse_serve_args(&[]).expect("parse no flags");
        let opts = args
            .into_options(&ServeEnv {
                agy_bin: Some(String::new()),
                agy_bin_args: Some(String::new()),
                ..Default::default()
            })
            .expect("into options");
        assert_eq!(opts.bins.agy, None);
        assert!(opts.bins.agy_args.is_empty());
    }

    #[test]
    fn serve_args_dist_dir_flag() {
        let args = parse_serve_args(&["--dist-dir", "ui"]).expect("parse --dist-dir");
        let opts = args
            .into_options(&ServeEnv::default())
            .expect("into options");
        assert_eq!(opts.dist_dir, Some(PathBuf::from("ui")));

        let args = parse_serve_args(&[]).expect("parse no flags");
        let opts = args
            .into_options(&ServeEnv::default())
            .expect("into options");
        assert_eq!(opts.dist_dir, None);
    }

    #[test]
    fn serve_args_add_dir_flags_win_over_the_env() {
        let args = parse_serve_args(&["--add-dir", "/flag"]).expect("parse --add-dir");
        let opts = args
            .into_options(&ServeEnv {
                add_dirs: Some(r#"["/from-env"]"#.to_string()),
                ..Default::default()
            })
            .expect("into options");
        assert_eq!(opts.add_dirs, Some(vec![PathBuf::from("/flag")]));
    }

    #[test]
    fn serve_args_add_dirs_fall_back_to_the_env_json() {
        let args = parse_serve_args(&[]).expect("parse no flags");
        let opts = args
            .into_options(&ServeEnv {
                add_dirs: Some(r#"["/a","/b"]"#.to_string()),
                ..Default::default()
            })
            .expect("into options");
        assert_eq!(
            opts.add_dirs,
            Some(vec![PathBuf::from("/a"), PathBuf::from("/b")])
        );

        // An empty env value is unset: the repo-parent default stays.
        let args = parse_serve_args(&[]).expect("parse no flags");
        let opts = args
            .into_options(&ServeEnv {
                add_dirs: Some(String::new()),
                ..Default::default()
            })
            .expect("into options");
        assert_eq!(opts.add_dirs, None);
    }

    #[test]
    fn serve_args_invalid_add_dirs_env_is_an_error() {
        for raw in ["not json", r#"{"dirs":["x"]}"#, r#"["x",1]"#] {
            let args = parse_serve_args(&[]).expect("parse no flags");
            let Err(message) = args.into_options(&ServeEnv {
                add_dirs: Some(raw.to_string()),
                ..Default::default()
            }) else {
                panic!("expected an invalid LEARNER_ADD_DIRS error for {raw}");
            };
            assert!(
                message.starts_with("LEARNER_ADD_DIRS non valido:"),
                "{message}"
            );
            assert!(message.contains(raw), "{message}");
        }
    }

    #[test]
    fn port_defaults_when_unset_or_non_numeric() {
        for raw in [
            None,
            Some(""),
            Some("   "),
            Some("0"),
            Some("-0"),
            Some("abc"),
            Some("nan"),
            Some("inf"),
        ] {
            assert_eq!(port_from_env(raw), Ok(DEFAULT_PORT), "{raw:?}");
        }
    }

    #[test]
    fn port_parses_decimal_numbers_like_listen() {
        for (raw, want) in [
            (" 5000 ", 5000),
            ("+5000", 5000),
            ("5000.0", 5000),
            ("5e3", 5000),
            ("1", 1),
            ("65535", 65535),
        ] {
            assert_eq!(port_from_env(Some(raw)), Ok(want), "{raw}");
        }
    }

    #[test]
    fn port_rejects_numbers_listen_cannot_bind() {
        for raw in ["70000", "65536", "-1", "5000.5", "1e400"] {
            let message = port_from_env(Some(raw)).unwrap_err();
            assert!(message.contains(raw), "{raw}: {message}");
            assert!(message.starts_with("LEARNER_PORT non valido:"), "{message}");
        }
    }

    #[test]
    fn port_divergence_from_js_number_is_documented() {
        // JS Number("0x1388") is 5000 and Number("Infinity") is Infinity; we fall back to the
        // default for both (see the doc comment on port_from_env).
        assert_eq!(port_from_env(Some("0x1388")), Ok(DEFAULT_PORT));
        assert_eq!(port_from_env(Some("Infinity")), Ok(DEFAULT_PORT));
    }

    #[test]
    fn should_fetch_model_mirrors_the_node_gate() {
        let code = std::path::Path::new("/code");
        let temp = std::path::Path::new("/tmp/repo");
        assert!(should_fetch_model(code, code, None, None, None));
        assert!(should_fetch_model(temp, code, Some("http://hf"), None, None));
        assert!(!should_fetch_model(temp, code, None, None, None));

        // The env skip wins over both true cases.
        assert!(!should_fetch_model(code, code, None, Some("1"), None));
        assert!(!should_fetch_model(
            temp,
            code,
            Some("http://hf"),
            Some("1"),
            None
        ));
        assert!(should_fetch_model(code, code, None, Some("0"), None));

        // An explicit flag overrides the root/URL rule.
        assert!(!should_fetch_model(code, code, None, None, Some(false)));
        assert!(should_fetch_model(temp, code, None, None, Some(true)));
        assert!(!should_fetch_model(temp, code, None, Some("1"), Some(true)));
    }

    #[test]
    fn is_mcp_path_accepts_session_and_job_routes_only() {
        assert!(is_mcp_path("/mcp/abc"));
        assert!(is_mcp_path("/mcp/job"));
        assert!(is_mcp_path("/mcp/job/abc"));
        assert!(!is_mcp_path("/mcp/"));
        assert!(!is_mcp_path("/mcp/job/"));
        assert!(!is_mcp_path("/mcp/a/b"));
        assert!(!is_mcp_path("/mcp/job/a/b"));
        assert!(!is_mcp_path("/mcpx"));
    }

    #[test]
    fn server_options_leave_the_fetch_override_to_the_root_rule() {
        let opts = ServerOptions::new(PathBuf::from("repo"));
        assert!(opts.fetch_model_on_start.is_none());
    }

    /// Status and `error` text of a rejected body.
    async fn rejected<T: std::fmt::Debug>(result: Result<T, Response>) -> (StatusCode, String) {
        let response = result.expect_err("the body must be rejected");
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("read the error body");
        let body: Value = serde_json::from_slice(&bytes).expect("the error body is JSON");
        let error = body["error"].as_str().expect("error is a string");
        (status, error.to_string())
    }

    #[tokio::test]
    async fn course_from_body_matches_the_node_schema_errors() {
        let valid = course_from_body(&Bytes::from_static(br#"{"course":"demo"}"#));
        assert_eq!(valid.expect("a valid body"), "demo");

        let cases: [(&[u8], &str); 5] = [
            (b"{", "Invalid JSON body"),
            (b"[]", ": Invalid input: expected object, received array"),
            (
                b"{}",
                "course: Invalid input: expected string, received undefined",
            ),
            (
                br#"{"course":5}"#,
                "course: Invalid input: expected string, received number",
            ),
            (
                br#"{"course":"Bad"}"#,
                "course: Invalid string: must match pattern /^[a-z0-9]+(?:-[a-z0-9]+)*$/",
            ),
        ];
        for (body, want) in cases {
            let (status, error) = rejected(course_from_body(&Bytes::from_static(body))).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{want}");
            assert_eq!(error, want);
        }
    }

    #[tokio::test]
    async fn exercise_body_matches_the_node_schema_errors() {
        let valid = exercise_body(
            &Bytes::from_static(br#"{"course":"demo","name":"01-a","path":"a.js","content":"x"}"#),
            true,
        )
        .expect("a valid save body");
        assert_eq!(valid.course, "demo");
        assert_eq!(valid.name, "01-a");
        assert_eq!(valid.path, "a.js");
        assert_eq!(valid.content, "x");
        assert_eq!(valid.base_version, None);

        assert!(
            exercise_body(
                &Bytes::from_static(br#"{"course":"demo","name":"01-a","sessionId":"s"}"#),
                false,
            )
            .is_ok()
        );

        let cases: [(&[u8], bool, &str); 8] = [
            (b"{", true, "Invalid JSON body"),
            (
                b"[]",
                true,
                ": Invalid input: expected object, received array",
            ),
            (
                b"{}",
                true,
                "course: Invalid input: expected string, received undefined; name: Invalid input: expected string, received undefined; path: Invalid input: expected string, received undefined; content: Invalid input: expected string, received undefined",
            ),
            (
                br#"{"course":"Bad","name":"01-a","path":"a.js","content":"x"}"#,
                true,
                "course: Invalid string: must match pattern /^[a-z0-9]+(?:-[a-z0-9]+)*$/",
            ),
            (
                br#"{"course":"demo","name":"a b","path":"a.js","content":"x"}"#,
                true,
                "name: Invalid string: must match pattern /^[A-Za-z0-9._-]+$/",
            ),
            (
                br#"{"course":"demo","name":"01-a","path":"","content":"x"}"#,
                true,
                "path: Too small: expected string to have >=1 characters",
            ),
            (
                br#"{"course":"demo","name":"01-a","path":"a.js","content":"x","baseVersion":null}"#,
                true,
                "baseVersion: Invalid input: expected string, received null",
            ),
            (
                br#"{"course":"demo","name":"01-a","sessionId":5}"#,
                false,
                "sessionId: Invalid input: expected string, received number",
            ),
        ];
        for (body, save, want) in cases {
            let (status, error) = rejected(exercise_body(&Bytes::from_static(body), save)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{want}");
            assert_eq!(error, want);
        }
    }
}
