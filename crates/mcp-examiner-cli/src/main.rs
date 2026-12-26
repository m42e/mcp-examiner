use std::{
    collections::BTreeMap,
    error::Error,
    fs, io,
    path::{Path, PathBuf},
    process::ExitCode,
};

use clap::{Parser, Subcommand, ValueEnum};
use mcp_examiner_core::{
    AppInfo, ConfigSourceKind, DiagnosticLevel, ImportDiagnostic, ImportResult, Redactor,
    ResolutionContext, RunStatus, SessionManager, TestRunResult, import_config, parse_test_set,
    render_html_report, render_yaml_report, run_problems, run_test_set,
};

#[derive(Debug, Parser)]
#[command(name = "mcp-examiner", version, about = "Inspect and test MCP servers")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Normalize and inspect an existing MCP client configuration.
    ImportConfig {
        path: PathBuf,
        #[arg(long, value_enum, default_value_t = SourceArg::Auto)]
        source: SourceArg,
    },
    /// Validate a JSON or YAML test set against the MCP Inspector test format.
    Validate { path: PathBuf },
    /// Run a JSON or YAML test set against a server from an MCP client config.
    Run {
        test: PathBuf,
        #[arg(long)]
        config: PathBuf,
        #[arg(long)]
        server: Option<String>,
        #[arg(long, default_value = "mcp-examiner-report.html")]
        report: PathBuf,
        #[arg(long, value_enum, default_value_t = SourceArg::Auto)]
        source: SourceArg,
        #[arg(long = "input", value_name = "ID=VALUE")]
        inputs: Vec<String>,
        #[arg(long)]
        workspace_folder: Option<PathBuf>,
    },
    /// Print the MCP protocol revisions understood by this build.
    Versions,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum SourceArg {
    Auto,
    VsCode,
    Claude,
    Inspector,
    Generic,
}

impl From<SourceArg> for ConfigSourceKind {
    fn from(value: SourceArg) -> Self {
        match value {
            SourceArg::Auto => Self::Auto,
            SourceArg::VsCode => Self::VsCode,
            SourceArg::Claude => Self::Claude,
            SourceArg::Inspector => Self::Inspector,
            SourceArg::Generic => Self::Generic,
        }
    }
}

const EXIT_FAILED: u8 = 1;
/// The run could not be carried out or completed. Clap uses it as well.
const EXIT_ERROR: u8 = 2;

#[tokio::main]
async fn main() -> ExitCode {
    match execute().await {
        Ok(code) => code,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::from(EXIT_ERROR)
        }
    }
}

async fn execute() -> Result<ExitCode, Box<dyn Error>> {
    match Cli::parse().command {
        Command::ImportConfig { path, source } => {
            let result = load_config(&path, source)?;
            print_diagnostics(&result.diagnostics, None);
            let result = Redactor::for_import_result(&result).redact_import_result(&result);
            println!("{}", serde_json::to_string_pretty(&result)?);
        }
        Command::Validate { path } => {
            let test_set = load_test_set(&path)?;
            println!("Valid: {} ({} calls)", test_set.name, test_set.calls.len());
        }
        Command::Run {
            test,
            config,
            server,
            report,
            source,
            inputs,
            workspace_folder,
        } => {
            let test_set = load_test_set(&test)?;
            let imported = load_config(&config, source)?;
            let mut profile =
                select_profile(imported.profiles, &imported.diagnostics, server.as_deref())?;
            print_diagnostics(&imported.diagnostics, server.as_deref());
            profile.trusted = true;
            let mut context = ResolutionContext::from_process();
            if let Some(workspace_folder) = workspace_folder {
                context.workspace_folder = Some(workspace_folder.to_string_lossy().into_owned());
            }
            context.inputs = parse_inputs(&inputs)?;
            context.plain_inputs = imported
                .inputs
                .iter()
                .filter(|input| !input.secret)
                .map(|input| input.id.clone())
                .collect();

            let sessions = SessionManager::default();
            let result = run_test_set(&sessions, &profile, &context, &test_set).await;
            let (html_report, yaml_report) = report_paths(&report);
            write_file(&html_report, &render_html_report(&result))?;
            write_file(&yaml_report, &render_yaml_report(&result)?)?;
            print_problems(&result);
            println!(
                "{}: {} passed, {} failed, {} errors ({} ms)",
                status_label(result.status),
                result.summary.passed,
                result.summary.failed,
                result.summary.errors,
                result.duration_ms
            );
            println!("HTML report: {}", html_report.display());
            println!("YAML report: {}", yaml_report.display());
            return Ok(match result.status {
                RunStatus::Passed => ExitCode::SUCCESS,
                RunStatus::Failed => ExitCode::from(EXIT_FAILED),
                RunStatus::Error => ExitCode::from(EXIT_ERROR),
            });
        }
        Command::Versions => {
            for version in AppInfo::current().protocol_versions {
                println!("{version}");
            }
        }
    }

    Ok(ExitCode::SUCCESS)
}

fn read_file(path: &Path) -> Result<String, String> {
    fs::read_to_string(path)
        .map_err(|error| format!("could not read '{}': {error}", path.display()))
}

fn write_file(path: &Path, content: &str) -> Result<(), String> {
    fs::write(path, content)
        .map_err(|error| format!("could not write '{}': {error}", path.display()))
}

fn load_test_set(path: &Path) -> Result<mcp_examiner_core::TestSet, String> {
    parse_test_set(&read_file(path)?).map_err(|error| format!("'{}': {error}", path.display()))
}

fn load_config(path: &Path, source: SourceArg) -> Result<ImportResult, String> {
    let result = import_config(
        &read_file(path)?,
        source.into(),
        Some(path.to_string_lossy().into_owned()),
    )
    .map_err(|error| format!("'{}': {error}", path.display()))?;
    Ok(result)
}

/// Prints what could not be taken over, for one server or for all of them.
fn print_diagnostics(diagnostics: &[ImportDiagnostic], server: Option<&str>) {
    for diagnostic in diagnostics {
        if server.is_none() || diagnostic.server.as_deref() == server {
            eprintln!("{}", diagnostic_line(diagnostic));
        }
    }
}

fn diagnostic_line(diagnostic: &ImportDiagnostic) -> String {
    let level = match diagnostic.level {
        DiagnosticLevel::Info => "info",
        DiagnosticLevel::Warning | DiagnosticLevel::Error => "warning",
    };
    match &diagnostic.server {
        Some(server) => format!("{level}: server '{server}': {}", diagnostic.message),
        None => format!("{level}: {}", diagnostic.message),
    }
}

/// Paths of the HTML and YAML report, whichever of them was requested.
fn report_paths(requested: &Path) -> (PathBuf, PathBuf) {
    let is_yaml = requested
        .extension()
        .is_some_and(|extension| extension == "yaml" || extension == "yml");
    if is_yaml {
        (requested.with_extension("html"), requested.to_owned())
    } else {
        (requested.to_owned(), requested.with_extension("yaml"))
    }
}

/// Prints why a run or its calls did not succeed.
fn print_problems(result: &TestRunResult) {
    for (problem, message) in run_problems(result) {
        eprintln!("{problem}: {message}");
    }
    if result.connection_error.is_some() {
        // The error of a process that ended already contains its output.
        return;
    }
    for call in &result.calls {
        let failed_assertions = call
            .assertions
            .iter()
            .filter(|assertion| !assertion.passed)
            .map(|assertion| assertion.message.as_str());
        for reason in call.error.as_deref().into_iter().chain(failed_assertions) {
            eprintln!(
                "{} #{} {} {}: {reason}",
                status_label(call.status),
                call.index,
                call.operation,
                call.target
            );
        }
    }
}

fn select_profile(
    profiles: Vec<mcp_examiner_core::ServerProfile>,
    diagnostics: &[ImportDiagnostic],
    requested: Option<&str>,
) -> Result<mcp_examiner_core::ServerProfile, io::Error> {
    if let Some(requested) = requested {
        return profiles
            .into_iter()
            .find(|profile| profile.name == requested)
            .ok_or_else(|| {
                let rejected = diagnostics
                    .iter()
                    .find(|diagnostic| diagnostic.server.as_deref() == Some(requested));
                io::Error::new(
                    io::ErrorKind::NotFound,
                    match rejected {
                        Some(diagnostic) => format!(
                            "server '{requested}' could not be loaded: {}",
                            diagnostic.message
                        ),
                        None => format!("server '{requested}' was not found in the config"),
                    },
                )
            });
    }
    if profiles.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "the config does not contain a usable server",
        ));
    }
    if profiles.len() == 1 {
        return profiles.into_iter().next().ok_or_else(|| {
            io::Error::new(io::ErrorKind::NotFound, "config does not contain a server")
        });
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "--server is required when the config contains multiple servers",
    ))
}

fn parse_inputs(values: &[String]) -> Result<BTreeMap<String, String>, io::Error> {
    values
        .iter()
        .map(|value| {
            let (id, value) = value.split_once('=').ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("input '{value}' must use ID=VALUE syntax"),
                )
            })?;
            if id.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "input ID must not be empty",
                ));
            }
            Ok((id.to_owned(), value.to_owned()))
        })
        .collect()
}

fn status_label(status: RunStatus) -> &'static str {
    match status {
        RunStatus::Passed => "PASS",
        RunStatus::Failed => "FAIL",
        RunStatus::Error => "ERROR",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cli_input_values_without_truncating_equals() {
        let values = parse_inputs(&["token=a=b=c".to_owned()]).unwrap();
        assert_eq!(values["token"], "a=b=c");
    }

    #[test]
    fn never_writes_both_reports_to_the_same_file() {
        for (requested, html, yaml) in [
            ("out.html", "out.html", "out.yaml"),
            ("out", "out", "out.yaml"),
            ("out.yaml", "out.html", "out.yaml"),
            ("out.yml", "out.html", "out.yml"),
        ] {
            let paths = report_paths(Path::new(requested));
            assert_eq!(paths, (PathBuf::from(html), PathBuf::from(yaml)));
        }
    }

    #[test]
    fn explains_why_a_requested_server_is_missing() {
        let diagnostics = [ImportDiagnostic {
            level: DiagnosticLevel::Error,
            server: Some("broken".to_owned()),
            field: None,
            message: "missing type".to_owned(),
        }];
        let error = select_profile(Vec::new(), &diagnostics, Some("broken")).unwrap_err();
        assert!(error.to_string().contains("missing type"));
        let error = select_profile(Vec::new(), &diagnostics, Some("other")).unwrap_err();
        assert!(error.to_string().contains("was not found"));
    }
}
