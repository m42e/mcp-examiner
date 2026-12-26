//! Turns technical errors into something a user can act on.

use std::{error::Error, fmt, io};

use rmcp::{
    service::{ClientInitializeError, ServiceError},
    transport::{
        DynamicTransportError, auth::AuthError, streamable_http_client::StreamableHttpError,
    },
};
use serde::{Deserialize, Serialize};

use crate::{Redactor, ResolutionError, protocol::ProtocolError};

const MAX_DETAILS_CHARS: usize = 4000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    /// The user cancelled the operation.
    Cancelled,
    /// The server needs an OAuth login.
    AuthorizationRequired,
    OAuth,
    Configuration,
    /// A local server could not be started or ended unexpectedly.
    Process,
    Timeout,
    /// The server could not be reached.
    Network,
    /// The server answered with an HTTP error or something that is not MCP.
    Http,
    /// The connection ended without a reason.
    ConnectionClosed,
    Protocol,
    /// The server answered a request with an error.
    Server,
    Other,
}

/// What went wrong, what to do about it, and the evidence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorReport {
    pub kind: ErrorKind,
    pub summary: String,
    pub hint: Option<String>,
    pub details: Option<String>,
}

impl ErrorReport {
    pub fn new(kind: ErrorKind, summary: impl Into<String>) -> Self {
        Self {
            kind,
            summary: summary.into(),
            hint: None,
            details: None,
        }
    }

    pub fn hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    pub fn details(mut self, details: impl AsRef<str>) -> Self {
        let details = details.as_ref().trim();
        if !details.is_empty() {
            self.details = Some(match details.char_indices().nth(MAX_DETAILS_CHARS) {
                Some((end, _)) => format!("{}…", &details[..end]),
                None => details.to_owned(),
            });
        }
        self
    }

    pub fn redacted(self, redactor: &Redactor) -> Self {
        Self {
            kind: self.kind,
            summary: redactor.redact_text(&self.summary),
            hint: self.hint.map(|text| redactor.redact_text(&text)),
            details: self.details.map(|text| redactor.redact_text(&text)),
        }
    }
}

/// The whole report as text, for places that cannot show its parts.
impl fmt::Display for ErrorReport {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.summary)?;
        if let Some(hint) = &self.hint {
            write!(formatter, "\n{hint}")?;
        }
        if let Some(details) = &self.details {
            write!(formatter, "\n{details}")?;
        }
        Ok(())
    }
}

impl From<String> for ErrorReport {
    fn from(summary: String) -> Self {
        Self::new(ErrorKind::Other, summary)
    }
}

impl From<ProtocolError> for ErrorReport {
    fn from(error: ProtocolError) -> Self {
        error.report()
    }
}

impl ProtocolError {
    pub fn report(&self) -> ErrorReport {
        let report = |kind| ErrorReport::new(kind, self.to_string());
        match self {
            Self::Failed(failure) => (**failure).clone(),
            Self::AutoFallback { discover, legacy } => {
                let report = legacy.report();
                if discover.to_string() == legacy.to_string() {
                    return report;
                }
                let details = format!(
                    "server/discover: {discover}\ninitialize: {legacy}\n{}",
                    report.details.as_deref().unwrap_or_default()
                );
                report.details(details)
            }
            Self::TransportFallback { http, sse } => {
                let report = http.report();
                let details = format!(
                    "{}\nHTTP + SSE: {}",
                    report.details.as_deref().unwrap_or_default(),
                    sse.report()
                );
                report
                    .hint("Neither Streamable HTTP nor the older HTTP + SSE worked. Check the path of the URL. The Network tab shows both attempts.")
                    .details(details)
            }
            Self::Spawn { command, source } => {
                let report = report(ErrorKind::Process);
                match source.kind() {
                    io::ErrorKind::NotFound => report.hint(format!(
                        "Check that '{command}' is installed. The desktop app may see a different PATH than your terminal, so try the full path of the command."
                    )),
                    io::ErrorKind::PermissionDenied => {
                        report.hint(format!("Check that '{command}' is an executable file."))
                    }
                    _ => report,
                }
            }
            Self::MissingDirectory(_) => {
                report(ErrorKind::Configuration).hint("Correct the working directory of the server.")
            }
            Self::Exited { output, .. } if output.trim().is_empty() => report(ErrorKind::Process)
                .hint("The server printed no reason. Try to run its command in a terminal."),
            Self::Exited { output, .. } => report(ErrorKind::Process).details(output),
            Self::ConnectTimeout(_) => report(ErrorKind::Timeout).hint(
                "Raise the timeout in the server settings if it needs longer to start. The Console and Network tabs show how far it got.",
            ),
            Self::RequestTimeout(_) => report(ErrorKind::Timeout)
                .hint("Raise the timeout in the server settings if the server needs longer."),
            Self::RejectedCredentials => report(ErrorKind::Http).hint(
                "Check the Authorization header of the server. Remove it to log in with OAuth instead.",
            ),
            Self::Server { data, .. } => {
                let details = data
                    .as_ref()
                    .and_then(|data| serde_json::to_string_pretty(data).ok());
                report(ErrorKind::Server).details(details.unwrap_or_default())
            }
            Self::VersionMismatch { .. } => report(ErrorKind::Protocol)
                .hint("Choose 'Auto negotiate' or the version of the server as protocol."),
            Self::UnsupportedTransport(_) => report(ErrorKind::Configuration)
                .hint("Use Streamable HTTP or HTTP + SSE if the server supports it."),
            Self::Cancelled => report(ErrorKind::Cancelled),
            Self::Closed | Self::NotConnected(_) => report(ErrorKind::ConnectionClosed),
            Self::OAuthAuthorizationRequired => report(ErrorKind::AuthorizationRequired),
            Self::OAuth(_) => report(ErrorKind::OAuth),
            Self::MissingPeerInfo => report(ErrorKind::Protocol),
            Self::Resolution(ResolutionError::MissingInput(id)) => report(ErrorKind::Configuration)
                .hint(format!(
                    "Connect to the server to enter it. On the command line, use --input {id}=VALUE."
                )),
            Self::UntrustedProfile(_)
            | Self::UnsupportedVersion(_)
            | Self::InvalidEnvironmentValue(_)
            | Self::InvalidHeaderName(_)
            | Self::InvalidHeaderValue(_)
            | Self::InvalidToolArguments
            | Self::InvalidPromptArguments
            | Self::Resolution(_) => report(ErrorKind::Configuration),
            Self::Serialization(_) | Self::Shutdown(_) => report(ErrorKind::Other),
        }
    }

    /// An error that is only described by a message.
    pub(crate) fn protocol(message: impl Into<String>) -> Self {
        Self::from(ErrorReport::new(ErrorKind::Protocol, message))
    }
}

impl From<ErrorReport> for ProtocolError {
    fn from(report: ErrorReport) -> Self {
        Self::Failed(Box::new(report))
    }
}

impl From<StreamableHttpError<reqwest::Error>> for ProtocolError {
    fn from(error: StreamableHttpError<reqwest::Error>) -> Self {
        match error {
            StreamableHttpError::AuthRequired(_)
            | StreamableHttpError::Auth(AuthError::AuthorizationRequired) => {
                Self::OAuthAuthorizationRequired
            }
            error => http_failure(&error).into(),
        }
    }
}

impl From<ClientInitializeError> for ProtocolError {
    fn from(error: ClientInitializeError) -> Self {
        if error.is_authorization_required() {
            return Self::OAuthAuthorizationRequired;
        }
        match error {
            ClientInitializeError::TransportError { error, .. } => transport_failure(&error).into(),
            ClientInitializeError::JsonRpcError(error) => Self::Server {
                code: error.code.0,
                message: error.message.into_owned(),
                data: error.data,
            },
            ClientInitializeError::LegacyFallbackFailed { discover, fallback } => {
                Self::AutoFallback {
                    discover: Box::new((*discover).into()),
                    legacy: Box::new((*fallback).into()),
                }
            }
            ClientInitializeError::ConnectionClosed(stage) => ErrorReport::new(
                ErrorKind::ConnectionClosed,
                "The server closed the connection before it was established",
            )
            .details(format!("Waiting for: {stage}"))
            .into(),
            ClientInitializeError::NoCompatibleProtocolVersion {
                client_supported,
                server_supported,
            } => ErrorReport::new(
                ErrorKind::Protocol,
                format!(
                    "The server only supports other protocol versions ({})",
                    version_list(&server_supported)
                ),
            )
            .hint("Choose 'Auto negotiate' or a version of the server as protocol.")
            .details(format!("Offered: {}", version_list(&client_supported)))
            .into(),
            error => ErrorReport::new(
                ErrorKind::Protocol,
                "The server did not answer the handshake as expected",
            )
            .details(error.to_string())
            .into(),
        }
    }
}

impl From<ServiceError> for ProtocolError {
    fn from(error: ServiceError) -> Self {
        match error {
            ServiceError::Timeout { timeout } => Self::RequestTimeout(timeout.as_millis() as u64),
            ServiceError::McpError(error) => Self::Server {
                code: error.code.0,
                message: error.message.into_owned(),
                data: error.data,
            },
            ServiceError::TransportSend(error) => transport_failure(&error).into(),
            ServiceError::TransportClosed => ErrorReport::new(
                ErrorKind::ConnectionClosed,
                "The connection to the server was closed",
            )
            .hint("Disconnect and connect again.")
            .into(),
            ServiceError::UnexpectedResponse => {
                Self::protocol("The server answered with an unexpected type of result")
            }
            error => Self::protocol(error.to_string()),
        }
    }
}

fn version_list(versions: &[rmcp::model::ProtocolVersion]) -> String {
    versions
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

fn transport_failure(error: &DynamicTransportError) -> ErrorReport {
    let mut source = Some(error.error.as_ref() as &(dyn Error + 'static));
    while let Some(current) = source {
        if let Some(error) = current.downcast_ref::<StreamableHttpError<reqwest::Error>>() {
            return http_failure(error);
        }
        if let Some(error) = current.downcast_ref::<io::Error>() {
            // Writing to a local server fails when it already ended.
            return ErrorReport::new(
                ErrorKind::ConnectionClosed,
                "The connection to the server was lost",
            )
            .details(error.to_string());
        }
        source = current.source();
    }
    ErrorReport::new(
        ErrorKind::ConnectionClosed,
        "The connection to the server failed",
    )
    .details(error.error.to_string())
}

fn http_failure(error: &StreamableHttpError<reqwest::Error>) -> ErrorReport {
    match error {
        StreamableHttpError::Client(error) => request_failure(error),
        StreamableHttpError::UnexpectedServerResponse(response) => http_response(response),
        StreamableHttpError::UnexpectedContentType(content_type) => ErrorReport::new(
            ErrorKind::Http,
            match content_type {
                Some(content_type) => format!(
                    "The server answered with '{content_type}' instead of JSON or an event stream"
                ),
                None => "The server answered without a content type".to_owned(),
            },
        )
        .hint("The URL may lead to a web or login page instead of an MCP endpoint. The Network tab shows the response."),
        StreamableHttpError::Io(error) if error.kind() == io::ErrorKind::TimedOut => {
            ErrorReport::new(ErrorKind::Timeout, capitalized(&error.to_string()))
        }
        StreamableHttpError::InsufficientScope(error) => ErrorReport::new(
            ErrorKind::Http,
            "The server denied access because a permission is missing (HTTP 403)",
        )
        .hint("Add the required scope to the OAuth settings of the server.")
        .details(error.to_string()),
        StreamableHttpError::ServerDoesNotSupportSse => ErrorReport::new(
            ErrorKind::Http,
            "The server does not offer an event stream at this URL (HTTP 405)",
        )
        .hint("It may use the newer Streamable HTTP. Choose that transport or Auto-detect."),
        StreamableHttpError::SessionExpired => ErrorReport::new(
            ErrorKind::ConnectionClosed,
            "The server ended the session (HTTP 404)",
        )
        .hint("Disconnect and connect again."),
        StreamableHttpError::Auth(error) => {
            ErrorReport::new(ErrorKind::OAuth, format!("OAuth failed: {error}"))
        }
        error => ErrorReport::new(ErrorKind::Http, capitalized(&error.to_string())),
    }
}

/// Explains why a request did not get a response at all.
pub(crate) fn request_failure(error: &reqwest::Error) -> ErrorReport {
    // The query may contain credentials, and it does not help here.
    let address = error.url().map_or_else(
        || "the server".to_owned(),
        |url| {
            let port = url
                .port_or_known_default()
                .map_or_else(String::new, |port| format!(":{port}"));
            format!("{}{port}", url.host_str().unwrap_or("the server"))
        },
    );
    let mut causes = Vec::new();
    let mut refused = false;
    let mut source = error.source();
    while let Some(current) = source {
        refused |= current
            .downcast_ref::<io::Error>()
            .is_some_and(|error| error.kind() == io::ErrorKind::ConnectionRefused);
        causes.push(current.to_string());
        source = current.source();
    }
    let mentions = |text: &str| {
        causes
            .iter()
            .any(|cause| cause.to_ascii_lowercase().contains(text))
    };
    let report = if refused {
        ErrorReport::new(
            ErrorKind::Network,
            format!("{address} refused the connection"),
        )
        .hint("Check that the server is running and that the port is correct.")
    } else if mentions("dns error") {
        ErrorReport::new(
            ErrorKind::Network,
            format!(
                "The host name '{}' could not be resolved",
                error
                    .url()
                    .and_then(reqwest::Url::host_str)
                    .unwrap_or_default()
            ),
        )
        .hint("Check the host name, and your network or VPN connection.")
    } else if mentions("certificate") {
        ErrorReport::new(
            ErrorKind::Network,
            format!("The TLS certificate of {address} was not accepted"),
        )
    } else if error.is_timeout() {
        ErrorReport::new(
            ErrorKind::Timeout,
            format!("{address} did not answer in time"),
        )
    } else {
        ErrorReport::new(
            ErrorKind::Network,
            format!("The request to {address} failed"),
        )
    };
    report.details(causes.join("\n"))
}

/// Explains a response of the form `HTTP <status>: <body>`.
fn http_response(response: &str) -> ErrorReport {
    let (status, body) = response
        .strip_prefix("HTTP ")
        .and_then(|response| response.split_once(": "))
        .unwrap_or(("", response));
    let Some(code) = status.get(..3).and_then(|code| code.parse::<u16>().ok()) else {
        return ErrorReport::new(ErrorKind::Http, "The server gave an unexpected response")
            .details(response);
    };
    let summary = if code < 300 {
        "The server answered with something that is not a JSON-RPC message".to_owned()
    } else {
        format!("The server answered with HTTP {status}")
    };
    let report = ErrorReport::new(ErrorKind::Http, summary).details(body);
    match code {
        200..=299 => report.hint("Check that the URL leads to an MCP endpoint."),
        300..=399 => report.hint("The server redirects to another address. Use that address as URL. The Network tab shows it."),
        401 | 403 => report.hint(
            "Check the credentials of the server, such as its Authorization header or API key.",
        ),
        404 => report.hint("Check the path of the URL. MCP endpoints often end in /mcp."),
        405 => report.hint(
            "The URL does not accept MCP requests. The server may only support the older HTTP + SSE. Choose that transport or Auto-detect.",
        ),
        429 => report.hint("The server limits the number of requests. Try again later."),
        500..=599 => report.hint("The server failed. Its own log may tell why."),
        _ => report,
    }
}

fn capitalized(text: &str) -> String {
    let mut characters = text.chars();
    characters.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(characters).collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explains_http_responses() {
        let report = http_response("HTTP 401 Unauthorized: invalid api key");
        assert_eq!(
            report.summary,
            "The server answered with HTTP 401 Unauthorized"
        );
        assert!(report.hint.unwrap().contains("credentials"));
        assert_eq!(report.details.as_deref(), Some("invalid api key"));
        assert!(
            http_response("HTTP 200 OK: <html>")
                .summary
                .contains("not a JSON-RPC message")
        );
        assert_eq!(
            http_response("odd").details.as_deref(),
            Some("odd"),
            "unknown texts are kept"
        );
    }

    #[test]
    fn combines_different_errors_of_automatic_negotiation() {
        let error = |code| {
            Box::new(ProtocolError::Server {
                code,
                message: "no".to_owned(),
                data: None,
            })
        };
        let same = ProtocolError::AutoFallback {
            discover: error(1),
            legacy: error(1),
        };
        assert_eq!(same.report().details, None);
        let different = ProtocolError::AutoFallback {
            discover: error(1),
            legacy: error(2),
        };
        let report = different.report();
        assert_eq!(report.summary, "The server returned error 2: no");
        assert!(
            report
                .details
                .unwrap()
                .contains("server/discover: The server returned error 1")
        );
    }

    #[test]
    fn limits_details_without_splitting_characters() {
        let report = ErrorReport::from(String::new()).details("ü".repeat(MAX_DETAILS_CHARS + 1));
        assert_eq!(
            report.details.unwrap().chars().count(),
            MAX_DETAILS_CHARS + 1
        );
    }
}
