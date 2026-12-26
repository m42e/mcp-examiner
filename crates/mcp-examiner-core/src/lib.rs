pub mod config;
pub mod config_update;
pub mod error_report;
pub mod model;
pub mod oauth;
mod process;
pub mod protocol;
pub mod redaction;
pub mod report;
pub mod requests;
pub mod resolution;
pub mod runner;
mod sse;
pub mod suite;
pub mod transport;

pub use config::{ConfigImportError, import_config};
pub use config_update::{
    ConfigUpdateError, ConfigUpdateRequest, ServerUpdate, save_config, update_config,
};
pub use error_report::{ErrorKind, ErrorReport};
pub use model::*;
pub use oauth::{
    OAuthAuthorization, OAuthCredentialStore, OAuthCredentials, OAuthDiscoverySource,
    OAuthRegistrationMethod, OAuthRegistrationPreference, OAuthSnapshot, start_oauth_authorization,
    start_oauth_authorization_with_recorder,
    start_oauth_authorization_with_recorder_and_preference,
};
pub use protocol::{
    ConnectionSnapshot, ConsoleLine, ConsoleSource, ProtocolError, ProtocolEvent,
    ProtocolEventDirection, SessionManager, ToolSummary,
};
pub use redaction::{REDACTED, Redactor, is_sensitive_name};
pub use report::{render_html_report, render_yaml_report, run_problems};
pub use resolution::{ResolutionContext, ResolutionError, resolve_profile};
pub use runner::{
    CallRunResult, PendingCall, RunProgress, RunStatus, RunSummary, TestRunResult, run_test_set,
    run_test_set_with_oauth_store, run_test_set_with_progress,
};
pub use suite::{
    AssertionOutcome, ResponseExpectation, SuiteError, TestCall, TestSet, assert_response,
    parse_test_set,
};
pub use transport::{HttpObservation, ObservableHttpClient, TransportRecorder};
