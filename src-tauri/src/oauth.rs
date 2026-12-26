use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use mcp_examiner_core::{
    ErrorKind, ErrorReport, OAuthRegistrationPreference, ServerProfile, TransportRecorder,
    start_oauth_authorization_with_recorder_and_preference,
};
use tauri::{AppHandle, Url};
use tauri_plugin_opener::OpenerExt;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::watch,
    time::timeout,
};

use crate::secrets;

const CALLBACK_PATH: &str = "/oauth/callback";
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_CALLBACK_REQUEST_BYTES: usize = 16 * 1024;

#[derive(Default)]
pub struct OAuthLoginState {
    cancellations: Mutex<HashMap<String, watch::Sender<bool>>>,
}

impl OAuthLoginState {
    pub fn begin(&self, server_name: &str) -> Result<watch::Receiver<bool>, String> {
        let mut cancellations = self
            .cancellations
            .lock()
            .map_err(|_| "Could not access OAuth login state.".to_owned())?;
        if cancellations.contains_key(server_name) {
            return Err("OAuth login is already in progress for this server.".to_owned());
        }
        let (sender, receiver) = watch::channel(false);
        cancellations.insert(server_name.to_owned(), sender);
        Ok(receiver)
    }

    pub fn cancel(&self, server_name: &str) -> Result<(), String> {
        let cancellations = self
            .cancellations
            .lock()
            .map_err(|_| "Could not access OAuth login state.".to_owned())?;
        let Some(sender) = cancellations.get(server_name) else {
            return Err("No OAuth login is in progress for this server.".to_owned());
        };
        sender
            .send(true)
            .map_err(|_| "OAuth login is no longer active.".to_owned())
    }

    pub fn finish(&self, server_name: &str) -> Result<(), String> {
        let mut cancellations = self
            .cancellations
            .lock()
            .map_err(|_| "Could not access OAuth login state.".to_owned())?;
        cancellations.remove(server_name);
        Ok(())
    }
}

pub async fn login(
    app: AppHandle,
    profile: ServerProfile,
    recorder: TransportRecorder,
    mut cancellation: watch::Receiver<bool>,
    use_dynamic_registration: bool,
) -> Result<(), ErrorReport> {
    let store = Arc::new(secrets::oauth_store(&profile)?);
    let listener = bind_callback(configured_callback_port(&profile)?, store.callback_port())
        .await
        .map_err(|error| format!("Could not start the OAuth callback listener: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("Could not determine the OAuth callback port: {error}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
    let preference = if use_dynamic_registration {
        OAuthRegistrationPreference::DynamicClientRegistration
    } else {
        OAuthRegistrationPreference::Automatic
    };
    let authorization = tokio::select! {
        result = start_oauth_authorization_with_recorder_and_preference(
            &profile,
            redirect_uri,
            store,
            Some(recorder.clone()),
            preference,
        ) => {
            result?
        }
        _ = wait_for_cancellation(&mut cancellation) => {
            return Err(login_cancelled());
        }
    };

    app.opener()
        .open_url(authorization.authorization_url().to_owned(), None::<String>)
        .map_err(|error| format!("Could not open the OAuth authorization page: {error}"))?;

    let callback_url = tokio::select! {
        result = timeout(CALLBACK_TIMEOUT, wait_for_callback(listener, recorder.clone())) => {
            result
                .map_err(|_| "OAuth login timed out waiting for the browser callback.".to_owned())??
        }
        _ = wait_for_cancellation(&mut cancellation) => {
            return Err(login_cancelled());
        }
    };
    if let Some(denial) = login_denied(&callback_url) {
        return Err(denial);
    }
    authorization.complete(&callback_url).await?;
    Ok(())
}

fn login_cancelled() -> ErrorReport {
    ErrorReport::new(ErrorKind::Cancelled, "The OAuth login was cancelled")
}

/// The reason that the authorization server gives when it refuses a login.
fn login_denied(callback_url: &str) -> Option<ErrorReport> {
    let url = Url::parse(callback_url).ok()?;
    let parameter = |name: &str| {
        url.query_pairs()
            .find(|(key, value)| key == name && !value.is_empty())
            .map(|(_, value)| value.into_owned())
    };
    let code = parameter("error")?;
    let summary = match code.as_str() {
        "access_denied" => "The authorization server denied the login".to_owned(),
        "invalid_scope" => "The authorization server rejected the requested scopes".to_owned(),
        _ => format!("The authorization server refused the login ({code})"),
    };
    let details = [parameter("error_description"), parameter("error_uri")]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("\n");
    let report = ErrorReport::new(ErrorKind::OAuth, summary).details(details);
    Some(match code.as_str() {
        "invalid_scope" => report.hint("Check the scopes in the OAuth settings of the server."),
        _ => report,
    })
}

async fn wait_for_cancellation(cancellation: &mut watch::Receiver<bool>) {
    while !*cancellation.borrow() {
        if cancellation.changed().await.is_err() {
            return;
        }
    }
}

/// Listens on the configured port, or on the preferred one if it is free.
async fn bind_callback(configured: Option<u16>, preferred: u16) -> std::io::Result<TcpListener> {
    if let Some(port) = configured {
        return TcpListener::bind(("127.0.0.1", port)).await;
    }
    match TcpListener::bind(("127.0.0.1", preferred)).await {
        Ok(listener) => Ok(listener),
        Err(_) => TcpListener::bind(("127.0.0.1", 0)).await,
    }
}

fn configured_callback_port(profile: &ServerProfile) -> Result<Option<u16>, String> {
    match &profile.transport {
        mcp_examiner_core::TransportConfig::Http { oauth, .. }
        | mcp_examiner_core::TransportConfig::Sse { oauth, .. }
        | mcp_examiner_core::TransportConfig::Auto { oauth, .. } => {
            Ok(oauth.as_ref().and_then(|oauth| oauth.callback_port))
        }
        _ => Err("OAuth login requires an OAuth-enabled HTTP server.".to_owned()),
    }
}

async fn wait_for_callback(
    listener: TcpListener,
    recorder: TransportRecorder,
) -> Result<String, String> {
    loop {
        let (mut stream, peer) = listener
            .accept()
            .await
            .map_err(|error| format!("OAuth callback listener failed: {error}"))?;
        if !peer.ip().is_loopback() {
            write_response(&mut stream, "400 Bad Request", "Invalid callback host.").await?;
            continue;
        }

        let request = read_request(&mut stream).await?;
        let mut parts = request.split_whitespace();
        let method = parts.next();
        let target = parts.next();
        if method != Some("GET") {
            write_response(
                &mut stream,
                "405 Method Not Allowed",
                "Use the browser callback.",
            )
            .await?;
            continue;
        }
        let Some(target) = target else {
            write_response(&mut stream, "400 Bad Request", "Invalid callback request.").await?;
            continue;
        };
        if !(target == CALLBACK_PATH || target.starts_with(&format!("{CALLBACK_PATH}?"))) {
            write_response(&mut stream, "404 Not Found", "Unknown callback path.").await?;
            continue;
        }

        let callback_url = format!("http://127.0.0.1{target}");
        let has_error = login_denied(&callback_url).is_some();
        let message = if has_error {
            "OAuth login was not completed. You can close this window."
        } else {
            "OAuth login completed. You can close this window."
        };
        write_response(&mut stream, "200 OK", message).await?;
        recorder.record_callback(&callback_url, has_error);
        return Ok(callback_url);
    }
}

async fn read_request(stream: &mut tokio::net::TcpStream) -> Result<String, String> {
    let mut buffer = Vec::with_capacity(1024);
    let mut chunk = [0_u8; 1024];
    while buffer.len() < MAX_CALLBACK_REQUEST_BYTES {
        let count = stream
            .read(&mut chunk)
            .await
            .map_err(|error| format!("Could not read the OAuth callback: {error}"))?;
        if count == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..count]);
        if buffer.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
    }
    if buffer.len() >= MAX_CALLBACK_REQUEST_BYTES {
        return Err("OAuth callback request is too large.".to_owned());
    }
    String::from_utf8(buffer).map_err(|_| "OAuth callback request was not valid UTF-8.".to_owned())
}

async fn write_response(
    stream: &mut tokio::net::TcpStream,
    status: &str,
    message: &str,
) -> Result<(), String> {
    let body = format!("<!doctype html><html><body><p>{message}</p></body></html>");
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(response.as_bytes())
        .await
        .map_err(|error| format!("Could not respond to the OAuth callback: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_another_callback_port_only_when_none_is_configured() {
        tauri::async_runtime::block_on(async {
            let taken = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let port = taken.local_addr().unwrap().port();
            let other = bind_callback(None, port).await.unwrap();
            assert_ne!(other.local_addr().unwrap().port(), port);
            assert!(bind_callback(Some(port), 0).await.is_err());
            drop(taken);
            let preferred = bind_callback(None, port).await.unwrap();
            assert_eq!(preferred.local_addr().unwrap().port(), port);
        });
    }

    #[test]
    fn shows_why_a_login_was_denied() {
        let denial = login_denied(
            "http://127.0.0.1:1/oauth/callback?error=access_denied&error_description=Not+a+member%21&state=x",
        )
        .unwrap();
        assert_eq!(denial.kind, ErrorKind::OAuth);
        assert_eq!(denial.details.as_deref(), Some("Not a member!"));
        // Part of another parameter, which used to count as an error.
        assert!(login_denied("http://127.0.0.1:1/oauth/callback?code=1&state=error=").is_none());
    }
}
