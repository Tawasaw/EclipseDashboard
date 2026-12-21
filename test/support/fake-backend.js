'use strict';
// A stand-in for the desktop backend (web/backend.js) in a plain browser or WKWebView: the page talks to a
// FakeRobot (fake-robot.js, load it first; logs-model.js comes with the page) in the same page, so the live view can be driven and
// photographed without Tauri or a robot. Load both before web/backend.js:
//
//   window.fakeRobot           the robot (attach, phase, event, sync, setReadonly, ...)
//   window.fakeRun(from, to)   moves the demo Auto from time `from` to `to` (seconds), 50 ticks a second
(function () {
  const {FakeRobot, demoLog, demoStep} = window.FakeRobotKit;
  const robot = window.fakeRobot = new FakeRobot({maxRate: 100});
  let session = null, queue = [], ended = '';

  const files = new Map();
  let progress = null;
  const join = (folder, name) => String(folder || '').replace(/[\\/]+$/, '') + '/' + name;
  /** One command on a fresh session: its one reply line. */
  const ask = async line => {
    let reply = null;
    const s = robot.connect({send: l => { if (reply === null) reply = l; }, sendBytes: () => {}, close: () => {}});
    s.receive(line);
    s.close();
    return reply ?? 'ERR io no reply';
  };

  window.fakeRun = (from, to, step = 0.02) => {
    for (let t = from; t <= to + 1e-9; t += step) demoStep(robot, Math.round(t * 1000) / 1000);
  };

  window.FakeBackend = {
    kind: 'fake',
    robot,
    async connect(host, port) {
      if (host === '10.0.0.99') throw Error('No answer from ' + host + ':' + port);
      queue = [];
      ended = '';
      session = robot.connect({
        send: line => queue.push([Date.now(), line]),
        sendBytes: () => {},
        close: () => { ended = 'The robot closed the connection'; },
      });
    },
    async send(line) {
      if (!session) throw Error('Not connected');
      session.receive(line);
    },
    async poll() {
      const lines = queue;
      queue = [];
      return {lines, ended, host_dropped: 0, csv: session ? '/Users/me/Documents/EclipseDashboard/Runs/diag_demo.csv' : '', recording: ''};
    },
    async disconnect() { session?.close(); session = null; },
    async record() { throw Error('No FFmpeg in the fake backend'); },
    async openRuns() {},
    async openLimelight() {},
    // ---- Robot logs: each command on a session of its own, like the app's separate connection ----
    async listLogs(folder) {
      const reply = await ask('LOGS');
      if (!reply.startsWith('LOGLIST ')) throw Error(LogsModel.errorText(reply, 'logs'));
      const size = file => files.has(join(folder, file)) ? files.get(join(folder, file)).length : null;
      return JSON.parse(reply.slice(8)).map(e => ({...e, local: size(e.name), partial: size(LogsModel.partialName(e.name))}));
    },
    async downloadLog(name, folder, partial = false) {
      const d = new LogsModel.LogDownload(name);
      const encoder = new TextEncoder();
      progress = {name, received: 0, size: 0, state: 'running', error: '', path: '', partial};
      const s = robot.connect({send: line => d.feed(encoder.encode(line + '\n')), sendBytes: bytes => d.feed(bytes), close: () => {}});
      s.receive('GETLOG ' + name);
      s.close();
      d.end();
      const path = join(folder, partial ? LogsModel.partialName(name) : name);
      // Arrives over a few polls, so the progress bar can be seen.
      let shown = 0;
      const step = () => {
        if (d.state !== 'done') { progress = {...progress, state: 'failed', error: d.error}; return; }
        shown = Math.min(d.size, shown + Math.max(1, Math.ceil(d.size / 4)));
        progress = {...progress, received: shown, size: d.size};
        if (shown < d.size) return setTimeout(step, window.fakeDownloadMs ?? 200);
        files.set(path, d.bytes());
        progress = {...progress, state: 'done', path};
      };
      setTimeout(step, 0);
    },
    async downloadProgress() { return progress; },
    async cancelDownload() {},
    async deleteLog(name) {
      const reply = await ask('DELLOG ' + name);
      if (reply !== 'OK') throw Error(LogsModel.errorText(reply, 'dellog'));
    },
    async readLog(path) {
      if (!files.has(path)) throw Error('No such file');
      return files.get(path).slice().buffer;
    },
    async defaultLogFolder() { return '/Users/me/Documents/EclipseDashboard/Robot logs'; },
    async pickFolder() { return null; },
    async openFolder() {},
    files,
    /** Ends the connection as the robot would (a reboot). */
    drop(reason = 'The robot closed the connection') { session?.close(); session = null; ended = reason; },
  };
  window.fakeDemo = demoLog;
})();
