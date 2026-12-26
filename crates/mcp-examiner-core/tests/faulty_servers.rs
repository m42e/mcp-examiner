//! Checks that a misbehaving server cannot block the rest of the app.

use std::{
    collections::BTreeMap,
    future::Future,
    path::PathBuf,
    process::Stdio,
    time::{Duration, Instant},
};

use mcp_examiner_core::{
    ConfigSourceKind, ConsoleSource, ErrorKind, ErrorReport, FORMAT_VERSION, ProfileSource,
    ProtocolSelection, ResolutionContext, RunStatus, ServerProfile, SessionManager,
    TransportConfig, parse_test_set, protocol::ProtocolError, render_html_report, run_test_set,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    process::{Child, Command},
    time::{sleep, timeout},
};

fn fixture() -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/servers/faulty.mjs")
        .to_string_lossy()
        .into_owned()
}

fn profile(name: &str, transport: TransportConfig, timeout_ms: Option<u64>) -> ServerProfile {
    ServerProfile {
        format_version: FORMAT_VERSION,
        name: name.to_owned(),
        transport,
        protocol: ProtocolSelection::Exact {
            version: "2025-11-25".to_owned(),
        },
        source: ProfileSource {
            kind: ConfigSourceKind::Generic,
            path: None,
            scope: None,
        },
        timeout_ms,
        trusted: true,
    }
}

fn stdio(name: &str, timeout_ms: Option<u64>, env: &[(&str, &str)]) -> ServerProfile {
    let transport = TransportConfig::Stdio {
        command: "node".to_owned(),
        args: vec![fixture(), "stdio".to_owned()],
        cwd: None,
        env: env
            .iter()
            .map(|(key, value)| ((*key).to_owned(), json!(value)))
            .collect(),
        env_file: None,
    };
    profile(name, transport, timeout_ms)
}

fn http_transport(url: String) -> TransportConfig {
    TransportConfig::Http {
        url,
        headers: BTreeMap::new(),
        oauth: None,
    }
}

async fn http(name: &str, timeout_ms: Option<u64>) -> (ServerProfile, Child) {
    let (address, server) = serve("http", &[]).await;
    let transport = http_transport(format!("{address}/mcp"));
    (profile(name, transport, timeout_ms), server)
}

/// Starts the test server and returns its address.
async fn serve(mode: &str, env: &[(&str, &str)]) -> (String, Child) {
    let mut server = Command::new("node")
        .args([fixture(), mode.to_owned()])
        .envs(env.iter().copied())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let port = BufReader::new(server.stdout.take().unwrap())
        .lines()
        .next_line()
        .await
        .unwrap()
        .unwrap();
    (format!("http://127.0.0.1:{port}"), server)
}

async fn sse(name: &str, timeout_ms: Option<u64>, env: &[(&str, &str)]) -> (ServerProfile, Child) {
    let (address, server) = serve("sse", env).await;
    let transport = TransportConfig::Sse {
        url: format!("{address}/sse"),
        headers: BTreeMap::new(),
        oauth: None,
    };
    (profile(name, transport, timeout_ms), server)
}

fn auto_transport(url: String) -> TransportConfig {
    TransportConfig::Auto {
        url,
        headers: BTreeMap::new(),
        oauth: None,
    }
}

/// Fails instead of hanging when something blocks.
async fn promptly<T>(future: impl Future<Output = T>) -> T {
    timeout(Duration::from_secs(3), future)
        .await
        .expect("the operation was blocked")
}

async fn call(manager: &SessionManager, server: &str, tool: &str) -> Result<Value, ProtocolError> {
    manager.call_tool(server, tool, json!({})).await
}

fn text(result: &Value) -> &str {
    result["content"][0]["text"].as_str().unwrap()
}

/// Cancels a hanging call and checks that nothing else was blocked by it.
async fn hanging_call_can_be_cancelled(profile: ServerProfile) {
    let manager = SessionManager::default();
    manager.connect(&profile).await.unwrap();
    manager.connect(&stdio("other", None, &[])).await.unwrap();

    let (hanging, ()) = promptly(async {
        tokio::join!(call(&manager, &profile.name, "hang"), async {
            sleep(Duration::from_millis(200)).await;
            assert_eq!(text(&call(&manager, "other", "echo").await.unwrap()), "ok");
            assert_eq!(manager.events(&profile.name).await.len(), 2);
            assert!(manager.cancel(&profile.name));
        })
    })
    .await;
    assert!(matches!(hanging, Err(ProtocolError::Cancelled)));

    // The session stays usable, and the server was told about the cancellation.
    let cancelled = promptly(call(&manager, &profile.name, "cancelled")).await;
    assert_eq!(text(&cancelled.unwrap()), "1");
    assert!(!manager.cancel(&profile.name));
    promptly(manager.disconnect(&profile.name)).await.unwrap();
}

#[tokio::test]
async fn cancels_hanging_stdio_calls() {
    hanging_call_can_be_cancelled(stdio("stdio", None, &[])).await;
}

#[tokio::test]
async fn cancels_hanging_http_calls() {
    let (profile, _server) = http("http", None).await;
    hanging_call_can_be_cancelled(profile).await;
}

/// Disconnects while a call hangs.
async fn hanging_call_does_not_block_disconnect(profile: ServerProfile) {
    let manager = SessionManager::default();
    manager.connect(&profile).await.unwrap();
    let (hanging, disconnected) = promptly(async {
        tokio::join!(call(&manager, &profile.name, "hang"), async {
            sleep(Duration::from_millis(200)).await;
            manager.disconnect(&profile.name).await
        })
    })
    .await;
    assert!(matches!(hanging, Err(ProtocolError::Closed)), "{hanging:?}");
    disconnected.unwrap();
}

#[tokio::test]
async fn disconnects_during_hanging_stdio_calls() {
    hanging_call_does_not_block_disconnect(stdio("stdio", None, &[])).await;
}

#[tokio::test]
async fn disconnects_during_hanging_http_calls() {
    let (profile, _server) = http("http", None).await;
    hanging_call_does_not_block_disconnect(profile).await;
}

/// Applies the profile timeout to calls and keeps the session usable.
async fn hanging_call_times_out(profile: ServerProfile) {
    let manager = SessionManager::default();
    manager.connect(&profile).await.unwrap();
    let hanging = promptly(call(&manager, &profile.name, "hang")).await;
    assert!(
        matches!(hanging, Err(ProtocolError::RequestTimeout(500))),
        "{hanging:?}"
    );
    let echo = promptly(call(&manager, &profile.name, "echo")).await;
    assert_eq!(text(&echo.unwrap()), "ok");
}

#[tokio::test]
async fn times_out_hanging_stdio_calls() {
    hanging_call_times_out(stdio("stdio", Some(500), &[])).await;
}

#[tokio::test]
async fn times_out_hanging_http_calls() {
    let (profile, _server) = http("http", Some(500)).await;
    hanging_call_times_out(profile).await;
}

#[tokio::test]
async fn progress_extends_the_timeout() {
    let manager = SessionManager::default();
    let profile = stdio("progress", Some(500), &[]);
    manager.connect(&profile).await.unwrap();
    let started = Instant::now();
    let result = promptly(call(&manager, "progress", "slow-progress")).await;
    assert_eq!(text(&result.unwrap()), "done");
    assert!(started.elapsed() > Duration::from_millis(500));
}

#[tokio::test]
async fn hanging_discovery_is_reported_and_can_be_cancelled() {
    let manager = SessionManager::default();
    let snapshot = promptly(manager.connect(&stdio("list", Some(500), &[("HANG_LIST", "1")])))
        .await
        .unwrap();
    assert!(snapshot.discovery_errors["tools"].contains("500 ms"));

    let endless = stdio("endless", None, &[("HANG_LIST", "1")]);
    let (connected, ()) = promptly(async {
        tokio::join!(manager.connect(&endless), async {
            sleep(Duration::from_millis(300)).await;
            assert!(manager.cancel("endless"));
        })
    })
    .await;
    assert!(matches!(connected, Err(ProtocolError::Cancelled)));
}

#[tokio::test]
async fn cancelling_a_test_run_skips_the_remaining_calls() {
    let test_set = parse_test_set(
        "name: run\ncalls:\n  - { type: callTool, name: echo }\n  - { type: callTool, name: hang }\n  - { type: callTool, name: echo }\n",
    )
    .unwrap();
    let manager = SessionManager::default();
    let profile = stdio("run", None, &[]);
    let context = ResolutionContext::from_process();
    let (result, ()) = promptly(async {
        tokio::join!(
            run_test_set(&manager, &profile, &context, &test_set),
            async {
                // The hanging call is the third event after connect and echo.
                while manager.events("run").await.len() < 4 {
                    sleep(Duration::from_millis(20)).await;
                }
                assert!(manager.cancel("run"));
            }
        )
    })
    .await;
    assert_eq!(result.status, RunStatus::Error);
    assert_eq!((result.summary.passed, result.summary.errors), (1, 2));
    assert_eq!(result.calls[1].error.as_deref(), Some("Cancelled"));
    assert!(result.calls[2].error.as_ref().unwrap().contains("Not run"));
    assert!(result.shutdown_error.is_none());
}

#[tokio::test]
async fn failed_connections_are_part_of_the_result() {
    let test_set =
        parse_test_set("name: run\ncalls:\n  - { type: callTool, name: echo }\n").unwrap();
    let (mut profile, _server) = http("refused", Some(2000)).await;
    let TransportConfig::Http { url, .. } = &mut profile.transport else {
        unreachable!()
    };
    *url = "http://127.0.0.1:1/mcp".to_owned();
    let manager = SessionManager::default();
    let result = promptly(run_test_set(
        &manager,
        &profile,
        &ResolutionContext::from_process(),
        &test_set,
    ))
    .await;
    assert!(result.connection_error.is_some());
    assert_eq!(result.calls.len(), result.summary.errors);
    assert_eq!(result.protocol_events[0].method, "session/connect");
    assert!(result.protocol_events[0].payload["error"]["summary"].is_string());
    assert!(result.http_observations[0].error.is_some());
    assert!(render_html_report(&result).contains("Could not connect"));
}

#[tokio::test]
async fn explains_a_server_that_ends_during_startup() {
    let manager = SessionManager::default();
    let reason = "DATABASE_TOKEN=tok-5521 is not valid";
    let mut profile = stdio("crash", None, &[("CRASH", reason), ("TOKEN", "tok-5521")]);
    // Also covers the longer path of automatic negotiation.
    profile.protocol = ProtocolSelection::Auto {
        legacy_version: Some("2025-11-25".to_owned()),
    };
    let error = promptly(manager.connect(&profile))
        .await
        .unwrap_err()
        .report()
        .to_string();
    assert!(error.contains("exit code 3"), "{error}");
    assert!(error.contains("FATAL: "), "{error}");
    assert!(!error.contains("tok-5521"), "{error}");

    let console = manager.console("crash").await;
    assert_eq!(console[0].source, ConsoleSource::Stderr);
    assert!(!console[0].text.contains("tok-5521"));
    assert_eq!(console.last().unwrap().source, ConsoleSource::Process);
}

#[tokio::test]
async fn explains_a_server_that_ends_during_a_call() {
    let manager = SessionManager::default();
    let profile = stdio("crash", None, &[("GREETING", "ready")]);
    manager.connect(&profile).await.unwrap();
    let error = promptly(call(&manager, "crash", "crash"))
        .await
        .unwrap_err()
        .report()
        .to_string();
    assert!(error.contains("exit code 4"), "{error}");
    assert!(error.contains("ready\nout of cheese"), "{error}");
    promptly(manager.disconnect("crash")).await.unwrap();

    // The next connection starts with an empty console.
    let error = manager
        .connect(&stdio("crash", None, &[("CRASH", "again")]))
        .await
        .unwrap_err();
    assert!(!error.report().to_string().contains("out of cheese"));
}

#[tokio::test]
async fn names_a_command_that_cannot_be_started() {
    let mut profile = stdio("missing", None, &[]);
    let TransportConfig::Stdio { command, .. } = &mut profile.transport else {
        unreachable!()
    };
    *command = "no-such-mcp-server".to_owned();
    let error = SessionManager::default()
        .connect(&profile)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("no-such-mcp-server"));
}

/// Connects to a server that gives the same response to every request.
async fn error_for_response(status: &str, content_type: &str, body: &str) -> ErrorReport {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let server = tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 64 * 1024];
            let _ = stream.read(&mut request).await;
            let _ = stream.write_all(response.as_bytes()).await;
        }
    });
    let manager = SessionManager::default();
    let error = promptly(manager.connect(&profile("http", http_transport(url), None)))
        .await
        .unwrap_err()
        .report();
    let observations = manager.http_observations("http").await;
    assert_eq!(
        observations[0]
            .status
            .map(|code| code.to_string())
            .as_deref(),
        status.get(..3)
    );
    assert!(observations[0].duration_ms.is_some());
    assert!(
        observations[0]
            .response_body
            .as_ref()
            .is_some_and(|recorded| recorded.to_string().contains(body)),
        "{observations:?}"
    );
    server.abort();
    error
}

#[tokio::test]
async fn explains_http_errors() {
    let error = error_for_response("500 Internal Server Error", "text/plain", "db down").await;
    assert_eq!(error.kind, ErrorKind::Http);
    assert_eq!(
        error.summary,
        "The server answered with HTTP 500 Internal Server Error"
    );
    assert!(error.details.unwrap().contains("db down"));

    let error = error_for_response("200 OK", "text/html", "<h1>Welcome</h1>").await;
    assert_eq!(error.kind, ErrorKind::Http);
    assert!(error.summary.contains("text/html"), "{error}");

    // This used to wait for an answer that could not come.
    let error = error_for_response("200 OK", "application/json", "nonsense").await;
    assert!(error.summary.contains("not a JSON-RPC message"), "{error}");
    assert!(error.details.unwrap().contains("nonsense"));
}

#[tokio::test]
async fn explains_a_refused_connection_once() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let transport = http_transport(format!("http://{address}/mcp?key=private"));
    let error = SessionManager::default()
        .connect(&profile("refused", transport, None))
        .await
        .unwrap_err()
        .report();
    assert_eq!(error.kind, ErrorKind::Network);
    assert_eq!(error.summary, format!("{address} refused the connection"));
    assert!(!error.to_string().contains("rmcp"), "{error}");
    assert!(!error.to_string().contains("private"), "{error}");
}

#[tokio::test]
async fn checks_the_original_response_but_stores_a_redacted_one() {
    let test_set = parse_test_set(
        r#"
name: Checks
calls:
  - {type: callTool, name: token, expect: {json: {structuredContent: {pageToken: abc123}}}}
  - {type: callTool, name: token, expect: {json: {structuredContent: {pageToken: other}}}}
  - {type: callTool, name: fails}
  - {type: callTool, name: fails, expect: {json: {isError: true}}}
"#,
    )
    .unwrap();
    let result = promptly(run_test_set(
        &SessionManager::default(),
        &stdio("checks", None, &[]),
        &ResolutionContext::from_process(),
        &test_set,
    ))
    .await;
    let statuses = result.calls.iter().map(|call| call.status);
    assert_eq!(
        statuses.collect::<Vec<_>>(),
        [
            RunStatus::Passed,
            RunStatus::Failed,
            RunStatus::Failed,
            RunStatus::Passed
        ]
    );
    assert!(result.calls[2].assertions[0].message.contains("disk full"));
    // The definition of the first call names the value, the result must not.
    let stored = serde_json::to_string(&result.calls[1]).unwrap();
    assert!(!stored.contains("abc123"), "{stored}");
}

#[tokio::test]
async fn records_an_interrupted_event_stream() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 64 * 1024];
            let _ = stream.read(&mut request).await;
            // Closes the connection long before the announced end.
            let response = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 9999\r\n\r\n: hello\n\n";
            let _ = stream.write_all(response.as_bytes()).await;
        }
    });
    let manager = SessionManager::default();
    let result = promptly(manager.connect(&profile("cut", http_transport(url), Some(500)))).await;
    server.abort();
    assert!(result.is_err());
    let observations = manager.http_observations("cut").await;
    assert_eq!(observations[0].status, Some(200));
    assert!(
        observations[0]
            .error
            .as_ref()
            .is_some_and(|error| error.contains("interrupted")),
        "{observations:?}"
    );
}

#[tokio::test]
async fn cancels_hanging_sse_calls() {
    let (profile, _server) = sse("hanging", None, &[]).await;
    hanging_call_can_be_cancelled(profile).await;
}

#[tokio::test]
async fn disconnects_during_hanging_sse_calls() {
    let (profile, _server) = sse("hanging", None, &[]).await;
    hanging_call_does_not_block_disconnect(profile).await;
}

#[tokio::test]
async fn times_out_hanging_sse_calls() {
    let (profile, _server) = sse("hanging", Some(500), &[]).await;
    hanging_call_times_out(profile).await;
}

#[tokio::test]
async fn records_the_traffic_of_sse_servers() {
    let (profile, _server) = sse("old", None, &[]).await;
    let manager = SessionManager::default();
    let snapshot = promptly(manager.connect(&profile)).await.unwrap();
    assert_eq!(snapshot.transport, "sse");
    promptly(call(&manager, "old", "echo")).await.unwrap();

    let observations = manager.http_observations("old").await;
    let events = observations[0].response_body.as_ref().unwrap().to_string();
    assert_eq!(observations[0].method, "GET");
    assert!(events.contains("/message?session=1"), "{events}");
    assert!(events.contains("serverInfo"), "{events}");
    assert!(
        observations[1..].iter().all(|request| {
            request.method == "POST"
                && request.url.ends_with("/message?session=1")
                && request.status == Some(200)
                && request.error.is_none()
        }),
        "{observations:?}"
    );
}

#[tokio::test]
async fn auto_detects_sse_servers() {
    let (address, _server) = serve("sse", &[]).await;
    let mut profile = profile("auto", auto_transport(format!("{address}/sse")), None);
    let manager = SessionManager::default();
    let snapshot = promptly(manager.connect(&profile)).await.unwrap();
    assert_eq!(snapshot.transport, "sse");

    profile.protocol = ProtocolSelection::Auto {
        legacy_version: None,
    };
    let snapshot = promptly(manager.connect(&profile)).await.unwrap();
    assert_eq!(snapshot.transport, "sse");
    assert_eq!(snapshot.tools.len(), 7);
}

#[tokio::test]
async fn auto_detects_streamable_http_servers() {
    let (address, _server) = serve("http", &[]).await;
    let profile = profile("auto", auto_transport(format!("{address}/mcp")), None);
    let manager = SessionManager::default();
    let snapshot = promptly(manager.connect(&profile)).await.unwrap();
    assert_eq!(snapshot.transport, "http");
    let observations = manager.http_observations("auto").await;
    assert_eq!(observations[0].method, "POST");
}

#[tokio::test]
async fn explains_when_no_http_transport_works() {
    let (address, _server) = serve("sse", &[]).await;
    let profile = profile("auto", auto_transport(format!("{address}/wrong")), None);
    let error = promptly(SessionManager::default().connect(&profile))
        .await
        .unwrap_err()
        .report();
    assert!(error.summary.contains("HTTP 404"), "{error}");
    assert!(error.hint.as_ref().unwrap().contains("Neither"), "{error}");
    assert!(
        error.details.as_ref().unwrap().contains("HTTP + SSE:"),
        "{error}"
    );
}

#[tokio::test]
async fn explains_problems_of_sse_servers() {
    async fn failure(timeout_ms: Option<u64>, env: &[(&str, &str)]) -> ErrorReport {
        let (profile, _server) = sse("old", timeout_ms, env).await;
        promptly(SessionManager::default().connect(&profile))
            .await
            .unwrap_err()
            .report()
    }
    let error = failure(None, &[("ENDPOINT", "http://other.test/message")]).await;
    assert!(error.summary.contains("different address"), "{error}");
    let error = failure(Some(400), &[("ENDPOINT", "")]).await;
    assert_eq!(error.kind, ErrorKind::Timeout, "{error}");
    let error = failure(None, &[("EXPIRED", "1")]).await;
    assert!(error.summary.contains("ended the session"), "{error}");

    // A Streamable HTTP server that is configured with the older transport.
    let (address, _server) = serve("http", &[]).await;
    let transport = TransportConfig::Sse {
        url: format!("{address}/mcp"),
        headers: BTreeMap::new(),
        oauth: None,
    };
    let error = promptly(SessionManager::default().connect(&profile("new", transport, None)))
        .await
        .unwrap_err()
        .report();
    assert!(
        error.hint.as_ref().unwrap().contains("Streamable HTTP"),
        "{error}"
    );
}

#[tokio::test]
async fn reports_an_sse_server_that_ends_during_a_call() {
    let (profile, _server) = sse("crashing", None, &[]).await;
    let manager = SessionManager::default();
    promptly(manager.connect(&profile)).await.unwrap();
    let error = promptly(call(&manager, "crashing", "crash"))
        .await
        .unwrap_err()
        .report();
    assert_eq!(error.kind, ErrorKind::ConnectionClosed, "{error}");
}

#[tokio::test]
async fn records_why_an_unanswered_request_ended() {
    // Accepts connections, but never answers.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let old_transport = TransportConfig::Sse {
        url: url.clone(),
        headers: BTreeMap::new(),
        oauth: None,
    };
    for transport in [http_transport(url), old_transport] {
        let manager = SessionManager::default();
        let error = promptly(manager.connect(&profile("silent", transport, Some(300))))
            .await
            .unwrap_err();
        assert!(matches!(error, ProtocolError::ConnectTimeout(300)));
        let observations = manager.http_observations("silent").await;
        assert_eq!(observations.len(), 1);
        assert!(observations[0].error.is_some(), "{observations:?}");
        assert!(observations[0].duration_ms.is_some());
    }
}
