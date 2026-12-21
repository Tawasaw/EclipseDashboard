#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// The desktop side of EclipseDashboard: the TCP connection to the robot's DiagServer (protocol 3, diaglib
// 1.0; see DiagServer docs/protocol.md), CSV logging of the live data and Limelight video recording.
// The protocol itself (HOWDY, DESCRIBE, SUB, SET, EVENT, RUN, TUNE, PING...) is in web/live-model.js: this
// side carries lines both ways in order, stamps each robot line with its arrival time, and reads DESCRIBE
// and DATA on the way past to write the CSV.

use serde::Serialize;
use std::{
    collections::VecDeque,
    fs::{self, File},
    io::{self, BufRead, BufReader, BufWriter, Write},
    net::{Ipv4Addr, Shutdown, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, State};

type Shared = Arc<Mutex<Session>>;
type Result<T> = std::result::Result<T, String>;

/// Robot lines kept for the page between polls; beyond this the oldest DATA lines are dropped (never replies).
const MAX_QUEUED_LINES: usize = 50_000;
/// A robot line longer than this ends the connection (a DESCRIBE of a few hundred channels is ~50 KB).
const MAX_LINE_BYTES: usize = 8 << 20;

fn millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn ioerr(e: io::Error) -> String {
    e.to_string()
}

/// One line from the robot without its LF (and a CR before it), as text (invalid UTF-8 becomes U+FFFD).
/// None at the end of the stream; an error for a line over `max` bytes.
fn read_line(reader: &mut impl BufRead, max: usize) -> io::Result<Option<String>> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(if bytes.is_empty() {
                None
            } else {
                Some(text(bytes))
            });
        }
        if let Some(i) = available.iter().position(|&b| b == b'\n') {
            bytes.extend_from_slice(&available[..i]);
            reader.consume(i + 1);
            return Ok(Some(text(bytes)));
        }
        let n = available.len();
        bytes.extend_from_slice(available);
        reader.consume(n);
        if bytes.len() > max {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "robot line too long",
            ));
        }
    }
}
fn text(mut bytes: Vec<u8>) -> String {
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

// ---- CSV log of the live data --------------------------------------------------------------------

/// Writes the live data as CSV for spreadsheets: one file per robot log (DESCRIBE's `run.file`) and channel
/// list, opened at the first DATA. Columns: host_ts_ms (arrival on this laptop), robot_t_us (DATA's time,
/// the WPILOG clock), then the channels in DESCRIBE order. The robot's own .wpilog stays the full record.
struct CsvLog {
    dir: PathBuf,
    id: u64,
    run: Option<String>,
    columns: Vec<String>,
    file: Option<(PathBuf, BufWriter<File>)>,
}

impl CsvLog {
    fn new(dir: PathBuf, id: u64) -> Self {
        CsvLog {
            dir,
            id,
            run: None,
            columns: vec![],
            file: None,
        }
    }

    fn path(&self) -> Option<&Path> {
        self.file.as_ref().map(|(p, _)| p.as_path())
    }

    /// Reads one robot line. Returns the path of a CSV it has just started.
    fn line(&mut self, now: u64, line: &str) -> io::Result<Option<PathBuf>> {
        if let Some(json) = line.strip_prefix("DESCRIBE ") {
            let Ok(d) = serde_json::from_str::<serde_json::Value>(json) else {
                return Ok(None);
            };
            if d["protocol_version"] != 3 {
                return Ok(None);
            }
            let run = d["run"]["file"].as_str().map(str::to_owned);
            let columns: Vec<String> = d["channels"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|c| c["name"].as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            if run != self.run || columns != self.columns {
                self.finish()?;
                self.run = run;
                self.columns = columns;
            }
            return Ok(None);
        }
        let Some(data) = line.strip_prefix("DATA ") else {
            return Ok(None);
        };
        let Some(run) = self.run.clone() else {
            return Ok(None);
        };
        let values: Vec<&str> = data.split(',').collect();
        if values.len() != self.columns.len() + 1 {
            return Ok(None);
        }
        let mut started = None;
        if self.file.is_none() {
            let stem = Path::new(&run)
                .file_stem()
                .map(|s| safe_name(&s.to_string_lossy()))
                .unwrap_or_else(|| "run".into());
            let path = self
                .dir
                .join(format!("diag_{stem}_{now}_{id}.csv", id = self.id));
            let mut f = BufWriter::new(File::create_new(&path)?);
            csv_row(
                &mut f,
                ["host_ts_ms", "robot_t_us"]
                    .into_iter()
                    .chain(self.columns.iter().map(String::as_str)),
            )?;
            started = Some(path.clone());
            self.file = Some((path, f));
        }
        let (_, f) = self.file.as_mut().unwrap();
        let now = now.to_string();
        csv_row(f, std::iter::once(now.as_str()).chain(values))?;
        Ok(started)
    }

    fn finish(&mut self) -> io::Result<()> {
        if let Some((_, mut f)) = self.file.take() {
            f.flush()?;
        }
        Ok(())
    }

    fn flush(&mut self) {
        if let Some((_, f)) = self.file.as_mut() {
            let _ = f.flush();
        }
    }
}

fn csv_row<'a>(out: &mut impl Write, cells: impl IntoIterator<Item = &'a str>) -> io::Result<()> {
    let row: Vec<String> = cells
        .into_iter()
        .map(|s| format!("\"{}\"", s.replace('"', "\"\"")))
        .collect();
    writeln!(out, "{}", row.join(","))
}

/// A file name part without path separators or other characters file systems refuse.
fn safe_name(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "-_.".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.');
    if trimmed.is_empty() {
        "run".into()
    } else {
        trimmed.chars().take(120).collect()
    }
}

// ---- The live connection --------------------------------------------------------------------------

#[derive(Default, Serialize)]
struct Poll {
    /// Why the connection ended ("" while it is up).
    ended: String,
    /// Robot lines since the last poll: [arrival ms, line].
    lines: Vec<(u64, String)>,
    /// DATA lines this laptop dropped because the page fell behind (since the last poll).
    host_dropped: u64,
    csv: String,
    recording: String,
}

/// The robot lines waiting for the page. When it is full the oldest DATA line goes (replies,
/// DESCRIBE, EVENT, TUNE and RUN are never dropped).
#[derive(Default)]
struct LineQueue {
    lines: VecDeque<(u64, String)>,
    dropped: u64,
}

impl LineQueue {
    fn push(&mut self, at: u64, line: String, max: usize) {
        if self.lines.len() >= max {
            if let Some(i) = self.lines.iter().position(|(_, l)| l.starts_with("DATA ")) {
                self.lines.remove(i);
                self.dropped += 1;
            }
        }
        self.lines.push_back((at, line));
    }
    fn take(&mut self) -> (Vec<(u64, String)>, u64) {
        let dropped = std::mem::take(&mut self.dropped);
        (self.lines.drain(..).collect(), dropped)
    }
}

#[derive(Default)]
struct Session {
    generation: u64,
    address: Option<SocketAddr>,
    socket: Option<TcpStream>,
    writer: Option<mpsc::Sender<String>>,
    queue: LineQueue,
    ended: String,
    csv: Option<CsvLog>,
    recorder: Option<(Child, PathBuf)>,
    record_enabled: bool,
    record_port: u16,
    recording: String,
}

impl Session {
    fn stop_video(&mut self) {
        if let Some((mut child, _)) = self.recorder.take() {
            // Matroska can be finalized cleanly by sending FFmpeg its quit command.
            if let Some(mut input) = child.stdin.take() {
                let _ = input.write_all(b"q\n");
            }
            thread::spawn(move || {
                for _ in 0..50 {
                    if matches!(child.try_wait(), Ok(Some(_))) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                let _ = child.kill();
                let _ = child.wait();
            });
        }
        self.recording.clear();
    }

    fn close(&mut self) {
        self.generation += 1;
        if let Some(sock) = self.socket.take() {
            let _ = sock.shutdown(Shutdown::Both);
        }
        self.writer = None;
        self.stop_video();
        self.record_enabled = false;
        if let Some(csv) = self.csv.as_mut() {
            let _ = csv.finish();
        }
        self.csv = None;
        self.address = None;
    }

    fn start_video(&mut self) -> Result<()> {
        self.stop_video();
        let address = self.address.ok_or("Connect to a robot first")?;
        if self.record_port == 0 {
            return Err("The robot advertises no camera recording port".into());
        }
        let Some(csv) = self.csv.as_ref().and_then(|c| c.path()) else {
            self.recording = "Waiting for telemetry".into();
            return Ok(());
        };
        let path = csv.with_extension(format!("{}.mkv", millis()));
        let child = Command::new("ffmpeg")
            .args([
                "-loglevel",
                "error",
                "-rw_timeout",
                "5000000",
                "-i",
                &format!("http://{}:{}", address.ip(), self.record_port),
                "-an",
                "-c:v",
                "copy",
                "-n",
            ])
            .arg(&path)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                format!("Could not start FFmpeg. Install FFmpeg for raw video recording. ({e})")
            })?;
        self.recorder = Some((child, path));
        self.recording = "Waiting for raw video".into();
        Ok(())
    }

    /// A line from the robot: queued for the page and read for the CSV.
    fn received(&mut self, at: u64, line: String) {
        if let Some(csv) = self.csv.as_mut() {
            match csv.line(at, &line) {
                Ok(Some(_)) if self.record_enabled => {
                    // A new CSV (a new run): the video starts again beside it.
                    if let Err(e) = self.start_video() {
                        self.recording = e;
                        self.record_enabled = false;
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    self.recording = format!("CSV log stopped: {e}");
                    self.csv = None;
                }
            }
        }
        self.queue.push(at, line, MAX_QUEUED_LINES);
    }
}

fn socket(addr: SocketAddr) -> Result<TcpStream> {
    let sock = TcpStream::connect_timeout(&addr, Duration::from_secs(3)).map_err(|e| {
        if e.kind() == io::ErrorKind::TimedOut {
            format!("No answer from {addr}")
        } else {
            format!("Could not connect to {addr}: {e}")
        }
    })?;
    sock.set_nodelay(true).map_err(ioerr)?;
    sock.set_write_timeout(Some(Duration::from_secs(3)))
        .map_err(ioerr)?;
    Ok(sock)
}

/// Reads robot lines into the session until the connection ends.
fn read_robot(shared: &Shared, id: u64, sock: TcpStream) -> Result<()> {
    let mut reader = BufReader::with_capacity(1 << 16, sock);
    let mut flushed = millis();
    loop {
        let line = match read_line(&mut reader, MAX_LINE_BYTES) {
            Ok(Some(line)) => line,
            Ok(None) => return Err("The robot closed the connection".into()),
            Err(e) => return Err(e.to_string()),
        };
        let now = millis();
        let mut s = shared.lock().unwrap();
        if s.generation != id {
            return Ok(());
        }
        s.received(now, line);
        if now - flushed > 1000 {
            if let Some(csv) = s.csv.as_mut() {
                csv.flush();
            }
            flushed = now;
        }
    }
}

/// Writes the page's lines to the robot in the order they were sent.
fn write_robot(shared: &Shared, id: u64, mut sock: TcpStream, lines: mpsc::Receiver<String>) {
    for line in lines {
        let result = sock
            .write_all(line.as_bytes())
            .and_then(|_| sock.write_all(b"\n"));
        if let Err(e) = result {
            end(shared, id, format!("Could not send to the robot: {e}"));
            return;
        }
    }
}

fn end(shared: &Shared, id: u64, reason: String) {
    let mut s = shared.lock().unwrap();
    if s.generation == id {
        s.close();
        s.ended = reason;
    }
}

fn runs_dir(app: &tauri::AppHandle) -> Result<PathBuf> {
    let dir = app
        .path()
        .document_dir()
        .map_err(|e| e.to_string())?
        .join("EclipseDashboard")
        .join("Runs");
    fs::create_dir_all(&dir).map_err(ioerr)?;
    Ok(dir)
}

fn robot_address(host: &str, port: u16) -> Result<SocketAddr> {
    let ip: Ipv4Addr = host
        .trim()
        .parse()
        .map_err(|_| "Enter a valid IPv4 address")?;
    if port == 0 {
        return Err("Port must be between 1 and 65535".into());
    }
    Ok(SocketAddr::from((ip, port)))
}

#[tauri::command]
async fn connect(
    host: String,
    port: u16,
    state: State<'_, Shared>,
    app: tauri::AppHandle,
) -> Result<()> {
    let addr = robot_address(&host, port)?;
    let dir = runs_dir(&app)?;
    let shared = state.inner().clone();
    let id = {
        let mut s = shared.lock().unwrap();
        s.close();
        s.ended.clear();
        s.queue = LineQueue::default();
        s.generation
    };
    let sock = tauri::async_runtime::spawn_blocking(move || socket(addr))
        .await
        .map_err(|e| e.to_string())??;
    let (tx, rx) = mpsc::channel();
    {
        let mut s = shared.lock().unwrap();
        if s.generation != id {
            let _ = sock.shutdown(Shutdown::Both);
            return Err("Connection cancelled".into());
        }
        s.address = Some(addr);
        s.socket = Some(sock.try_clone().map_err(ioerr)?);
        s.writer = Some(tx);
        s.csv = Some(CsvLog::new(dir, millis()));
    }
    let reader = sock.try_clone().map_err(ioerr)?;
    let (a, b) = (shared.clone(), shared.clone());
    thread::spawn(move || write_robot(&a, id, sock, rx));
    thread::spawn(move || {
        if let Err(e) = read_robot(&b, id, reader) {
            end(&b, id, e);
        }
    });
    Ok(())
}

/// Sends one line to the robot. Synchronous commands run in order, so lines keep the order they were sent.
#[tauri::command]
fn send_line(line: String, state: State<Shared>) -> Result<()> {
    if line.contains(['\r', '\n']) {
        return Err("A command is one line".into());
    }
    let s = state.lock().unwrap();
    s.writer
        .as_ref()
        .ok_or("Not connected")?
        .send(line)
        .map_err(|_| "Not connected".to_string())
}

#[tauri::command]
fn disconnect(state: State<Shared>) {
    let mut s = state.lock().unwrap();
    s.close();
    s.ended.clear();
    s.queue = LineQueue::default();
}

#[tauri::command]
fn poll(state: State<Shared>) -> Poll {
    let mut s = state.lock().unwrap();
    if let Some((child, path)) = &mut s.recorder {
        if matches!(child.try_wait(), Ok(Some(_))) {
            s.recorder = None;
            s.record_enabled = false;
            s.recording = "Raw stream ended · check camera and retry".into();
        } else if path.metadata().is_ok_and(|m| m.len() > 0) {
            s.recording = "Recording".into();
        }
    }
    let (lines, host_dropped) = s.queue.take();
    Poll {
        ended: s.ended.clone(),
        lines,
        host_dropped,
        csv: s
            .csv
            .as_ref()
            .and_then(|c| c.path())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        recording: s.recording.clone(),
    }
}

#[tauri::command]
fn record(enabled: bool, port: u16, state: State<Shared>) -> Result<()> {
    let mut s = state.lock().unwrap();
    s.record_port = port;
    if enabled {
        s.start_video()?;
    } else {
        s.stop_video();
    }
    s.record_enabled = enabled;
    Ok(())
}

fn open_path(target: &str) -> io::Result<Child> {
    if cfg!(windows) {
        Command::new("explorer").arg(target).spawn()
    } else if cfg!(target_os = "macos") {
        Command::new("open").arg(target).spawn()
    } else {
        Command::new("xdg-open").arg(target).spawn()
    }
}

#[tauri::command]
fn open_runs(app: tauri::AppHandle) -> Result<()> {
    let dir = runs_dir(&app)?;
    open_path(&dir.to_string_lossy()).map_err(ioerr)?;
    Ok(())
}

/// Saves an exported layout (an AdvantageScope layout file) in Documents/EclipseDashboard/Layouts.
#[tauri::command]
fn save_layout(name: String, text: String, app: tauri::AppHandle) -> Result<String> {
    let dir = app
        .path()
        .document_dir()
        .map_err(|e| e.to_string())?
        .join("EclipseDashboard")
        .join("Layouts");
    fs::create_dir_all(&dir).map_err(ioerr)?;
    let path = dir.join(layout_file_name(&name));
    fs::write(&path, text).map_err(ioerr)?;
    Ok(path.to_string_lossy().into_owned())
}

/// "Qual2 TeleOp layout.json" → "Qual2_TeleOp_layout.json": a plain .json name in the layouts folder.
fn layout_file_name(name: &str) -> String {
    let stem = name.strip_suffix(".json").unwrap_or(name);
    format!("{}.json", safe_name(stem))
}

#[tauri::command]
fn open_limelight_web_ui(state: State<Shared>) -> Result<()> {
    let ip = state
        .lock()
        .unwrap()
        .address
        .ok_or("Robot disconnected")?
        .ip();
    // DiagServer's Limelight tunnel uses a fixed port for the web UI.
    let url = format!("http://{ip}:5801/");
    let mut browser = if cfg!(windows) {
        let mut command = Command::new("rundll32.exe");
        command.arg("url.dll,FileProtocolHandler");
        command
    } else if cfg!(target_os = "macos") {
        Command::new("open")
    } else {
        Command::new("xdg-open")
    };
    browser
        .arg(url)
        .spawn()
        .map_err(|e| format!("Could not open the Limelight web UI: {e}"))?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(Shared::default())
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                window.state::<Shared>().lock().unwrap().close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            connect,
            send_line,
            disconnect,
            poll,
            record,
            open_runs,
            save_layout,
            open_limelight_web_ui
        ])
        .run(tauri::generate_context!())
        .expect("desktop runtime");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("eclipse-dashboard-{name}-{}", millis()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn describe(revision: u32, file: Option<&str>, channels: &[&str]) -> String {
        let run = file.map(|f| serde_json::json!({"opMode": "Test", "phase": "INIT", "file": f}));
        let channels: Vec<_> = channels
            .iter()
            .map(|n| serde_json::json!({"name": n, "type": "double", "unit": "", "group": "", "policy": "every loop"}))
            .collect();
        format!(
            "DESCRIBE {}",
            serde_json::json!({"protocol_version": 3, "diaglib": "1.0.0", "revision": revision,
                "max_rate_hz": 100, "run": run, "channels": channels, "tunables": [], "cameras": []})
        )
    }

    #[test]
    fn lines_split_at_lf_without_cr_and_with_invalid_utf8_replaced() {
        let mut r = Cursor::new(b"HOWDY\r\nDATA 1,2\n\xffbad\nlast".to_vec());
        assert_eq!(read_line(&mut r, 100).unwrap().as_deref(), Some("HOWDY"));
        assert_eq!(read_line(&mut r, 100).unwrap().as_deref(), Some("DATA 1,2"));
        assert_eq!(read_line(&mut r, 100).unwrap().as_deref(), Some("\u{fffd}bad"));
        assert_eq!(read_line(&mut r, 100).unwrap().as_deref(), Some("last"));
        assert_eq!(read_line(&mut r, 100).unwrap(), None);
        let mut long = Cursor::new(vec![b'x'; 300]);
        assert!(read_line(&mut BufReader::with_capacity(16, &mut long), 100).is_err());
    }

    #[test]
    fn csv_per_run_and_channel_list_with_the_robot_time() {
        let dir = temp_dir("csv");
        let mut csv = CsvLog::new(dir.clone(), 7);
        assert_eq!(csv.line(1, "DATA 1,2").unwrap(), None, "no DESCRIBE yet");
        csv.line(1, &describe(2, Some("2026_12_20__14_03_11__Qual2_TeleOp.wpilog"), &["/A", "/B"]))
            .unwrap();
        let first = csv.line(100, "DATA 2410000,1.5,x\"y").unwrap().unwrap();
        assert_eq!(
            first.file_name().unwrap(),
            "diag_2026_12_20__14_03_11__Qual2_TeleOp_100_7.csv"
        );
        assert_eq!(csv.line(120, "DATA 2430000,1.0").unwrap(), None, "wrong width: skipped");
        assert_eq!(csv.line(140, "DATA 2450000,2.5,z").unwrap(), None);
        // A new revision with another channel: a new file.
        csv.line(150, &describe(3, Some("2026_12_20__14_03_11__Qual2_TeleOp.wpilog"), &["/A", "/B", "/C"]))
            .unwrap();
        let second = csv.line(160, "DATA 2470000,1,2,3").unwrap().unwrap();
        // Between OpModes (run null): nothing written.
        csv.line(170, &describe(4, None, &[])).unwrap();
        assert_eq!(csv.line(180, "DATA 1,2").unwrap(), None);
        // A protocol-2 DESCRIBE is not read.
        csv.line(190, "DESCRIBE {\"protocol_version\":2,\"fields\":[]}").unwrap();
        csv.finish().unwrap();
        assert_eq!(
            fs::read_to_string(&first).unwrap(),
            "\"host_ts_ms\",\"robot_t_us\",\"/A\",\"/B\"\n\"100\",\"2410000\",\"1.5\",\"x\"\"y\"\n\"140\",\"2450000\",\"2.5\",\"z\"\n"
        );
        assert!(fs::read_to_string(&second).unwrap().ends_with("\"160\",\"2470000\",\"1\",\"2\",\"3\"\n"));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_full_queue_drops_old_data_lines_never_replies() {
        let mut q = LineQueue::default();
        q.push(1, "OK".into(), 3);
        q.push(2, "DATA 1".into(), 3);
        q.push(3, "TUNE /P=1.0".into(), 3);
        q.push(4, "DATA 2".into(), 3);
        q.push(5, "EVENT 1 x".into(), 3);
        let (lines, dropped) = q.take();
        assert_eq!(dropped, 2);
        let lines: Vec<_> = lines.into_iter().map(|(_, l)| l).collect();
        assert_eq!(lines, ["OK", "TUNE /P=1.0", "EVENT 1 x"]);
        assert_eq!(q.take().0.len(), 0);
    }

    #[test]
    fn file_names_are_safe() {
        assert_eq!(safe_name("2026_12_20__Red Alliance"), "2026_12_20__Red_Alliance");
        assert_eq!(safe_name("../.."), "_");
        assert_eq!(safe_name(""), "run");
        assert_eq!(layout_file_name("Qual2 TeleOp layout.json"), "Qual2_TeleOp_layout.json");
        assert_eq!(layout_file_name("../x"), "_x.json");
    }

    #[test]
    fn addresses_are_checked() {
        assert!(robot_address("192.168.43.1", 5599).is_ok());
        assert!(robot_address("robot.local", 5599).is_err());
        assert!(robot_address("192.168.43.1", 0).is_err());
    }

    /// The reader and writer threads over a real socket (skipped where the sandbox refuses to bind).
    #[test]
    fn lines_flow_both_ways_in_order_over_tcp() {
        let Ok(listener) = std::net::TcpListener::bind("127.0.0.1:0") else {
            eprintln!("skipped: cannot bind a socket here");
            return;
        };
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut client, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(client.try_clone().unwrap());
            assert_eq!(read_line(&mut reader, 1000).unwrap().as_deref(), Some("HOWDY"));
            writeln!(client, "{}", describe(2, Some("x.wpilog"), &["/A"])).unwrap();
            assert_eq!(read_line(&mut reader, 1000).unwrap().as_deref(), Some("SUB ALL rate=50"));
            client.write_all(b"OK\r\nDATA 1000,0.25\nDATA 2000,0.75\n").unwrap();
        });
        let dir = temp_dir("tcp");
        let shared = Shared::default();
        let sock = socket(addr).unwrap();
        let (tx, rx) = mpsc::channel();
        {
            let mut s = shared.lock().unwrap();
            s.csv = Some(CsvLog::new(dir.clone(), 1));
        }
        let writer = sock.try_clone().unwrap();
        let w = shared.clone();
        thread::spawn(move || write_robot(&w, 0, writer, rx));
        tx.send("HOWDY".into()).unwrap();
        tx.send("SUB ALL rate=50".into()).unwrap();
        let err = read_robot(&shared, 0, sock).unwrap_err();
        assert!(err.contains("closed"), "{err}");
        server.join().unwrap();
        let mut s = shared.lock().unwrap();
        let (lines, _) = s.queue.take();
        let lines: Vec<_> = lines.into_iter().map(|(_, l)| l).collect();
        assert!(lines[0].starts_with("DESCRIBE "));
        assert_eq!(&lines[1..], ["OK", "DATA 1000,0.25", "DATA 2000,0.75"]);
        let csv = s.csv.as_mut().unwrap();
        csv.finish().unwrap();
        drop(s);
        let file = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
        assert!(fs::read_to_string(file).unwrap().contains("\"2000\",\"0.75\""));
        fs::remove_dir_all(dir).unwrap();
    }
}
