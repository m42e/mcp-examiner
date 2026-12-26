use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    future::Future,
    path::Path,
    sync::{Arc, Mutex as StdMutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use http::{HeaderName, HeaderValue};
use rmcp::{
    model::{
        CallToolRequestParams, ClientCapabilities, ClientInfo, GetPromptRequestParams,
        Implementation, JsonObject, ProtocolVersion, ReadResourceRequestParams, Tool,
    },
    service::{
        ClientCacheConfig, ClientLifecycleMode, ClientServiceExt, RoleClient, RunningService,
        ServiceError,
    },
    transport::{
        AuthClient, StreamableHttpClientTransport,
        streamable_http_client::{StreamableHttpClient, StreamableHttpClientTransportConfig},
    },
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tokio::{process::Command, sync::Mutex, time::timeout};
use tokio_util::sync::CancellationToken;

use crate::{
    ErrorKind, ErrorReport, HttpObservation, OAuthCredentialStore, OAuthSnapshot,
    ObservableHttpClient, PUBLISHED_PROTOCOL_VERSIONS, ProtocolSelection, Redactor,
    ResolutionContext, ResolutionError, ServerProfile, TransportConfig, TransportRecorder,
    oauth::authorization_manager,
    oauth::authorization_snapshot,
    process::{ProcessExit, ServerProcess},
    requests::{HttpRequestControl, Operation, Operations, RequestChannel, UserRequest},
    resolve_profile,
    sse::SseTransport,
};

/// Limit for the handshake and for each discovery list without a configured
/// timeout. Starting a server may include downloading it, as with `npx`.
const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(60);
/// Limit for calls without a configured timeout. Progress restarts it.
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(300);
/// How long rmcp waits for `server/discover` before it tries `initialize`.
const AUTO_DISCOVER_TIMEOUT: Duration = Duration::from_secs(10);
/// How long to wait for the event stream of a server that may use HTTP + SSE.
/// The server already answered another request, so it is running.
const SSE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// A closed connection is noticed slightly before the end of the process.
const EXIT_DETECTION_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_CONSOLE_LINES: usize = 2000;
/// Lines of output that are repeated in an error.
const MAX_ERROR_OUTPUT_LINES: usize = 20;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);
/// Lets the request timeout, which has the clearer error, fire first.
const HTTP_TIMEOUT_MARGIN: Duration = Duration::from_millis(250);

type LiveSession = RunningService<RoleClient, ClientInfo>;

/// Messages are shown to users. [`ProtocolError::report`] adds hints and details.
#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("The server '{0}' has not been trusted")]
    UntrustedProfile(String),
    #[error("The transport '{0}' is not supported yet")]
    UnsupportedTransport(String),
    #[error("Unknown protocol version '{0}'")]
    UnsupportedVersion(String),
    #[error("The environment variable '{0}' must be a string, number, boolean, or null")]
    InvalidEnvironmentValue(String),
    #[error("'{0}' is not a valid HTTP header name")]
    InvalidHeaderName(String),
    #[error("The value of the HTTP header '{0}' is not valid")]
    InvalidHeaderValue(String),
    #[error("Could not start '{command}': {source}")]
    Spawn {
        command: String,
        source: std::io::Error,
    },
    #[error("The working directory '{0}' does not exist")]
    MissingDirectory(String),
    #[error("The server process ended ({status})")]
    Exited {
        status: String,
        /// The last lines of its standard error, already redacted.
        output: String,
    },
    #[error("{}", _0.summary)]
    Failed(Box<ErrorReport>),
    #[error("The server requires an OAuth login")]
    OAuthAuthorizationRequired,
    #[error("The server rejected the configured credentials (HTTP 401)")]
    RejectedCredentials,
    #[error("OAuth failed: {0}")]
    OAuth(String),
    /// Both ways of automatic protocol negotiation failed.
    #[error("{legacy}")]
    AutoFallback {
        discover: Box<ProtocolError>,
        legacy: Box<ProtocolError>,
    },
    /// Neither Streamable HTTP nor the older HTTP + SSE worked.
    #[error("{http}")]
    TransportFallback {
        http: Box<ProtocolError>,
        sse: Box<ProtocolError>,
    },
    #[error("The server returned error {code}: {message}")]
    Server {
        code: i32,
        message: String,
        data: Option<Value>,
    },
    #[error("The server did not complete the connection within {0} ms")]
    ConnectTimeout(u64),
    #[error("The server did not answer within {0} ms")]
    RequestTimeout(u64),
    #[error("Cancelled")]
    Cancelled,
    #[error("The server was disconnected while the request was running")]
    Closed,
    #[error("The server did not tell its negotiated protocol version")]
    MissingPeerInfo,
    #[error("The server chose protocol {actual}, but {expected} was requested")]
    VersionMismatch { expected: String, actual: String },
    #[error("The server '{0}' is not connected")]
    NotConnected(String),
    #[error("Tool arguments must be a JSON object")]
    InvalidToolArguments,
    #[error("Prompt arguments must be a JSON object")]
    InvalidPromptArguments,
    #[error("Could not process MCP data: {0}")]
    Serialization(#[from] serde_json::Error),
    #[error("Could not stop the server: {0}")]
    Shutdown(String),
    #[error("The configuration is incomplete: {0}")]
    Resolution(#[from] ResolutionError),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSummary {
    pub name: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub input_schema: Value,
    pub output_schema: Option<Value>,
    pub annotations: Option<Value>,
    pub metadata: Option<Value>,
}

impl TryFrom<Tool> for ToolSummary {
    type Error = serde_json::Error;

    fn try_from(tool: Tool) -> Result<Self, Self::Error> {
        Ok(Self {
            name: tool.name.into_owned(),
            title: tool.title,
            description: tool.description.map(|description| description.into_owned()),
            input_schema: Value::Object(tool.input_schema.as_ref().clone()),
            output_schema: tool
                .output_schema
                .map(|schema| Value::Object(schema.as_ref().clone())),
            annotations: tool.annotations.map(serde_json::to_value).transpose()?,
            metadata: tool.meta.map(serde_json::to_value).transpose()?,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSnapshot {
    pub server_name: String,
    /// The transport in use: `stdio`, `http`, or `sse`.
    #[serde(default)]
    pub transport: String,
    pub protocol_version: String,
    pub authorization: Option<OAuthSnapshot>,
    pub server_info: Option<Value>,
    pub capabilities: Value,
    pub instructions: Option<String>,
    pub tools: Vec<ToolSummary>,
    pub resources: Vec<Value>,
    pub resource_templates: Vec<Value>,
    pub prompts: Vec<Value>,
    pub discovery_errors: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProtocolEventDirection {
    ClientToServer,
    ServerToClient,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolEvent {
    pub sequence: u64,
    pub elapsed_ms: u64,
    pub direction: ProtocolEventDirection,
    pub method: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConsoleSource {
    /// A line that the server printed to standard error.
    Stderr,
    /// Information about the server process.
    Process,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleLine {
    /// Position in the whole output. Old lines may have been discarded.
    pub sequence: u64,
    pub elapsed_ms: u64,
    pub source: ConsoleSource,
    pub text: String,
}

/// Protocol events and process output of a connection. They stay available
/// after it failed or ended.
struct EventLog {
    redactor: Redactor,
    started: Instant,
    events: Vec<ProtocolEvent>,
    console: VecDeque<ConsoleLine>,
}

#[derive(Clone)]
pub(crate) struct SharedEventLog(Arc<StdMutex<EventLog>>);

impl SharedEventLog {
    fn new(redactor: Redactor) -> Self {
        Self(Arc::new(StdMutex::new(EventLog {
            redactor,
            started: Instant::now(),
            events: Vec::new(),
            console: VecDeque::new(),
        })))
    }

    fn lock(&self) -> MutexGuard<'_, EventLog> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn record(&self, direction: ProtocolEventDirection, method: &str, payload: &Value) {
        let mut log = self.lock();
        let event = ProtocolEvent {
            sequence: log.events.len() as u64 + 1,
            elapsed_ms: log.started.elapsed().as_millis() as u64,
            direction,
            method: method.to_owned(),
            payload: log.redactor.redact_json(payload),
        };
        log.events.push(event);
    }

    pub(crate) fn record_console(&self, source: ConsoleSource, text: &str) {
        let mut log = self.lock();
        let line = ConsoleLine {
            sequence: log.console.back().map_or(1, |line| line.sequence + 1),
            elapsed_ms: log.started.elapsed().as_millis() as u64,
            source,
            text: log.redactor.redact_text(text),
        };
        if log.console.len() == MAX_CONSOLE_LINES {
            log.console.pop_front();
        }
        log.console.push_back(line);
    }

    /// The last lines the server printed.
    fn last_output(&self) -> String {
        let log = self.lock();
        let lines = log
            .console
            .iter()
            .filter(|line| line.source == ConsoleSource::Stderr)
            .map(|line| line.text.as_str())
            .collect::<Vec<_>>();
        lines[lines.len().saturating_sub(MAX_ERROR_OUTPUT_LINES)..].join("\n")
    }

    /// Replaces the error of a broken connection when the reason is that the
    /// server process ended.
    async fn explain(&self, error: ProtocolError, exit: Option<&ProcessExit>) -> ProtocolError {
        // After a deliberate disconnect the process also ends.
        let broken = !matches!(error, ProtocolError::Closed)
            && error.report().kind == ErrorKind::ConnectionClosed;
        let Some(exit) = exit.filter(|_| broken) else {
            return error;
        };
        match exit.within(EXIT_DETECTION_TIMEOUT).await {
            Some(status) => ProtocolError::Exited {
                status,
                output: self.last_output(),
            },
            None => error,
        }
    }

    /// Records the outcome of a request.
    fn record_result(
        &self,
        method: &str,
        result: Result<Value, ProtocolError>,
    ) -> Result<RecordedResponse, ProtocolError> {
        match result {
            Ok(raw) => {
                let redacted = self.lock().redactor.redact_json(&raw);
                self.record(ProtocolEventDirection::ServerToClient, method, &redacted);
                Ok(RecordedResponse { raw, redacted })
            }
            Err(error) => {
                self.record_error(method, &error);
                Err(error)
            }
        }
    }

    fn record_error(&self, method: &str, error: &ProtocolError) {
        let direction = match error {
            ProtocolError::Server { .. } => ProtocolEventDirection::ServerToClient,
            _ => ProtocolEventDirection::Internal,
        };
        self.record(
            direction,
            method,
            &serde_json::json!({"error": error.report()}),
        );
    }
}

/// Result of a request. Checks need the raw one, everything else that shows
/// or stores it uses the redacted one.
pub(crate) struct RecordedResponse {
    pub(crate) raw: Value,
    pub(crate) redacted: Value,
}

struct ManagedSession {
    service: LiveSession,
    requests: RequestChannel,
    log: SharedEventLog,
    transport_recorder: Option<TransportRecorder>,
    process: Option<ServerProcess>,
}

impl ManagedSession {
    /// Ends the session, including requests that are still running.
    async fn close(mut self) -> Result<(), ProtocolError> {
        self.log.record(
            ProtocolEventDirection::Internal,
            "session/disconnect",
            &Value::Null,
        );
        self.requests.closed.cancel();
        if let Some(http) = &self.requests.http {
            http.abort_all();
        }
        let closed = self.service.close_with_timeout(SHUTDOWN_TIMEOUT).await;
        if let Some(process) = self.process {
            process.stop().await;
        }
        match closed {
            Ok(Some(_)) => Ok(()),
            Ok(None) => Err(ProtocolError::Shutdown(format!(
                "it did not stop within {} ms",
                SHUTDOWN_TIMEOUT.as_millis()
            ))),
            Err(error) => Err(ProtocolError::Shutdown(error.to_string())),
        }
    }
}

#[derive(Default)]
struct SessionState {
    sessions: HashMap<String, ManagedSession>,
    logs: HashMap<String, SharedEventLog>,
    transport_histories: HashMap<String, Vec<HttpObservation>>,
    pending_transport_recorders: HashMap<String, TransportRecorder>,
}

/// Owns the live sessions. The state lock is only held for bookkeeping and
/// never while waiting for a server.
#[derive(Default)]
pub struct SessionManager {
    state: Mutex<SessionState>,
    operations: Operations,
}

impl SessionManager {
    pub async fn connect(
        &self,
        profile: &ServerProfile,
    ) -> Result<ConnectionSnapshot, ProtocolError> {
        self.connect_with_context(profile, &ResolutionContext::from_process())
            .await
    }

    pub async fn connect_with_context(
        &self,
        profile: &ServerProfile,
        context: &ResolutionContext,
    ) -> Result<ConnectionSnapshot, ProtocolError> {
        self.connect_with_context_and_oauth_store(profile, context, None)
            .await
    }

    pub async fn connect_with_context_and_oauth_store(
        &self,
        profile: &ServerProfile,
        context: &ResolutionContext,
        oauth_store: Option<Arc<dyn OAuthCredentialStore>>,
    ) -> Result<ConnectionSnapshot, ProtocolError> {
        let operation = self.operations.begin(&profile.name);
        let previous = self.state.lock().await.sessions.remove(&profile.name);
        if let Some(previous) = previous {
            previous.close().await?;
        }
        let log = SharedEventLog::new(Redactor::for_connection(profile, context));
        self.state
            .lock()
            .await
            .logs
            .insert(profile.name.clone(), log.clone());
        let result = tokio::select! {
            result = self.open_session(profile, context, oauth_store, log.clone()) => result,
            () = operation.cancelled() => Err(ProtocolError::Cancelled),
        };
        if let Err(error) = &result {
            log.record_error("session/connect", error);
        }
        result
    }

    /// Marks work on a server as running until the returned value is dropped,
    /// so that [`Self::cancel`] also covers the gaps between its requests.
    pub fn begin_operation(&self, server_name: &str) -> Operation {
        self.operations.begin(server_name)
    }

    /// Cancels the connection attempt and all requests that are running for a
    /// server. Returns whether there was anything to cancel.
    pub fn cancel(&self, server_name: &str) -> bool {
        self.operations.cancel(server_name)
    }

    async fn open_session(
        &self,
        profile: &ServerProfile,
        context: &ResolutionContext,
        oauth_store: Option<Arc<dyn OAuthCredentialStore>>,
        log: SharedEventLog,
    ) -> Result<ConnectionSnapshot, ProtocolError> {
        let redactor = Redactor::for_connection(profile, context);
        let profile = resolve_profile(profile, context)?;
        if !profile.trusted {
            return Err(ProtocolError::UntrustedProfile(profile.name.clone()));
        }

        let configured_timeout = profile
            .timeout_ms
            .filter(|timeout_ms| *timeout_ms > 0)
            .map(Duration::from_millis);
        let connect_timeout = configured_timeout.unwrap_or(DEFAULT_CONNECT_TIMEOUT);
        let request_timeout = configured_timeout.unwrap_or(DEFAULT_REQUEST_TIMEOUT);

        let (_, _, expected_version) = protocol_setup(&profile.protocol)?;
        let (session, transport, transport_recorder, http_control, process) = match &profile
            .transport
        {
            TransportConfig::Stdio {
                command,
                args,
                cwd,
                env,
                env_file,
            } => {
                let mut server = Command::new(command);
                server.args(args);
                if let Some(cwd) = cwd {
                    // Starting the process would only report a missing file.
                    if !Path::new(cwd).is_dir() {
                        return Err(ProtocolError::MissingDirectory(cwd.clone()));
                    }
                    server.current_dir(cwd);
                }
                debug_assert!(env_file.is_none());
                for (key, value) in env {
                    match environment_value(key, value)? {
                        Some(value) => {
                            server.env(key, value);
                        }
                        None => {
                            server.env_remove(key);
                        }
                    }
                }

                let (client_info, lifecycle, _) = protocol_setup(&profile.protocol)?;
                // A server may ignore `server/discover`. Give the fallback to
                // `initialize` the full timeout after that probe gave up.
                let probe_timeout = match &profile.protocol {
                    ProtocolSelection::Auto { .. } => AUTO_DISCOVER_TIMEOUT,
                    _ => Duration::ZERO,
                };
                let (process, transport) =
                    ServerProcess::spawn(server, log.clone()).map_err(|source| {
                        ProtocolError::Spawn {
                            command: command.clone(),
                            source,
                        }
                    })?;
                let session = await_connection(
                    async {
                        client_info
                            .serve_with_lifecycle(transport, lifecycle)
                            .await
                            .map_err(ProtocolError::from)
                    },
                    connect_timeout + probe_timeout,
                )
                .await;
                let session = match session {
                    Ok(session) => session,
                    Err(error) => return Err(log.explain(error, Some(&process.exit())).await),
                };
                (session, "stdio", None, None, Some(process))
            }
            TransportConfig::Http { url, headers, .. }
            | TransportConfig::Sse { url, headers, .. }
            | TransportConfig::Auto { url, headers, .. } => {
                // The recorder stays registered when connecting fails so that
                // the traffic can be inspected.
                let recorder = self
                    .oauth_transport_recorder(&profile.name, redactor.clone())
                    .await;
                // Boxed because the attempts together would overflow the stack
                // of a worker thread.
                let connect = |protocol: ProtocolSelection, transport: HttpTransport| {
                    Box::pin(open_http_session(
                        transport,
                        &profile,
                        url,
                        headers,
                        protocol,
                        oauth_store.clone(),
                        recorder.clone(),
                        connect_timeout,
                        request_timeout,
                    ))
                };
                let connect_sse = |endpoint_timeout: Duration| {
                    // The servers are older than `server/discover`.
                    let protocol = match &profile.protocol {
                        ProtocolSelection::Auto { legacy_version } => ProtocolSelection::Legacy {
                            version: legacy_version.clone(),
                        },
                        protocol => protocol.clone(),
                    };
                    connect(protocol, HttpTransport::Sse { endpoint_timeout })
                };
                let connect_streamable = async || {
                    let discover_error =
                        match connect(profile.protocol.clone(), HttpTransport::Streamable).await {
                            Err(error)
                                if !matches!(error, ProtocolError::OAuthAuthorizationRequired) =>
                            {
                                error
                            }
                            result => return result,
                        };
                    let ProtocolSelection::Auto { legacy_version } = &profile.protocol else {
                        return Err(discover_error);
                    };
                    let fallback = ProtocolSelection::Legacy {
                        version: legacy_version.clone(),
                    };
                    connect(fallback, HttpTransport::Streamable).await.map_err(
                        |error| match error {
                            ProtocolError::OAuthAuthorizationRequired => error,
                            legacy_error => ProtocolError::AutoFallback {
                                discover: Box::new(discover_error),
                                legacy: Box::new(legacy_error),
                            },
                        },
                    )
                };
                let connected = match &profile.transport {
                    TransportConfig::Sse { .. } => {
                        connect_sse(connect_timeout).await.map(|it| (it, "sse"))
                    }
                    TransportConfig::Auto { .. } => match connect_streamable().await {
                        Err(http_error)
                            if !is_modern(&profile.protocol)?
                                && recorder.rejects_streamable_http() =>
                        {
                            let requests = recorder.request_count();
                            connect_sse(SSE_PROBE_TIMEOUT.min(connect_timeout))
                                .await
                                .map(|it| (it, "sse"))
                                .map_err(|error| match error {
                                    ProtocolError::OAuthAuthorizationRequired => error,
                                    // The server does use HTTP + SSE.
                                    error if recorder.opened_event_stream(requests) => error,
                                    sse_error => ProtocolError::TransportFallback {
                                        http: Box::new(http_error),
                                        sse: Box::new(sse_error),
                                    },
                                })
                        }
                        result => result.map(|it| (it, "http")),
                    },
                    _ => connect_streamable().await.map(|it| (it, "http")),
                };
                let ((session, control), transport) = connected.map_err(|error| match error {
                    ProtocolError::OAuthAuthorizationRequired => {
                        login_or_rejection(&profile, headers)
                    }
                    error => error,
                })?;
                (session, transport, Some(recorder), Some(control), None)
            }
            other => {
                return Err(ProtocolError::UnsupportedTransport(
                    transport_name(other).to_owned(),
                ));
            }
        };

        let has_oauth = oauth_configured(&profile)
            || match oauth_store.as_ref() {
                Some(store) => store.load().await.ok().flatten().is_some(),
                None => false,
            };
        let authorization = if has_oauth {
            timeout(
                connect_timeout,
                authorization_snapshot(&profile, oauth_store.clone(), transport_recorder.clone()),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
        } else {
            None
        };

        session
            .set_response_cache_config(ClientCacheConfig::disabled())
            .await;

        let peer_info = session.peer_info().ok_or(ProtocolError::MissingPeerInfo)?;

        if let Some(expected) = expected_version {
            if peer_info.protocol_version != expected {
                let actual = peer_info.protocol_version.to_string();
                let expected = expected.to_string();
                session
                    .cancel()
                    .await
                    .map_err(|error| ProtocolError::Shutdown(error.to_string()))?;
                return Err(ProtocolError::VersionMismatch { expected, actual });
            }
        }

        let mut discovery_errors = BTreeMap::new();
        let tools = if peer_info.capabilities.tools.is_some() {
            match discover(connect_timeout, session.list_all_tools()).await {
                Ok(tools) => match tools
                    .into_iter()
                    .map(ToolSummary::try_from)
                    .collect::<Result<Vec<_>, _>>()
                {
                    Ok(tools) => tools,
                    Err(error) => {
                        discovery_errors.insert("tools".to_owned(), error_text(error));
                        Vec::new()
                    }
                },
                Err(error) => {
                    discovery_errors.insert("tools".to_owned(), error_text(error));
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };

        let resources = if peer_info.capabilities.resources.is_some() {
            match discover(connect_timeout, session.list_all_resources()).await {
                Ok(resources) => serialize_items(resources)?,
                Err(error) => {
                    discovery_errors.insert("resources".to_owned(), error_text(error));
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };

        let resource_templates = if peer_info.capabilities.resources.is_some() {
            match discover(connect_timeout, session.list_all_resource_templates()).await {
                Ok(templates) => serialize_items(templates)?,
                Err(error) => {
                    discovery_errors.insert("resourceTemplates".to_owned(), error_text(error));
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };

        let prompts = if peer_info.capabilities.prompts.is_some() {
            match discover(connect_timeout, session.list_all_prompts()).await {
                Ok(prompts) => serialize_items(prompts)?,
                Err(error) => {
                    discovery_errors.insert("prompts".to_owned(), error_text(error));
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };

        let snapshot = ConnectionSnapshot {
            server_name: profile.name.clone(),
            transport: transport.to_owned(),
            protocol_version: peer_info.protocol_version.to_string(),
            authorization,
            server_info: peer_info
                .server_info
                .as_ref()
                .map(serde_json::to_value)
                .transpose()?,
            capabilities: serde_json::to_value(&peer_info.capabilities)?,
            instructions: peer_info.instructions.clone(),
            tools,
            resources,
            resource_templates,
            prompts,
            discovery_errors,
        };

        log.record(
            ProtocolEventDirection::Internal,
            "session/connect",
            &serde_json::json!({
                "transport": snapshot.transport,
                "protocolVersion": snapshot.protocol_version,
                "tools": snapshot.tools.len(),
                "resources": snapshot.resources.len(),
                "resourceTemplates": snapshot.resource_templates.len(),
                "prompts": snapshot.prompts.len(),
                "discoveryErrors": snapshot.discovery_errors,
            }),
        );
        let managed = ManagedSession {
            requests: RequestChannel {
                peer: session.peer().clone(),
                http: http_control,
                timeout: request_timeout,
                closed: CancellationToken::new(),
            },
            service: session,
            log,
            transport_recorder,
            process,
        };
        let mut state = self.state.lock().await;
        state.pending_transport_recorders.remove(&profile.name);
        state.transport_histories.remove(&profile.name);
        state.sessions.insert(profile.name.clone(), managed);

        Ok(snapshot)
    }

    /// Sends a request and records it. Other sessions and calls stay usable
    /// while the server is working.
    async fn request(
        &self,
        server_name: &str,
        method: &str,
        payload: Value,
        request: UserRequest,
    ) -> Result<RecordedResponse, ProtocolError> {
        let operation = self.operations.begin(server_name);
        let (requests, log, exit) = {
            let state = self.state.lock().await;
            let session = state
                .sessions
                .get(server_name)
                .ok_or_else(|| ProtocolError::NotConnected(server_name.to_owned()))?;
            let exit = session.process.as_ref().map(ServerProcess::exit);
            (session.requests.clone(), session.log.clone(), exit)
        };
        if let Some(arguments) = payload.get("arguments") {
            log.lock().redactor.register_sensitive_json(arguments);
        }
        log.record(ProtocolEventDirection::ClientToServer, method, &payload);
        let result = match requests.send(request, &operation).await {
            Ok(result) => Ok(result),
            Err(error) => Err(log.explain(error, exit.as_ref()).await),
        };
        log.record_result(method, result)
    }

    pub async fn call_tool(
        &self,
        server_name: &str,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value, ProtocolError> {
        self.tool_response(server_name, tool_name, arguments)
            .await
            .map(|response| response.redacted)
    }

    pub(crate) async fn tool_response(
        &self,
        server_name: &str,
        tool_name: &str,
        arguments: Value,
    ) -> Result<RecordedResponse, ProtocolError> {
        let arguments = match arguments {
            Value::Object(arguments) => arguments,
            Value::Null => JsonObject::new(),
            _ => return Err(ProtocolError::InvalidToolArguments),
        };
        self.request(
            server_name,
            "tools/call",
            serde_json::json!({"name": tool_name, "arguments": arguments}),
            UserRequest::CallTool(
                CallToolRequestParams::new(tool_name.to_owned()).with_arguments(arguments),
            ),
        )
        .await
    }

    pub async fn disconnect(&self, server_name: &str) -> Result<(), ProtocolError> {
        let session = self
            .state
            .lock()
            .await
            .sessions
            .remove(server_name)
            .ok_or_else(|| ProtocolError::NotConnected(server_name.to_owned()))?;
        let recorder = session.transport_recorder.clone();
        let shutdown = session.close().await;
        let observations = recorder
            .as_ref()
            .map(TransportRecorder::observations)
            .unwrap_or_default();
        self.state
            .lock()
            .await
            .transport_histories
            .insert(server_name.to_owned(), observations);
        shutdown
    }

    pub async fn read_resource(
        &self,
        server_name: &str,
        uri: &str,
    ) -> Result<Value, ProtocolError> {
        self.resource_response(server_name, uri)
            .await
            .map(|response| response.redacted)
    }

    pub(crate) async fn resource_response(
        &self,
        server_name: &str,
        uri: &str,
    ) -> Result<RecordedResponse, ProtocolError> {
        self.request(
            server_name,
            "resources/read",
            serde_json::json!({"uri": uri}),
            UserRequest::ReadResource(ReadResourceRequestParams::new(uri)),
        )
        .await
    }

    pub async fn get_prompt(
        &self,
        server_name: &str,
        prompt_name: &str,
        arguments: Value,
    ) -> Result<Value, ProtocolError> {
        self.prompt_response(server_name, prompt_name, arguments)
            .await
            .map(|response| response.redacted)
    }

    pub(crate) async fn prompt_response(
        &self,
        server_name: &str,
        prompt_name: &str,
        arguments: Value,
    ) -> Result<RecordedResponse, ProtocolError> {
        let arguments = match arguments {
            Value::Object(arguments) => arguments,
            Value::Null => JsonObject::new(),
            _ => return Err(ProtocolError::InvalidPromptArguments),
        };
        self.request(
            server_name,
            "prompts/get",
            serde_json::json!({"name": prompt_name, "arguments": arguments}),
            UserRequest::GetPrompt(
                GetPromptRequestParams::new(prompt_name.to_owned()).with_arguments(arguments),
            ),
        )
        .await
    }

    pub async fn events(&self, server_name: &str) -> Vec<ProtocolEvent> {
        let state = self.state.lock().await;
        state
            .logs
            .get(server_name)
            .map(|log| log.lock().events.clone())
            .unwrap_or_default()
    }

    /// Output of the server process of the latest connection.
    pub async fn console(&self, server_name: &str) -> Vec<ConsoleLine> {
        let state = self.state.lock().await;
        state
            .logs
            .get(server_name)
            .map(|log| log.lock().console.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub async fn http_observations(&self, server_name: &str) -> Vec<HttpObservation> {
        let state = self.state.lock().await;
        state
            .sessions
            .get(server_name)
            .and_then(|session| session.transport_recorder.as_ref())
            .map(TransportRecorder::observations)
            .or_else(|| {
                state
                    .pending_transport_recorders
                    .get(server_name)
                    .map(TransportRecorder::observations)
            })
            .or_else(|| state.transport_histories.get(server_name).cloned())
            .unwrap_or_default()
    }

    pub async fn oauth_transport_recorder(
        &self,
        server_name: &str,
        redactor: Redactor,
    ) -> TransportRecorder {
        let mut state = self.state.lock().await;
        state
            .pending_transport_recorders
            .entry(server_name.to_owned())
            .or_insert_with(|| TransportRecorder::new(redactor))
            .clone()
    }
}

#[derive(Clone, Copy)]
enum HttpTransport {
    Streamable,
    /// The older transport with a separate event stream.
    Sse {
        endpoint_timeout: Duration,
    },
}

/// Connects to an HTTP server with one transport and protocol selection.
#[allow(clippy::too_many_arguments)]
async fn open_http_session(
    transport: HttpTransport,
    profile: &ServerProfile,
    url: &str,
    headers: &BTreeMap<String, String>,
    protocol: ProtocolSelection,
    oauth_store: Option<Arc<dyn OAuthCredentialStore>>,
    recorder: TransportRecorder,
    connect_timeout: Duration,
    request_timeout: Duration,
) -> Result<(LiveSession, HttpRequestControl), ProtocolError> {
    let control = HttpRequestControl::new(request_timeout + HTTP_TIMEOUT_MARGIN);
    // Stops a request that is still waiting when connecting fails or is cancelled.
    let abort_on_drop = AbortOnDrop(Some((control.clone(), recorder.clone())));
    let session = await_connection(
        async {
            let (client_info, lifecycle, _) = protocol_setup(&protocol)?;
            let headers = parse_headers(headers)?;
            let mut client = ObservableHttpClient::new(recorder.clone(), control.clone());
            if matches!(transport, HttpTransport::Sse { .. }) {
                client = client.with_answers_on_stream();
            }
            match authorization_manager(profile, oauth_store, Some(recorder)).await? {
                Some(mut manager) => {
                    manager
                        .initialize_from_store()
                        .await
                        .map_err(|error| ProtocolError::OAuth(error.to_string()))?;
                    let client = AuthClient::new(client, manager);
                    serve_http(client, transport, url, headers, client_info, lifecycle).await
                }
                None => serve_http(client, transport, url, headers, client_info, lifecycle).await,
            }
        },
        connect_timeout,
    )
    .await?;
    abort_on_drop.disarm();
    Ok((session, control))
}

async fn serve_http<C>(
    client: C,
    transport: HttpTransport,
    url: &str,
    headers: HashMap<HeaderName, HeaderValue>,
    client_info: ClientInfo,
    lifecycle: ClientLifecycleMode,
) -> Result<LiveSession, ProtocolError>
where
    C: StreamableHttpClient<Error = reqwest::Error> + Sync,
{
    match transport {
        HttpTransport::Streamable => {
            let config = StreamableHttpClientTransportConfig::with_uri(url.to_owned())
                .custom_headers(headers);
            let transport = StreamableHttpClientTransport::with_client(client, config);
            client_info.serve_with_lifecycle(transport, lifecycle).await
        }
        HttpTransport::Sse { endpoint_timeout } => {
            let transport = timeout(endpoint_timeout, SseTransport::open(client, url, headers))
                .await
                .map_err(
                    |_| ProtocolError::ConnectTimeout(endpoint_timeout.as_millis() as u64),
                )??;
            client_info.serve_with_lifecycle(transport, lifecycle).await
        }
    }
    .map_err(ProtocolError::from)
}

struct AbortOnDrop(Option<(HttpRequestControl, TransportRecorder)>);

impl AbortOnDrop {
    fn disarm(mut self) {
        self.0 = None;
    }
}

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some((control, recorder)) = &self.0 {
            control.abort_all();
            recorder.finish_unanswered("the connection attempt ended before the server responded");
        }
    }
}

/// Limits a discovery request, which may span any number of pages.
async fn discover<T>(
    limit: Duration,
    request: impl Future<Output = Result<T, ServiceError>>,
) -> Result<T, ProtocolError> {
    match timeout(limit, request).await {
        Ok(result) => result.map_err(ProtocolError::from),
        Err(_) => Err(ProtocolError::RequestTimeout(limit.as_millis() as u64)),
    }
}

fn error_text(error: impl Into<ProtocolError>) -> String {
    error.into().report().to_string()
}

fn serialize_items<T: Serialize>(items: Vec<T>) -> Result<Vec<Value>, serde_json::Error> {
    items.into_iter().map(serde_json::to_value).collect()
}

fn protocol_setup(
    selection: &ProtocolSelection,
) -> Result<(ClientInfo, ClientLifecycleMode, Option<ProtocolVersion>), ProtocolError> {
    let identity =
        Implementation::new("mcp-examiner", env!("CARGO_PKG_VERSION")).with_title("MCP Examiner");
    let mut ui_extension = JsonObject::new();
    ui_extension.insert(
        "mimeTypes".to_owned(),
        serde_json::json!(["text/html;profile=mcp-app"]),
    );
    let mut capabilities = ClientCapabilities::default();
    capabilities.extensions = Some(BTreeMap::from([(
        "io.modelcontextprotocol/ui".to_owned(),
        ui_extension,
    )]));

    match selection {
        ProtocolSelection::Legacy { version } => {
            let version = version
                .as_deref()
                .map(parse_protocol_version)
                .transpose()?
                .unwrap_or(ProtocolVersion::V_2025_11_25);
            Ok((
                ClientInfo::new(capabilities, identity).with_protocol_version(version.clone()),
                ClientLifecycleMode::Initialize,
                Some(version),
            ))
        }
        ProtocolSelection::Auto { legacy_version } => {
            let legacy_version = legacy_version
                .as_deref()
                .map(parse_protocol_version)
                .transpose()?
                .unwrap_or(ProtocolVersion::V_2025_11_25);
            Ok((
                ClientInfo::new(capabilities, identity)
                    .with_protocol_version(legacy_version.clone()),
                ClientLifecycleMode::Auto {
                    preferred_versions: vec![ProtocolVersion::V_2026_07_28],
                    legacy_version: Some(legacy_version),
                },
                None,
            ))
        }
        ProtocolSelection::Modern => Ok((
            ClientInfo::new(capabilities, identity)
                .with_protocol_version(ProtocolVersion::V_2026_07_28),
            ClientLifecycleMode::Discover {
                preferred_versions: vec![ProtocolVersion::V_2026_07_28],
            },
            Some(ProtocolVersion::V_2026_07_28),
        )),
        ProtocolSelection::Exact { version } => {
            let version = parse_protocol_version(version)?;
            let lifecycle = if version == ProtocolVersion::V_2026_07_28 {
                ClientLifecycleMode::Discover {
                    preferred_versions: vec![version.clone()],
                }
            } else {
                ClientLifecycleMode::Initialize
            };
            Ok((
                ClientInfo::new(capabilities, identity).with_protocol_version(version.clone()),
                lifecycle,
                Some(version),
            ))
        }
    }
}

/// Whether only a protocol version is accepted that HTTP + SSE cannot offer.
fn is_modern(selection: &ProtocolSelection) -> Result<bool, ProtocolError> {
    let (_, lifecycle, _) = protocol_setup(selection)?;
    Ok(matches!(lifecycle, ClientLifecycleMode::Discover { .. }))
}

async fn await_connection(
    connection: impl Future<Output = Result<LiveSession, ProtocolError>>,
    limit: Duration,
) -> Result<LiveSession, ProtocolError> {
    timeout(limit, connection)
        .await
        .unwrap_or_else(|_| Err(ProtocolError::ConnectTimeout(limit.as_millis() as u64)))
}

/// A server that has a static Authorization header rejected it, so opening a
/// login page would hide the actual problem.
fn login_or_rejection(
    profile: &ServerProfile,
    headers: &BTreeMap<String, String>,
) -> ProtocolError {
    let has_credentials = headers
        .keys()
        .any(|name| name.eq_ignore_ascii_case("authorization"));
    if has_credentials && !oauth_configured(profile) {
        ProtocolError::RejectedCredentials
    } else {
        ProtocolError::OAuthAuthorizationRequired
    }
}

fn parse_protocol_version(version: &str) -> Result<ProtocolVersion, ProtocolError> {
    if !PUBLISHED_PROTOCOL_VERSIONS.contains(&version) {
        return Err(ProtocolError::UnsupportedVersion(version.to_owned()));
    }
    Ok(serde_json::from_value(Value::String(version.to_owned()))?)
}

fn environment_value(key: &str, value: &Value) -> Result<Option<String>, ProtocolError> {
    match value {
        Value::String(value) => Ok(Some(value.clone())),
        Value::Number(value) => Ok(Some(value.to_string())),
        Value::Bool(value) => Ok(Some(value.to_string())),
        Value::Null => Ok(None),
        _ => Err(ProtocolError::InvalidEnvironmentValue(key.to_owned())),
    }
}

fn parse_headers(
    headers: &std::collections::BTreeMap<String, String>,
) -> Result<HashMap<HeaderName, HeaderValue>, ProtocolError> {
    headers
        .iter()
        .map(|(name, value)| {
            let header_name = name
                .parse::<HeaderName>()
                .map_err(|_| ProtocolError::InvalidHeaderName(name.clone()))?;
            let header_value = value
                .parse::<HeaderValue>()
                .map_err(|_| ProtocolError::InvalidHeaderValue(name.clone()))?;
            Ok((header_name, header_value))
        })
        .collect()
}

fn transport_name(transport: &TransportConfig) -> &'static str {
    match transport {
        TransportConfig::Stdio { .. } => "stdio",
        TransportConfig::Http { .. } => "http",
        TransportConfig::Sse { .. } => "sse",
        TransportConfig::Auto { .. } => "auto",
        TransportConfig::Websocket { .. } => "websocket",
    }
}

fn oauth_configured(profile: &ServerProfile) -> bool {
    matches!(
        &profile.transport,
        TransportConfig::Http { oauth: Some(_), .. }
            | TransportConfig::Sse { oauth: Some(_), .. }
            | TransportConfig::Auto { oauth: Some(_), .. }
    )
}

#[cfg(test)]
mod tests {
    use std::{
        collections::BTreeMap,
        net::{TcpListener, TcpStream},
        path::PathBuf,
        process::Stdio,
    };

    use super::*;
    use crate::{ConfigSourceKind, FORMAT_VERSION, ProfileSource, REDACTED};

    fn fixture_profile() -> ServerProfile {
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/fixtures/servers/basic-stdio.mjs");
        ServerProfile {
            format_version: FORMAT_VERSION,
            name: "basic-fixture".to_owned(),
            transport: TransportConfig::Stdio {
                command: "node".to_owned(),
                args: vec![fixture.to_string_lossy().into_owned()],
                cwd: None,
                env: BTreeMap::new(),
                env_file: None,
            },
            protocol: ProtocolSelection::Exact {
                version: "2025-11-25".to_owned(),
            },
            source: ProfileSource {
                kind: ConfigSourceKind::Generic,
                path: None,
                scope: None,
            },
            timeout_ms: Some(5_000),
            trusted: true,
        }
    }

    fn http_fixture_profile(port: u16) -> ServerProfile {
        ServerProfile {
            format_version: FORMAT_VERSION,
            name: "http-fixture".to_owned(),
            transport: TransportConfig::Http {
                url: format!("http://127.0.0.1:{port}/mcp"),
                headers: BTreeMap::from([
                    ("X-MCP-Examiner".to_owned(), "fixture".to_owned()),
                    ("X-API-Key".to_owned(), "http-secret-4d2a".to_owned()),
                ]),
                oauth: None,
            },
            protocol: ProtocolSelection::Exact {
                version: "2025-11-25".to_owned(),
            },
            source: ProfileSource {
                kind: ConfigSourceKind::Generic,
                path: None,
                scope: None,
            },
            timeout_ms: Some(5_000),
            trusted: true,
        }
    }

    async fn wait_for_fixture(port: u16) {
        for _ in 0..100 {
            if TcpStream::connect(("127.0.0.1", port)).is_ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("HTTP fixture did not start on port {port}");
    }

    #[tokio::test]
    async fn connects_lists_calls_and_disconnects_stdio_server() {
        let manager = SessionManager::default();
        let snapshot = manager.connect(&fixture_profile()).await.unwrap();

        assert_eq!(snapshot.protocol_version, "2025-11-25");
        assert_eq!(snapshot.tools.len(), 1);
        assert_eq!(snapshot.tools[0].name, "echo");
        assert_eq!(snapshot.resources[0]["uri"], "fixture://readme");
        assert_eq!(snapshot.prompts[0]["name"], "greeting");

        let result = manager
            .call_tool(
                "basic-fixture",
                "echo",
                serde_json::json!({ "message": "hello" }),
            )
            .await
            .unwrap();
        assert_eq!(result["content"][0]["text"], "hello");

        let resource = manager
            .read_resource("basic-fixture", "fixture://readme")
            .await
            .unwrap();
        assert_eq!(resource["contents"][0]["text"], "Fixture resource");

        let prompt = manager
            .get_prompt(
                "basic-fixture",
                "greeting",
                serde_json::json!({ "name": "Ada" }),
            )
            .await
            .unwrap();
        assert_eq!(prompt["messages"][0]["content"]["text"], "Hello, Ada!");

        manager.disconnect("basic-fixture").await.unwrap();

        let events = manager.events("basic-fixture").await;
        assert_eq!(events.first().unwrap().method, "session/connect");
        assert_eq!(events.last().unwrap().method, "session/disconnect");
        assert!(events.iter().any(|event| {
            event.method == "tools/call"
                && event.direction == ProtocolEventDirection::ClientToServer
        }));
    }

    #[tokio::test]
    async fn redacts_sensitive_arguments_from_protocol_history() {
        let manager = SessionManager::default();
        manager.connect(&fixture_profile()).await.unwrap();
        let sentinel = "protocol-secret-c5f9";

        let response = manager
            .call_tool(
                "basic-fixture",
                "echo",
                serde_json::json!({"message": sentinel, "apiToken": sentinel}),
            )
            .await
            .unwrap();
        manager.disconnect("basic-fixture").await.unwrap();
        let serialized = serde_json::to_string(&manager.events("basic-fixture").await).unwrap();

        assert_eq!(response["content"][0]["text"], REDACTED);
        assert!(!serialized.contains(sentinel));
        assert!(serialized.contains(REDACTED));
    }

    #[tokio::test]
    async fn refuses_untrusted_profiles() {
        let manager = SessionManager::default();
        let mut profile = fixture_profile();
        profile.trusted = false;

        let error = manager.connect(&profile).await.unwrap_err();

        assert!(matches!(error, ProtocolError::UntrustedProfile(_)));
    }

    #[tokio::test]
    async fn connects_lists_calls_and_disconnects_http_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/fixtures/servers/basic-http.mjs");
        let mut server = Command::new("node")
            .arg(fixture)
            .arg(port.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        wait_for_fixture(port).await;

        let manager = SessionManager::default();
        let snapshot = manager.connect(&http_fixture_profile(port)).await.unwrap();
        assert_eq!(snapshot.protocol_version, "2025-11-25");
        assert_eq!(snapshot.tools[0].name, "echo");

        let result = manager
            .call_tool(
                "http-fixture",
                "echo",
                serde_json::json!({ "message": "over http" }),
            )
            .await
            .unwrap();
        assert_eq!(result["content"][0]["text"], "over http");

        manager.disconnect("http-fixture").await.unwrap();
        let observations = manager.http_observations("http-fixture").await;
        assert!(observations.iter().any(|event| event.method == "POST"));
        assert!(observations.iter().any(|event| event.method == "DELETE"));
        assert!(observations.iter().any(|event| {
            event
                .response_body
                .as_ref()
                .is_some_and(|body| body["result"]["content"][0]["text"] == "over http")
        }));
        let serialized = serde_json::to_string(&observations).unwrap();
        assert!(!serialized.contains("http-secret-4d2a"));
        assert!(serialized.contains(REDACTED));
        server.kill().await.unwrap();
    }

    #[tokio::test]
    async fn falls_back_to_legacy_initialize_after_http_discover_error() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/fixtures/servers/basic-http.mjs");
        let mut server = Command::new("node")
            .arg(fixture)
            .arg(port.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        wait_for_fixture(port).await;
        let mut profile = http_fixture_profile(port);
        profile.protocol = ProtocolSelection::Auto {
            legacy_version: Some("2025-11-25".to_owned()),
        };
        let manager = SessionManager::default();

        let snapshot = manager.connect(&profile).await.unwrap();

        assert_eq!(snapshot.protocol_version, "2025-11-25");
        assert_eq!(snapshot.tools[0].name, "echo");
        manager.disconnect("http-fixture").await.unwrap();
        server.kill().await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires MCP_EXAMINER_TEST_URL and network access"]
    async fn connects_to_external_http_server_when_configured() {
        let url =
            std::env::var("MCP_EXAMINER_TEST_URL").expect("MCP_EXAMINER_TEST_URL is required");
        let profile = ServerProfile {
            format_version: FORMAT_VERSION,
            name: "external-http".to_owned(),
            transport: TransportConfig::Http {
                url,
                headers: BTreeMap::new(),
                oauth: None,
            },
            protocol: ProtocolSelection::Auto {
                legacy_version: Some("2025-11-25".to_owned()),
            },
            source: ProfileSource {
                kind: ConfigSourceKind::Generic,
                path: None,
                scope: None,
            },
            timeout_ms: Some(15_000),
            trusted: true,
        };
        let manager = SessionManager::default();

        let snapshot = manager.connect(&profile).await.unwrap();

        assert!(!snapshot.protocol_version.is_empty());
        manager.disconnect("external-http").await.unwrap();
    }
}
