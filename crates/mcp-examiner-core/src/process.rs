//! Runs stdio servers and captures what they print to standard error.

use std::{
    io,
    process::{ExitStatus, Stdio},
    time::Duration,
};

use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::watch,
    time::timeout,
};
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::protocol::{ConsoleSource, SharedEventLog};

/// How long a server may take to exit after its input was closed.
const EXIT_TIMEOUT: Duration = Duration::from_secs(3);
/// How long to wait for the rest of the output after the server exited. Its
/// own child processes may keep the pipe open.
const OUTPUT_TIMEOUT: Duration = Duration::from_millis(500);
const MAX_LINE_BYTES: u64 = 8 * 1024;

/// A running server process. It is stopped when this value is dropped.
pub(crate) struct ServerProcess {
    exit: ProcessExit,
    stop: DropGuard,
}

/// Tells whether and how a process ended.
#[derive(Clone)]
pub(crate) struct ProcessExit(watch::Receiver<Option<String>>);

impl ServerProcess {
    pub(crate) fn spawn(
        mut command: Command,
        log: SharedEventLog,
    ) -> io::Result<(Self, (ChildStdout, ChildStdin))> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(io::Error::other("the standard streams are not available"));
        };
        let stop = CancellationToken::new();
        let (sender, receiver) = watch::channel(None);
        tokio::spawn({
            let stop = stop.clone();
            async move {
                let output = tokio::spawn(capture(stderr, log.clone()));
                let status = supervise(child, stop).await;
                let _ = timeout(OUTPUT_TIMEOUT, output).await;
                log.record_console(ConsoleSource::Process, &format!("Process ended: {status}"));
                let _ = sender.send(Some(status));
            }
        });
        let process = Self {
            exit: ProcessExit(receiver),
            stop: stop.drop_guard(),
        };
        Ok((process, (stdout, stdin)))
    }

    pub(crate) fn exit(&self) -> ProcessExit {
        self.exit.clone()
    }

    /// Stops the process and waits until its output was captured.
    pub(crate) async fn stop(self) {
        drop(self.stop);
        self.exit
            .within(EXIT_TIMEOUT + OUTPUT_TIMEOUT + Duration::from_secs(1))
            .await;
    }
}

impl ProcessExit {
    /// Returns how the process ended if that happens within `limit`.
    pub(crate) async fn within(&self, limit: Duration) -> Option<String> {
        let mut receiver = self.0.clone();
        let status = timeout(limit, receiver.wait_for(Option::is_some))
            .await
            .ok()?
            .ok()?;
        status.clone()
    }
}

async fn supervise(mut child: Child, stop: CancellationToken) -> String {
    let status = tokio::select! {
        status = child.wait() => status,
        () = stop.cancelled() => match timeout(EXIT_TIMEOUT, child.wait()).await {
            Ok(status) => status,
            Err(_) => {
                let _ = child.kill().await;
                return "killed because it did not exit after its input was closed".to_owned();
            }
        },
    };
    status.map_or_else(|error| format!("unknown status ({error})"), describe_status)
}

fn describe_status(status: ExitStatus) -> String {
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return format!("terminated by signal {signal}");
    }
    match status.code() {
        Some(code) => format!("exit code {code}"),
        None => "unknown exit code".to_owned(),
    }
}

async fn capture(output: impl AsyncRead + Unpin, log: SharedEventLog) {
    let mut reader = BufReader::new(output);
    let mut line = Vec::new();
    loop {
        line.clear();
        // Overlong lines are split, so that they cannot use up the memory.
        match (&mut reader)
            .take(MAX_LINE_BYTES)
            .read_until(b'\n', &mut line)
            .await
        {
            Ok(0) | Err(_) => return,
            Ok(_) => {
                let text = without_ansi_codes(&String::from_utf8_lossy(&line));
                log.record_console(ConsoleSource::Stderr, text.trim_end());
            }
        }
    }
}

/// Removes color and cursor sequences, which many loggers print.
fn without_ansi_codes(text: &str) -> String {
    let mut plain = String::with_capacity(text.len());
    let mut characters = text.chars().peekable();
    while let Some(character) = characters.next() {
        if character == '\u{1b}' && characters.peek() == Some(&'[') {
            characters.next();
            for code in characters.by_ref() {
                if ('@'..='~').contains(&code) {
                    break;
                }
            }
        } else {
            plain.push(character);
        }
    }
    plain
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_ansi_codes() {
        assert_eq!(
            without_ansi_codes("\u{1b}[31;1merror\u{1b}[0m: a[0] \u{1b}[2K"),
            "error: a[0] "
        );
    }
}
