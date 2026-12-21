'use strict';
// The desktop backend (src-tauri/src/main.rs) behind one object, so the page can also run on a stand-in
// (test/support/fake-backend.js sets window.FakeBackend before this file loads, for screenshots without Tauri).
//
//   connect(host, port)       opens the live connection (TCP); lines then come from poll()
//   send(line)                writes one line to the robot, in order
//   poll()                    {ended, lines: [[hostMs, line], ...], host_dropped, recording}
//   disconnect()
//   record(enabled, port, name) (Limelight raw video into Documents/EclipseDashboard/Videos), openVideos(), openLimelight()
//   saveLayout(name, text) → the path written (Documents/EclipseDashboard/Layouts)
//   listLogs(folder) → LOGLIST entries + local (size of the copy in folder, or null)
//   downloadLog(name, folder, partial) (partial: still recording, saved as <stem>.partial.wpilog),
//   downloadProgress() → {name, received, size, state, error, path, partial}, cancelDownload()
//   deleteLog(name), readLog(path) → ArrayBuffer, defaultLogFolder(), pickFolder() → path or null, openFolder(path)
//   pickFiles(kind) → paths or null (macOS only, else undefined: kind 'wpilog' or 'json'), readLayout(path) → text
window.Backend = (() => {
  if (window.FakeBackend) return window.FakeBackend;
  const tauri = window.__TAURI__?.core;
  if (!tauri) return null;
  const invoke = (command, args) => tauri.invoke(command, args);
  return {
    kind: 'tauri',
    connect: (host, port) => invoke('connect', {host, port}),
    send: line => invoke('send_line', {line}),
    poll: () => invoke('poll'),
    disconnect: () => invoke('disconnect'),
    record: (enabled, port, name) => invoke('record', {enabled, port: port ?? 0, name: name ?? ''}),
    openVideos: () => invoke('open_videos'),
    openLimelight: () => invoke('open_limelight_web_ui'),
    saveLayout: (name, text) => invoke('save_layout', {name, text}),
    listLogs: folder => invoke('list_logs', {folder}),
    downloadLog: (name, folder, partial = false) => invoke('download_log', {name, folder, partial}),
    downloadProgress: () => invoke('download_progress'),
    cancelDownload: () => invoke('cancel_download'),
    deleteLog: name => invoke('delete_log', {name}),
    readLog: path => invoke('read_log', {path}),
    defaultLogFolder: () => invoke('default_log_folder'),
    pickFolder: () => invoke('pick_folder'),
    openFolder: path => invoke('open_folder', {path}),
    // macOS: AppleScript's picker instead of WebKit's (wry aborts the app when AppKit gives it no panel).
    pickFiles: /Mac/.test(navigator.userAgent) ? kind => invoke('pick_files', {kind}) : undefined,
    readLayout: path => invoke('read_layout', {path}),
  };
})();
