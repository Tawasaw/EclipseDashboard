'use strict';
// The desktop backend (src-tauri/src/main.rs) behind one object, so the page can also run on a stand-in
// (test/support/fake-backend.js sets window.FakeBackend before this file loads, for screenshots without Tauri).
//
//   connect(host, port)       opens the live connection (TCP); lines then come from poll()
//   send(line)                writes one line to the robot, in order
//   poll()                    {status, ended, lines: [[hostMs, line], ...], csv, recording}
//   disconnect()
//   record(enabled, port), openRuns(), openLimelight()
//   saveLayout(name, text) → the path written (Documents/EclipseDashboard/Layouts)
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
    record: (enabled, port) => invoke('record', {enabled, port: port ?? 0}),
    openRuns: () => invoke('open_runs'),
    openLimelight: () => invoke('open_limelight_web_ui'),
    saveLayout: (name, text) => invoke('save_layout', {name, text}),
  };
})();
