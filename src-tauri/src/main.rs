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
    download: Option<Download>,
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

// ---- Robot logs: LOGS, GETLOG, DELLOG on a connection of their own (live data keeps flowing) ---------

/// The names GETLOG and DELLOG accept (protocol.md): a plain *.wpilog file name, so it is also safe to join
/// to the download folder.
fn valid_log_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name.ends_with(".wpilog")
        && !name.starts_with('.')
        && !name
            .chars()
            .any(|c| matches!(c, '/' | '\\' | ':') || c.is_control())
}

/// Where a copy of a log still recording is saved: "<stem>.partial.wpilog", so it is never taken for the
/// whole log (the replay says it is partial).
fn partial_name(name: &str) -> String {
    format!("{}.partial.wpilog", name.strip_suffix(".wpilog").unwrap_or(name))
}

/// An ERR reply as a sentence (the same words as web/logs-model.js).
fn err_text(line: &str, op: &str) -> String {
    let rest = line.strip_prefix("ERR ").unwrap_or(line);
    let (code, text) = rest.split_once(' ').unwrap_or((rest, ""));
    match (op, code) {
        (_, "busy") if text.contains("too many clients") => {
            "The robot already has 8 connections: close one and retry".into()
        }
        ("logs", "unknown") => "This robot’s diaglib does not list logs (it needs diaglib 1.0)".into(),
        ("getlog", "unknown") => "The robot has no log of that name (deleted?)".into(),
        ("dellog", "unknown") => "The robot has no log of that name (deleted already?)".into(),
        (_, "invalid") => "Not a log file name the robot accepts".into(),
        ("getlog", "io") => "The robot could not read the file".into(),
        ("dellog", "io") => "The robot could not delete the file".into(),
        ("dellog", "busy") => "Still recording: stop the OpMode first".into(),
        _ if line.starts_with("ERR ") => format!("The robot refused: {}", if text.is_empty() { code } else { text }),
        _ => format!("Unexpected reply from the robot: {}", line.chars().take(80).collect::<String>()),
    }
}

/// The next reply line (OK, ERR, LOGLIST, LOGDATA, PONG), past any push such as DROPPED.
fn reply_line(reader: &mut impl BufRead) -> Result<String> {
    loop {
        let line = read_line(reader, MAX_LINE_BYTES)
            .map_err(ioerr)?
            .ok_or("The robot closed the connection before answering")?;
        let word = line.split(' ').next().unwrap_or("");
        if matches!(word, "OK" | "ERR" | "LOGLIST" | "LOGDATA" | "PONG") {
            return Ok(line);
        }
    }
}

/// Reads GETLOG's reply into `out`: the LOGDATA line, then exactly its size in bytes. `progress(received,
/// size)` returns false to cancel. Fails (and `out` must be thrown away) on anything short of the size.
fn receive_log(
    reader: &mut impl BufRead,
    name: &str,
    out: &mut impl Write,
    mut progress: impl FnMut(u64, u64) -> bool,
) -> Result<u64> {
    let line = reply_line(reader)?;
    if line.starts_with("ERR ") {
        return Err(err_text(&line, "getlog"));
    }
    let header = line
        .strip_prefix("LOGDATA ")
        .and_then(|rest| rest.rsplit_once(' '))
        .ok_or_else(|| err_text(&line, "getlog"))?;
    if header.0 != name {
        return Err(format!("The robot sent another log ({})", header.0));
    }
    let size: u64 = header
        .1
        .parse()
        .map_err(|_| format!("The robot sent a bad size: {line}"))?;
    let mut received = 0u64;
    let mut buf = vec![0u8; 1 << 16];
    if !progress(0, size) {
        return Err("Cancelled".into());
    }
    while received < size {
        let want = buf.len().min((size - received) as usize);
        let n = match reader.read(&mut buf[..want]) {
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("Only {received} of {size} bytes arrived ({e}): not saved")),
        };
        if n == 0 {
            return Err(format!("Only {received} of {size} bytes arrived: not saved"));
        }
        out.write_all(&buf[..n]).map_err(ioerr)?;
        received += n as u64;
        if !progress(received, size) {
            return Err("Cancelled".into());
        }
    }
    Ok(size)
}

/// Downloads log `name` into `folder/file` (the name, or partial_name for a log still recording) through
/// `file.part`: the file appears only when every byte has arrived (a cut download is deleted, never saved).
fn save_log(
    reader: &mut impl BufRead,
    name: &str,
    folder: &Path,
    file: &str,
    progress: impl FnMut(u64, u64) -> bool,
) -> Result<PathBuf> {
    if !valid_log_name(name) || !valid_log_name(file) {
        return Err("Not a log file name".into());
    }
    fs::create_dir_all(folder).map_err(|e| format!("Could not use the folder {}: {e}", folder.display()))?;
    let part = folder.join(format!("{file}.part"));
    let target = folder.join(file);
    let result = (|| {
        let mut file = BufWriter::new(File::create(&part).map_err(ioerr)?);
        receive_log(reader, name, &mut file, progress)?;
        let file = file.into_inner().map_err(|e| e.to_string())?;
        file.sync_all().map_err(ioerr)?;
        drop(file);
        fs::rename(&part, &target).map_err(ioerr)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&part);
        return Err(e);
    }
    Ok(target)
}

fn logs_socket(addr: SocketAddr) -> Result<(TcpStream, BufReader<TcpStream>)> {
    let sock = socket(addr)?;
    sock.set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(ioerr)?;
    let reader = BufReader::with_capacity(1 << 16, sock.try_clone().map_err(ioerr)?);
    Ok((sock, reader))
}

fn live_address(state: &Shared) -> Result<SocketAddr> {
    state
        .lock()
        .unwrap()
        .address
        .ok_or_else(|| "Connect to the robot first".to_string())
}

/// LOGLIST's entries, each with `local`: the size of the copy in `folder` (null when there is none), and
/// `partial`: the size of a partial copy (downloaded while it was recording), or null.
fn with_local_sizes(list: &str, folder: Option<&Path>) -> Result<serde_json::Value> {
    let mut v: serde_json::Value =
        serde_json::from_str(list).map_err(|_| "The robot sent a log list that does not read".to_string())?;
    let entries = v
        .as_array_mut()
        .ok_or("The robot sent a log list that does not read")?;
    for e in entries.iter_mut() {
        let size_of = |file: &dyn Fn(&str) -> String| {
            e["name"]
                .as_str()
                .filter(|n| valid_log_name(n))
                .and_then(|n| folder.map(|f| f.join(file(n))))
                .and_then(|p| p.metadata().ok())
                .map(|m| m.len())
        };
        let local = size_of(&|n| n.to_string());
        let partial = size_of(&|n| partial_name(n));
        e["local"] = local.into();
        e["partial"] = partial.into();
    }
    Ok(v)
}

#[tauri::command]
async fn list_logs(folder: Option<String>, state: State<'_, Shared>) -> Result<serde_json::Value> {
    let addr = live_address(state.inner())?;
    tauri::async_runtime::spawn_blocking(move || {
        let (mut sock, mut reader) = logs_socket(addr)?;
        sock.write_all(b"LOGS\n").map_err(ioerr)?;
        let line = reply_line(&mut reader)?;
        let list = line
            .strip_prefix("LOGLIST ")
            .ok_or_else(|| err_text(&line, "logs"))?;
        with_local_sizes(list, folder.as_deref().map(Path::new))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Default, Clone, Serialize)]
struct Download {
    name: String,
    received: u64,
    size: u64,
    /// running, done, failed
    state: String,
    error: String,
    path: String,
    /// Downloaded while the robot was still recording it (saved as <stem>.partial.wpilog).
    partial: bool,
    #[serde(skip)]
    cancel: bool,
}

#[tauri::command]
fn download_log(name: String, folder: String, partial: bool, state: State<Shared>) -> Result<()> {
    if !valid_log_name(&name) {
        return Err("Not a log file name".into());
    }
    let addr = live_address(state.inner())?;
    let shared = state.inner().clone();
    {
        let mut s = shared.lock().unwrap();
        if s.download.as_ref().is_some_and(|d| d.state == "running") {
            return Err("A download is already running".into());
        }
        s.download = Some(Download {
            name: name.clone(),
            state: "running".into(),
            partial,
            ..Download::default()
        });
    }
    thread::spawn(move || {
        let result = logs_socket(addr).and_then(|(mut sock, mut reader)| {
            writeln!(sock, "GETLOG {name}").map_err(ioerr)?;
            let file = if partial { partial_name(&name) } else { name.clone() };
            save_log(&mut reader, &name, Path::new(&folder), &file, |received, size| {
                let mut s = shared.lock().unwrap();
                match s.download.as_mut() {
                    Some(d) if d.name == name && !d.cancel => {
                        d.received = received;
                        d.size = size;
                        true
                    }
                    _ => false,
                }
            })
        });
        let mut s = shared.lock().unwrap();
        if let Some(d) = s.download.as_mut().filter(|d| d.name == name) {
            match result {
                Ok(path) => {
                    d.state = "done".into();
                    d.path = path.to_string_lossy().into_owned();
                }
                Err(e) => {
                    d.state = "failed".into();
                    d.error = e;
                }
            }
        }
    });
    Ok(())
}

#[tauri::command]
fn download_progress(state: State<Shared>) -> Option<Download> {
    state.lock().unwrap().download.clone()
}

#[tauri::command]
fn cancel_download(state: State<Shared>) {
    if let Some(d) = state.lock().unwrap().download.as_mut() {
        d.cancel = true;
    }
}

#[tauri::command]
async fn delete_log(name: String, state: State<'_, Shared>) -> Result<()> {
    if !valid_log_name(&name) {
        return Err("Not a log file name".into());
    }
    let addr = live_address(state.inner())?;
    tauri::async_runtime::spawn_blocking(move || {
        let (mut sock, mut reader) = logs_socket(addr)?;
        writeln!(sock, "DELLOG {name}").map_err(ioerr)?;
        let line = reply_line(&mut reader)?;
        if line == "OK" || line.starts_with("OK ") {
            Ok(())
        } else {
            Err(err_text(&line, "dellog"))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A downloaded log's bytes for the replay (an ArrayBuffer in the page).
#[tauri::command]
async fn read_log(path: String) -> Result<tauri::ipc::Response> {
    if !path.ends_with(".wpilog") {
        return Err("Not a .wpilog file".into());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || fs::read(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(ioerr)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
fn default_log_folder(app: tauri::AppHandle) -> Result<String> {
    Ok(app
        .path()
        .document_dir()
        .map_err(|e| e.to_string())?
        .join("EclipseDashboard")
        .join("Robot logs")
        .to_string_lossy()
        .into_owned())
}

/// The system's folder picker (no extra plugin): AppleScript on macOS, Windows Forms through PowerShell,
/// zenity on Linux. None when the user cancels.
#[tauri::command]
async fn pick_folder() -> Result<Option<String>> {
    tauri::async_runtime::spawn_blocking(|| {
        let output = if cfg!(target_os = "macos") {
            Command::new("osascript")
                .args(["-e", "POSIX path of (choose folder with prompt \"Folder for robot logs\")"])
                .output()
        } else if cfg!(windows) {
            Command::new("powershell")
                .args(["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; if ($f.ShowDialog() -eq 'OK') { $f.SelectedPath }"])
                .output()
        } else {
            Command::new("zenity")
                .args(["--file-selection", "--directory", "--title=Folder for robot logs"])
                .output()
        }
        .map_err(|e| format!("No folder picker on this computer ({e}): type the folder instead"))?;
        let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Ok(if path.is_empty() { None } else { Some(path) })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn open_folder(path: String) -> Result<()> {
    fs::create_dir_all(&path).map_err(ioerr)?;
    open_path(&path).map_err(ioerr)?;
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
            open_limelight_web_ui,
            list_logs,
            download_log,
            download_progress,
            cancel_download,
            delete_log,
            read_log,
            default_log_folder,
            pick_folder,
            open_folder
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
        // A log still recording: saved under its partial name.
        let rec = "2026_12_20__16_00_00__Qual2_TeleOp.wpilog";
        let path = save_log(&mut getlog(rec, b"WPILOG", 6), rec, &dir, &partial_name(rec), |_, _| true).unwrap();
        assert_eq!(path.file_name().unwrap(), "2026_12_20__16_00_00__Qual2_TeleOp.partial.wpilog");
        assert!(!dir.join(rec).exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 3);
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

    fn getlog(name: &str, body: &[u8], size: usize) -> Cursor<Vec<u8>> {
        let mut v = format!("DROPPED 3\nLOGDATA {name} {size}\n").into_bytes();
        v.extend_from_slice(body);
        Cursor::new(v)
    }

    #[test]
    fn getlog_saves_exactly_size_bytes_and_never_a_partial_file() {
        let dir = temp_dir("getlog");
        let name = "2026_12_20__14_03_11__Qual2_TeleOp.wpilog";
        let body: Vec<u8> = (0..200_000u32).map(|i| (i * 7 % 251) as u8).collect();
        // Exact: the size given, with more bytes after it left unread (line framing resumes).
        let mut wire = getlog(name, &body, body.len());
        wire.get_mut().extend_from_slice(b"OK\n");
        let mut seen = vec![];
        let path = save_log(&mut wire, name, &dir, name, |r, s| { seen.push((r, s)); true }).unwrap();
        assert_eq!(fs::read(&path).unwrap(), body);
        assert_eq!(seen.first(), Some(&(0, 200_000)));
        assert_eq!(seen.last(), Some(&(200_000, 200_000)));
        assert_eq!(read_line(&mut wire, 100).unwrap().as_deref(), Some("OK"));
        // Cut short: an error, and neither the file nor the .part is left.
        let other = "2026_12_20__15_00_00__Qual2_Auto.wpilog";
        let err = save_log(&mut getlog(other, &body[..1000], body.len()), other, &dir, other, |_, _| true).unwrap_err();
        assert_eq!(err, "Only 1000 of 200000 bytes arrived: not saved");
        assert!(!dir.join(other).exists() && !dir.join(format!("{other}.part")).exists());
        // A cancel is the same.
        let err = save_log(&mut getlog(other, &body, body.len()), other, &dir, other, |r, _| r < 65_536).unwrap_err();
        assert_eq!(err, "Cancelled");
        assert!(!dir.join(other).exists());
        // An empty log is a whole file.
        let empty = "empty.wpilog";
        assert_eq!(fs::read(save_log(&mut getlog(empty, b"", 0), empty, &dir, empty, |_, _| true).unwrap()).unwrap(), b"");
        // ERR replies, another name, bad names.
        let mut refused = Cursor::new(b"ERR unknown no such log: x.wpilog\n".to_vec());
        assert_eq!(save_log(&mut refused, "x.wpilog", &dir, "x.wpilog", |_, _| true).unwrap_err(), "The robot has no log of that name (deleted?)");
        assert!(save_log(&mut getlog("y.wpilog", b"ab", 2), "x.wpilog", &dir, "x.wpilog", |_, _| true).unwrap_err().contains("another log"));
        assert!(save_log(&mut getlog("a", b"", 0), "../x.wpilog", &dir, "../x.wpilog", |_, _| true).is_err());
        // A log still recording: saved under its partial name.
        let rec = "2026_12_20__16_00_00__Qual2_TeleOp.wpilog";
        let path = save_log(&mut getlog(rec, b"WPILOG", 6), rec, &dir, &partial_name(rec), |_, _| true).unwrap();
        assert_eq!(path.file_name().unwrap(), "2026_12_20__16_00_00__Qual2_TeleOp.partial.wpilog");
        assert!(!dir.join(rec).exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 3);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn log_names_replies_and_local_copies() {
        assert!(valid_log_name("2026_12_20__14_03_11__Qual2_TeleOp.wpilog"));
        for bad in ["", "x.WPILOG", ".hidden.wpilog", "../x.wpilog", "/sdcard/x.wpilog", "a\\b.wpilog", "c:x.wpilog", "a\nb.wpilog"] {
            assert!(!valid_log_name(bad), "{bad}");
        }
        assert_eq!(err_text("ERR busy still recording: x.wpilog", "dellog"), "Still recording: stop the OpMode first");
        assert_eq!(err_text("ERR busy too many clients", "logs"), "The robot already has 8 connections: close one and retry");
        assert_eq!(err_text("ERR unknown LOGS", "logs"), "This robot’s diaglib does not list logs (it needs diaglib 1.0)");
        assert_eq!(err_text("ERR io could not delete x", "dellog"), "The robot could not delete the file");
        assert_eq!(err_text("ERR weird thing", "dellog"), "The robot refused: thing");
        let dir = temp_dir("local");
        fs::write(dir.join("a.wpilog"), b"abc").unwrap();
        fs::write(dir.join("b.partial.wpilog"), b"x").unwrap();
        let v = with_local_sizes(r#"[{"name":"a.wpilog","size":5},{"name":"b.wpilog","size":1},{"name":"../c.wpilog"}]"#, Some(&dir)).unwrap();
        assert_eq!(v[0]["local"], 3);
        assert!(v[0]["partial"].is_null());
        assert!(v[1]["local"].is_null() && v[2]["local"].is_null());
        assert_eq!(v[1]["partial"], 1);
        assert!(with_local_sizes("nope", None).is_err());
        let mut r = Cursor::new(b"DROPPED 2\nLOGLIST []\n".to_vec());
        assert_eq!(reply_line(&mut r).unwrap(), "LOGLIST []");
        fs::remove_dir_all(dir).unwrap();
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
