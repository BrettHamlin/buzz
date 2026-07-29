//! PTY regression coverage for the stdin-envelope ready handshake.
//!
//! These tests use a real controlling terminal and exercise the boundaries
//! that pipes cannot represent: no input before the exact ready frame, bad and
//! cancelled payloads after it, the 1 MiB ceiling, and restoration on ordinary
//! exits. A forced signal proves the dedicated child PTY is discarded rather
//! than relying on a payload helper or a signal handler. Every rejecting case
//! uses an unreachable relay and proves that no HTTP request transcript was
//! produced.

#![cfg(unix)]

use std::process::{Command, Stdio};

use base64::Engine;
use nostr::Keys;
use serde_json::Value;

const READY: &str = "\u{1e}BUZZ_STDIN_ENVELOPE_READY_V1\u{1f}";

fn run_pty_case(case: &str) -> Value {
    let buzz = env!("CARGO_BIN_EXE_buzz");
    let driver = r#"
import base64, fcntl, json, os, pty, select, signal, sys, termios, time

READY = b'\x1eBUZZ_STDIN_ENVELOPE_READY_V1\x1f'
CHANNEL = '550e8400-e29b-41d4-a716-446655440000'
case = sys.argv[2]

def envelope(html='<main>secret</main>'):
    return json.dumps({
        'version': 1, 'channel': CHANNEL, 'thread': None, 'tool': 'get_time',
        'html': html, 'input': None, 'result': None, 'fallback': 'time',
    }, separators=(',', ':')).encode()

def exact_boundary():
    base = envelope('')
    return envelope('x' * (1048576 - len(base)))

master, slave = pty.openpty()
initial = termios.tcgetattr(slave)
if case == 'pre_ready':
    os.write(master, envelope() + b'\n')
    select.select([master], [], [], 2)
    try: os.read(master, 65536)
    except OSError: pass

pid = os.fork()
if pid == 0:
    os.setsid()
    os.close(master)
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    os.dup2(slave, 0); os.dup2(slave, 1); os.dup2(slave, 2)
    if slave > 2: os.close(slave)
    os.execv(sys.argv[1], [sys.argv[1], 'app', 'post', '--stdin-envelope'])

output = bytearray()
deadline = time.monotonic() + 5
while READY not in output and time.monotonic() < deadline:
    readable, _, _ = select.select([master], [], [], .05)
    if readable:
        try: output.extend(os.read(master, 65536))
        except OSError: break

if case != 'pre_ready' and READY in output:
    if case == 'malformed':
        os.write(master, b'{bad')
    elif case == 'cancel':
        # ISIG is intentionally disabled; Ctrl-C is data and must end the
        # bounded read without becoming a terminal-mode wedge.
        os.write(master, b'\x03')
    elif case == 'signal':
        os.kill(pid, signal.SIGTERM)
    elif case == 'exact_boundary':
        data = exact_boundary()
        assert len(data) == 1048576
        os.write(master, data)

status = None
while status is None and time.monotonic() < deadline + 5:
    readable, _, _ = select.select([master], [], [], .05)
    if readable:
        try: output.extend(os.read(master, 65536))
        except OSError: pass
    waited, value = os.waitpid(pid, os.WNOHANG)
    if waited == pid: status = value

if status is None:
    os.kill(pid, signal.SIGKILL)
    _, status = os.waitpid(pid, 0)

# Recoverable errors run the guard's normal Drop path. A terminating signal
# cannot unwind Rust, so its dedicated child terminal must instead be closed
# and discarded; the caller's terminal was never this slave.
discarded = False
if case == 'signal':
    os.close(slave)
    try:
        discarded = os.read(master, 1) == b''
    except OSError:
        discarded = True
    restored = None
else:
    try:
        restored = termios.tcgetattr(slave) == initial
    except termios.error:
        # macOS tears down a dedicated slave as its controlling session exits.
        # That is as safe as restoration: no caller terminal remains to carry
        # the temporary settings.
        restored = True
os.close(master)
if case != 'signal': os.close(slave)
print(json.dumps({
    'exit': os.waitstatus_to_exitcode(status),
    'restored': restored,
    'discarded': discarded,
    'transcript': base64.b64encode(output).decode(),
}))
"#;
    let output = Command::new("python3")
        .args(["-c", driver, buzz, case])
        // Client construction precedes command dispatch. This deterministic
        // test-only key lets execution reach stdin validation. Rejecting paths
        // always end before any relay operation; the boundary path uses an
        // unreachable relay and can only fail at the first upload attempt.
        .env(
            "BUZZ_PRIVATE_KEY",
            Keys::generate().secret_key().to_secret_hex(),
        )
        .env("BUZZ_RELAY_URL", "http://127.0.0.1:9")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("python3 must start the CLI under a PTY");
    assert!(
        output.status.success(),
        "PTY driver failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("PTY driver must emit JSON")
}

fn transcript(result: &Value) -> String {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(result["transcript"].as_str().expect("transcript string"))
        .expect("transcript must be base64");
    String::from_utf8_lossy(&bytes).into_owned()
}

fn assert_zero_effect(result: &Value) {
    let transcript = transcript(result);
    assert!(
        !transcript.contains("app-upload") && !transcript.contains("/events"),
        "validation must end before upload or post effects: {transcript:?}"
    );
}

#[test]
fn stdin_envelope_pty_pre_ready_bytes_fail_closed_and_restore_the_terminal() {
    let result = run_pty_case("pre_ready");
    assert!(result["exit"].as_i64().expect("exit code") != 0);
    assert!(transcript(&result).contains("stdin envelope received bytes before its ready frame"));
    assert_eq!(result["restored"], true);
    assert_zero_effect(&result);
}

#[test]
fn stdin_envelope_pty_ready_frame_is_exact_and_malformed_post_frame_input_is_safe() {
    let result = run_pty_case("malformed");
    let transcript = transcript(&result);
    assert!(result["exit"].as_i64().expect("exit code") != 0);
    assert!(
        transcript.contains(READY),
        "ready frame missing: {transcript:?}"
    );
    assert!(transcript.contains("stdin envelope is not strict JSON"));
    assert_eq!(result["restored"], true);
    assert_zero_effect(&result);
}

#[test]
fn stdin_envelope_pty_cancel_byte_restores_without_a_post() {
    let result = run_pty_case("cancel");
    assert!(result["exit"].as_i64().expect("exit code") != 0);
    assert_eq!(result["restored"], true);
    assert_zero_effect(&result);
}

#[test]
fn stdin_envelope_pty_terminating_signal_discards_its_dedicated_terminal() {
    let result = run_pty_case("signal");
    assert_eq!(result["exit"].as_i64(), Some(-15));
    assert_eq!(result["discarded"], true);
    assert_zero_effect(&result);
}

#[test]
fn stdin_envelope_pty_exact_one_mebibyte_boundary_never_echoes_the_envelope() {
    let result = run_pty_case("exact_boundary");
    let transcript = transcript(&result);
    assert!(result["exit"].as_i64().expect("exit code") != 0);
    assert!(
        transcript.contains(READY),
        "ready frame missing: {transcript:?}"
    );
    assert!(
        !transcript.contains("<main>"),
        "envelope must not echo: {transcript:?}"
    );
    assert_eq!(result["restored"], true);
}
