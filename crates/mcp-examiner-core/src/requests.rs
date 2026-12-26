//! Sends MCP requests that can time out or be cancelled.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use rmcp::{
    RoleClient,
    model::{
        CallToolRequestParams, CancelledNotification, CancelledNotificationParam, ClientRequest,
        GetPromptRequestParams, InputRequest, InputRequiredResult, ReadResourceRequestParams,
        Request, RequestId, ServerResult,
    },
    service::{Peer, PeerRequestOptions, ServiceError},
};
use serde_json::{Value, json};
use tokio::time::{sleep, timeout};
use tokio_util::sync::CancellationToken;

use crate::protocol::ProtocolError;

/// How long to wait until the cancellation of a request was sent.
const CANCEL_NOTIFICATION_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_INPUT_ROUNDS: u32 = 10;

/// Tracks running operations so that they can be cancelled per server.
#[derive(Clone, Default)]
pub(crate) struct Operations {
    running: Arc<Mutex<RunningOperations>>,
}

#[derive(Default)]
struct RunningOperations {
    next_id: u64,
    tokens: HashMap<(String, u64), CancellationToken>,
}

impl Operations {
    pub(crate) fn begin(&self, server_name: &str) -> Operation {
        let mut running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        let key = (server_name.to_owned(), running.next_id);
        running.next_id += 1;
        let token = CancellationToken::new();
        running.tokens.insert(key.clone(), token.clone());
        Operation {
            operations: self.clone(),
            key,
            token,
        }
    }

    /// Cancels everything that is running for a server. Returns whether there
    /// was anything to cancel.
    pub(crate) fn cancel(&self, server_name: &str) -> bool {
        let running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        let mut cancelled = false;
        for ((name, _), token) in &running.tokens {
            if name == server_name {
                token.cancel();
                cancelled = true;
            }
        }
        cancelled
    }
}

/// A running operation. It can be cancelled until it is dropped.
pub struct Operation {
    operations: Operations,
    key: (String, u64),
    token: CancellationToken,
}

impl Operation {
    pub fn is_cancelled(&self) -> bool {
        self.token.is_cancelled()
    }

    pub async fn cancelled(&self) {
        self.token.cancelled().await;
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        self.operations
            .running
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .tokens
            .remove(&self.key);
    }
}

/// Aborts HTTP requests that are still waiting for a response.
///
/// The rmcp transport handles one POST at a time until its response starts. A
/// server that never answers would otherwise block every later message,
/// including the notification that cancels the request.
#[derive(Clone)]
pub struct HttpRequestControl {
    limit: Duration,
    closed: CancellationToken,
    requests: Arc<Mutex<HashMap<RequestId, CancellationToken>>>,
}

impl HttpRequestControl {
    pub fn new(limit: Duration) -> Self {
        Self {
            limit,
            closed: CancellationToken::new(),
            requests: Arc::default(),
        }
    }

    pub(crate) fn limit(&self) -> Duration {
        self.limit
    }

    pub(crate) fn abort(&self, id: &RequestId) {
        self.token(id).cancel();
    }

    pub(crate) fn abort_all(&self) {
        self.closed.cancel();
    }

    /// Completes when the request must be aborted.
    pub(crate) async fn aborted(&self, id: Option<&RequestId>) {
        match id {
            Some(id) => self.token(id).cancelled().await,
            None => self.closed.cancelled().await,
        }
    }

    pub(crate) fn finish(&self, id: &RequestId) {
        self.requests
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(id);
    }

    fn token(&self, id: &RequestId) -> CancellationToken {
        self.requests
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(id.clone())
            .or_insert_with(|| self.closed.child_token())
            .clone()
    }
}

/// A request whose result is shown to the user.
#[derive(Clone)]
pub(crate) enum UserRequest {
    CallTool(CallToolRequestParams),
    ReadResource(ReadResourceRequestParams),
    GetPrompt(GetPromptRequestParams),
}

impl UserRequest {
    fn to_client_request(&self) -> ClientRequest {
        match self.clone() {
            Self::CallTool(params) => ClientRequest::CallToolRequest(Request::new(params)),
            Self::ReadResource(params) => ClientRequest::ReadResourceRequest(Request::new(params)),
            Self::GetPrompt(params) => ClientRequest::GetPromptRequest(Request::new(params)),
        }
    }

    fn result(&self, result: ServerResult) -> Result<Value, ProtocolError> {
        Ok(match (self, result) {
            (Self::CallTool(_), ServerResult::CallToolResult(result)) => {
                serde_json::to_value(result)?
            }
            (Self::ReadResource(_), ServerResult::ReadResourceResult(result)) => {
                serde_json::to_value(result)?
            }
            (Self::GetPrompt(_), ServerResult::GetPromptResult(result)) => {
                serde_json::to_value(result)?
            }
            _ => {
                return Err(ProtocolError::Request(
                    "the server answered with an unexpected result type".to_owned(),
                ));
            }
        })
    }

    fn provide_input(&mut self, responses: BTreeMap<String, Value>, state: Option<String>) {
        let responses = (!responses.is_empty()).then_some(responses);
        let (input_responses, request_state) = match self {
            Self::CallTool(params) => (&mut params.input_responses, &mut params.request_state),
            Self::ReadResource(params) => (&mut params.input_responses, &mut params.request_state),
            Self::GetPrompt(params) => (&mut params.input_responses, &mut params.request_state),
        };
        *input_responses = responses;
        *request_state = state;
    }
}

/// Everything needed to talk to a connected server without holding a lock.
#[derive(Clone)]
pub(crate) struct RequestChannel {
    pub(crate) peer: Peer<RoleClient>,
    pub(crate) http: Option<HttpRequestControl>,
    pub(crate) timeout: Duration,
    /// Cancelled when the session is closed.
    pub(crate) closed: CancellationToken,
}

impl RequestChannel {
    /// Sends a request and waits for its final result.
    ///
    /// The timeout restarts whenever the server reports progress.
    pub(crate) async fn send(
        &self,
        mut request: UserRequest,
        operation: &Operation,
    ) -> Result<Value, ProtocolError> {
        for round in 0..MAX_INPUT_ROUNDS {
            match self
                .send_once(request.to_client_request(), operation)
                .await?
            {
                ServerResult::InputRequiredResult(result) => {
                    let (responses, state) = input_responses(result, round).await?;
                    request.provide_input(responses, state);
                }
                result => return request.result(result),
            }
        }
        Err(ProtocolError::Request(format!(
            "the server still required input after {MAX_INPUT_ROUNDS} rounds"
        )))
    }

    async fn send_once(
        &self,
        request: ClientRequest,
        operation: &Operation,
    ) -> Result<ServerResult, ProtocolError> {
        let mut options = PeerRequestOptions::with_timeout(self.timeout);
        options.reset_timeout_on_progress = true;
        let handle = self
            .peer
            .send_cancellable_request(request, options)
            .await
            .map_err(|error| self.request_error(error))?;
        let id = handle.id.clone();
        let result = tokio::select! {
            result = handle.await_response() => result.map_err(|error| self.request_error(error)),
            () = operation.cancelled() => {
                self.cancel(&id).await;
                Err(ProtocolError::Cancelled)
            }
            () = self.closed.cancelled() => Err(ProtocolError::Closed),
        };
        if let Some(http) = &self.http {
            http.finish(&id);
        }
        result
    }

    async fn cancel(&self, id: &RequestId) {
        if let Some(http) = &self.http {
            http.abort(id);
        }
        let notification = CancelledNotification::new(CancelledNotificationParam::new(
            Some(id.clone()),
            Some("cancelled by the user".to_owned()),
        ));
        let _ = timeout(
            CANCEL_NOTIFICATION_TIMEOUT,
            self.peer.send_notification(notification.into()),
        )
        .await;
    }

    fn request_error(&self, error: ServiceError) -> ProtocolError {
        match error {
            ServiceError::Timeout { timeout } => {
                ProtocolError::RequestTimeout(timeout.as_millis() as u64)
            }
            ServiceError::McpError(error) => ProtocolError::Server {
                code: error.code.0,
                message: error.message.into_owned(),
                data: error.data,
            },
            error => ProtocolError::Request(error.to_string()),
        }
    }
}

/// Answers the client-side requests a server needs before it can finish.
/// MCP Examiner has no sampling, elicitation, or workspace roots to offer.
async fn input_responses(
    result: InputRequiredResult,
    round: u32,
) -> Result<(BTreeMap<String, Value>, Option<String>), ProtocolError> {
    let requests = result.input_requests.unwrap_or_default();
    if requests.is_empty() {
        if result.request_state.is_none() {
            return Err(ProtocolError::Request(
                "the server asked for input without saying which".to_owned(),
            ));
        }
        // The server only wants to be asked again later.
        sleep(Duration::from_millis(50 << round.min(3))).await;
    }
    let mut responses = BTreeMap::new();
    for (key, request) in requests {
        let response = match request {
            InputRequest::Elicitation(_) => json!({ "action": "decline" }),
            InputRequest::ListRoots(_) => json!({ "roots": [] }),
            _ => {
                return Err(ProtocolError::Request(
                    "the server asked the client for a model response (sampling), which MCP Examiner does not support"
                        .to_owned(),
                ));
            }
        };
        responses.insert(key, response);
    }
    Ok((responses, result.request_state))
}
