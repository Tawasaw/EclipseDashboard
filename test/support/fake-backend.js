'use strict';
// A stand-in for the desktop backend (web/backend.js) in a plain browser or WKWebView: the page talks to a
// FakeRobot (fake-robot.js, load it first) in the same page, so the live view can be driven and
// photographed without Tauri or a robot. Load both before web/backend.js:
//
//   window.fakeRobot           the robot (attach, phase, event, sync, setReadonly, ...)
//   window.fakeRun(from, to)   moves the demo Auto from time `from` to `to` (seconds), 50 ticks a second
(function () {
  const {FakeRobot, demoLog, demoStep} = window.FakeRobotKit;
  const robot = window.fakeRobot = new FakeRobot({maxRate: 100});
  let session = null, queue = [], ended = '';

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
    /** Ends the connection as the robot would (a reboot). */
    drop(reason = 'The robot closed the connection') { session?.close(); session = null; ended = reason; },
  };
  window.fakeDemo = demoLog;
})();
