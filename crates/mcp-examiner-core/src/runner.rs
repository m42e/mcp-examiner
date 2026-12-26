use std::{
    sync::Arc,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::protocol::RecordedResponse;
use crate::{
    AssertionOutcome, ConnectionSnapshot, ConsoleLine, FORMAT_VERSION, HttpObservation,
    OAuthCredentialStore, ProtocolEvent, Redactor, ResolutionContext, ServerProfile,
    SessionManager, TestCall, TestSet, assert_response,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunStatus {
    Passed,
    Failed,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub total: usize,
    pub passed: usize,
    pub failed: usize,
    pub errors: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallRunResult {
    pub index: usize,
    pub operation: String,
    pub target: String,
    pub definition: TestCall,
    pub status: RunStatus,
    pub duration_ms: u64,
    pub response: Option<Value>,
    pub assertions: Vec<AssertionOutcome>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestRunResult {
    pub format_version: u32,
    pub name: String,
    pub description: Option<String>,
    pub server_name: String,
    pub server_profile: ServerProfile,
    pub server_snapshot: Option<ConnectionSnapshot>,
    pub protocol_version: Option<String>,
    pub status: RunStatus,
    pub started_at_unix_ms: u64,
    pub duration_ms: u64,
    pub summary: RunSummary,
    pub calls: Vec<CallRunResult>,
    pub protocol_events: Vec<ProtocolEvent>,
    pub http_observations: Vec<HttpObservation>,
    #[serde(default)]
    pub console: Vec<ConsoleLine>,
    pub connection_error: Option<String>,
    pub shutdown_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "event",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RunProgress {
    Started {
        name: String,
        total: usize,
        calls: Vec<PendingCall>,
    },
    Connected {
        protocol_version: String,
    },
    CallStarted {
        index: usize,
        operation: String,
        target: String,
    },
    CallFinished {
        call: Box<CallRunResult>,
        summary: RunSummary,
    },
    ConnectionFailed {
        error: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingCall {
    pub index: usize,
    pub operation: String,
    pub target: String,
}

pub async fn run_test_set(
    sessions: &SessionManager,
    profile: &ServerProfile,
    context: &ResolutionContext,
    test_set: &TestSet,
) -> TestRunResult {
    run_test_set_with_progress(sessions, profile, context, test_set, |_| {}).await
}

pub async fn run_test_set_with_progress<F>(
    sessions: &SessionManager,
    profile: &ServerProfile,
    context: &ResolutionContext,
    test_set: &TestSet,
    progress: F,
) -> TestRunResult
where
    F: FnMut(RunProgress) + Send,
{
    run_test_set_with_oauth_store(sessions, profile, context, test_set, None, progress).await
}

pub async fn run_test_set_with_oauth_store<F>(
    sessions: &SessionManager,
    profile: &ServerProfile,
    context: &ResolutionContext,
    test_set: &TestSet,
    oauth_store: Option<Arc<dyn OAuthCredentialStore>>,
    mut progress: F,
) -> TestRunResult
where
    F: FnMut(RunProgress) + Send,
{
    let started = Instant::now();
    let mut redactor = Redactor::for_connection(profile, context);
    let mut result = TestRunResult {
        format_version: FORMAT_VERSION,
        name: test_set.name.clone(),
        description: test_set.description.clone(),
        server_name: profile.name.clone(),
        server_profile: redactor.redact_profile(profile),
        server_snapshot: None,
        protocol_version: None,
        status: RunStatus::Error,
        started_at_unix_ms: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_millis() as u64),
        duration_ms: 0,
        summary: RunSummary {
            total: test_set.calls.len(),
            passed: 0,
            failed: 0,
            errors: 0,
        },
        calls: Vec::with_capacity(test_set.calls.len()),
        protocol_events: Vec::new(),
        http_observations: Vec::new(),
        console: Vec::new(),
        connection_error: None,
        shutdown_error: None,
    };
    progress(RunProgress::Started {
        name: test_set.name.clone(),
        total: test_set.calls.len(),
        calls: test_set
            .calls
            .iter()
            .enumerate()
            .map(|(offset, call)| PendingCall {
                index: offset + 1,
                operation: call.operation().to_owned(),
                target: call.target().to_owned(),
            })
            .collect(),
    });

    // Covers the whole run, so cancelling between two calls works as well.
    let operation = sessions.begin_operation(&profile.name);
    match sessions
        .connect_with_context_and_oauth_store(profile, context, oauth_store)
        .await
    {
        Ok(snapshot) => {
            result.protocol_version = Some(snapshot.protocol_version.clone());
            progress(RunProgress::Connected {
                protocol_version: snapshot.protocol_version.clone(),
            });
            result.server_snapshot = Some(snapshot);
        }
        Err(error) => {
            let error = error.report().redacted(&redactor).to_string();
            progress(RunProgress::ConnectionFailed {
                error: error.clone(),
            });
            result.connection_error = Some(error);
            result.summary.errors = test_set.calls.len();
            result.calls = test_set
                .calls
                .iter()
                .enumerate()
                .map(|(offset, call)| {
                    skipped_call(
                        offset + 1,
                        call,
                        &mut redactor,
                        "Not run because the connection failed",
                    )
                })
                .collect();
            result.protocol_events = sessions.events(&profile.name).await;
            result.http_observations = sessions.http_observations(&profile.name).await;
            result.console = sessions.console(&profile.name).await;
            result.duration_ms = elapsed_ms(started);
            return result;
        }
    }

    for (offset, call) in test_set.calls.iter().enumerate() {
        progress(RunProgress::CallStarted {
            index: offset + 1,
            operation: call.operation().to_owned(),
            target: call.target().to_owned(),
        });
        let definition = redacted_definition(call, &mut redactor);
        let call_started = Instant::now();
        let response = if operation.is_cancelled() {
            Err("Not run because the test run was cancelled".to_owned())
        } else {
            execute_call(sessions, &profile.name, call).await
        };
        let call_result = match response {
            Ok(response) => {
                let mut assertions = assert_response(&response.raw, call.expectation());
                for assertion in &mut assertions {
                    assertion.message = redactor.redact_text(&assertion.message);
                }
                let response = redactor.redact_json(&response.redacted);
                let status = if assertions.iter().all(|assertion| assertion.passed) {
                    RunStatus::Passed
                } else {
                    RunStatus::Failed
                };
                CallRunResult {
                    index: offset + 1,
                    operation: call.operation().to_owned(),
                    target: call.target().to_owned(),
                    definition,
                    status,
                    duration_ms: elapsed_ms(call_started),
                    response: Some(response),
                    assertions,
                    error: None,
                }
            }
            Err(error) => CallRunResult {
                index: offset + 1,
                operation: call.operation().to_owned(),
                target: call.target().to_owned(),
                definition,
                status: RunStatus::Error,
                duration_ms: elapsed_ms(call_started),
                response: None,
                assertions: Vec::new(),
                error: Some(redactor.redact_text(&error)),
            },
        };
        match call_result.status {
            RunStatus::Passed => result.summary.passed += 1,
            RunStatus::Failed => result.summary.failed += 1,
            RunStatus::Error => result.summary.errors += 1,
        }
        progress(RunProgress::CallFinished {
            call: Box::new(call_result.clone()),
            summary: result.summary.clone(),
        });
        result.calls.push(call_result);
    }

    drop(operation);

    if let Err(error) = sessions.disconnect(&profile.name).await {
        result.shutdown_error = Some(redactor.redact_text(&error.to_string()));
    }
    result.protocol_events = sessions.events(&profile.name).await;
    result.http_observations = sessions.http_observations(&profile.name).await;
    result.console = sessions.console(&profile.name).await;
    result.status = if result.shutdown_error.is_some() || result.summary.errors > 0 {
        RunStatus::Error
    } else if result.summary.failed > 0 {
        RunStatus::Failed
    } else {
        RunStatus::Passed
    };
    result.duration_ms = elapsed_ms(started);
    result
}

fn redacted_definition(call: &TestCall, redactor: &mut Redactor) -> TestCall {
    let definition = serde_json::to_value(call).unwrap_or(Value::Null);
    redactor.register_sensitive_json(&definition);
    serde_json::from_value(redactor.redact_json(&definition)).unwrap_or_else(|_| call.clone())
}

fn skipped_call(
    index: usize,
    call: &TestCall,
    redactor: &mut Redactor,
    reason: &str,
) -> CallRunResult {
    CallRunResult {
        index,
        operation: call.operation().to_owned(),
        target: call.target().to_owned(),
        definition: redacted_definition(call, redactor),
        status: RunStatus::Error,
        duration_ms: 0,
        response: None,
        assertions: Vec::new(),
        error: Some(reason.to_owned()),
    }
}

async fn execute_call(
    sessions: &SessionManager,
    server_name: &str,
    call: &TestCall,
) -> Result<RecordedResponse, String> {
    match call {
        TestCall::CallTool {
            name, arguments, ..
        } => sessions
            .tool_response(server_name, name, Value::Object(arguments.clone()))
            .await
            .map_err(|error| error.report().to_string()),
        TestCall::ReadResource { uri, .. } => sessions
            .resource_response(server_name, uri)
            .await
            .map_err(|error| error.report().to_string()),
        TestCall::GetPrompt {
            name, arguments, ..
        } => sessions
            .prompt_response(server_name, name, Value::Object(arguments.clone()))
            .await
            .map_err(|error| error.report().to_string()),
    }
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, path::PathBuf};

    use super::*;
    use crate::{
        ConfigSourceKind, ProfileSource, ProtocolSelection, TransportConfig, parse_test_set,
    };

    #[tokio::test]
    async fn runs_schema_calls_sequentially_and_collects_failures() {
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/fixtures/servers/basic-stdio.mjs");
        let profile = ServerProfile {
            format_version: FORMAT_VERSION,
            name: "runner-fixture".to_owned(),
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
        };
        let test_set = parse_test_set(
                        r#"{
    "name": "Runner fixture",
    "calls": [
        {
            "type": "callTool",
            "name": "echo",
            "arguments": {"message": "hello", "apiToken": "runner-secret-28b4"},
            "expect": {"contains": "hello"}
        },
        {
            "type": "readResource",
            "uri": "fixture://readme",
            "expect": {"json": {"contents": [{"uri": "fixture://readme", "mimeType": "text/plain", "text": "Fixture resource"}]}}
        },
        {
            "type": "getPrompt",
            "name": "greeting",
            "arguments": {"name": "Ada"},
            "expect": {"contains": "Nobody"}
        }
    ]
}"#,
                )
        .unwrap();
        let sessions = SessionManager::default();
        let mut progress = Vec::new();

        let result = run_test_set_with_progress(
            &sessions,
            &profile,
            &ResolutionContext::from_process(),
            &test_set,
            |event| progress.push(event),
        )
        .await;

        assert_eq!(result.status, RunStatus::Failed);
        assert_eq!(result.summary.passed, 2);
        assert_eq!(result.summary.failed, 1);
        assert_eq!(result.summary.errors, 0);
        assert_eq!(result.protocol_version.as_deref(), Some("2025-11-25"));
        assert!(result.connection_error.is_none());
        let serialized = serde_json::to_string(&result).unwrap();
        assert!(!serialized.contains("runner-secret-28b4"));
        assert!(serialized.contains(crate::REDACTED));
        assert_eq!(
            result.protocol_events.first().unwrap().method,
            "session/connect"
        );
        assert_eq!(
            result.protocol_events.last().unwrap().method,
            "session/disconnect"
        );
        assert!(
            result
                .protocol_events
                .iter()
                .any(|event| event.method == "resources/read")
        );
        assert!(matches!(
            progress.first(),
            Some(RunProgress::Started { total: 3, .. })
        ));
        assert!(matches!(
            progress.get(1),
            Some(RunProgress::Connected { .. })
        ));
        assert_eq!(
            progress
                .iter()
                .filter(|event| matches!(event, RunProgress::CallStarted { .. }))
                .count(),
            3
        );
        assert_eq!(
            progress
                .iter()
                .filter(|event| matches!(event, RunProgress::CallFinished { .. }))
                .count(),
            3
        );
    }
}
