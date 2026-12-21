'use strict';
// A fake robot speaking DiagServer protocol 3 (DiagServer docs/protocol.md; the robot side is diaglib's
// live/Session.java), for the tests and for driving the page without a robot. No sockets in FakeRobot itself:
// a connection is an object with send(line) and sendBytes(bytes). serve() (Node only) puts it on TCP.
//
//   const robot = new FakeRobot();
//   robot.attach({opMode: 'Test', channels: [...], tunables: [...]});   // a MatchLog opens (INIT)
//   const {port, close} = await serve(robot);                             // Node: a TCP listener on 127.0.0.1
//   robot.tick(2.5);                                                      // DATA to subscribers at t = 2.5 s
//   robot.phase('RUN'); robot.event('Shot: fired'); robot.detach();
//
// Time is the log's clock in seconds (DATA and EVENT carry microseconds), driven by the caller.
(function (root) {
  const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
  const WHOLE = /^\d{1,9}$/;
  const MAX_LINE = 4096;

  /** Java's Double.toString, closely enough for DATA and TUNE (1.0, 0.012, 1.0E-4, NaN, Infinity). */
  function javaDouble(v) {
    if (Number.isNaN(v)) return 'NaN';
    if (v === Infinity) return 'Infinity';
    if (v === -Infinity) return '-Infinity';
    const a = Math.abs(v);
    if (a !== 0 && (a < 1e-3 || a >= 1e7)) {
      const [m, e] = v.toExponential().split('e');
      return (m.includes('.') ? m : m + '.0') + 'E' + Number(e);
    }
    const s = String(v);
    return s.includes('.') || s.includes('e') ? s : s + '.0';
  }

  function trim(s) { return s.replace(/^[ \t]+|[ \t]+$/g, ''); }

  function textOf(channel, v) {
    if (v === undefined || v === null) return '';
    switch (channel.type) {
      case 'double': return javaDouble(v);
      case 'boolean': return v ? 'true' : 'false';
      case 'int64': return String(Math.trunc(v));
      case 'struct:Pose2d': return [v.x, v.y, v.heading].map(javaDouble).join(';');
      case 'struct:Pose2d[]': return v.map(p => [p.x, p.y, p.heading].map(javaDouble).join(';')).join('|');
      default: return String(v).replace(/,/g, ';').replace(/[\r\n]/g, ' ');
    }
  }

  class FakeRobot {
    /**
     * logs: [{name, bytes (Uint8Array), opMode, started, recording}] in the robot's log folder.
     * maxRate: DESCRIBE's max_rate_hz.
     */
    constructor({logs = [], maxRate = 100, diaglib = '1.0.0-fake', protocol = 3} = {}) {
      this.revision = 1;
      this.maxRate = maxRate;
      this.diaglib = diaglib;
      this.protocol = protocol;
      this.log = null;                  // {run, channels: [{name, type, unit, group, policy, value}], tunables}
      this.readonly = false;
      this.cameras = [];
      this.logs = logs.map(l => ({...l}));
      this.sessions = new Set();
      this.t = 0;
      this.backlog = [];                // the attached log's recent EVENT lines, sent after DESCRIBE on HOWDY
      this.received = [];               // every line from every client, for the tests
    }

    // ---- The robot side -----------------------------------------------------------------------------

    /**
     * A MatchLog opens: run {opMode, alliance, build, started, file, and any other run information: mode,
     * git, tree, program, robot.name, robot.aheadIn...: after file, as strings, like diaglib a922ea6},
     * channels [{name, type, unit, policy, value}],
     * tunables [{name, unit, min, max, value, initial?, kind?}] (each also a double channel, as in diaglib).
     */
    attach({run = {}, channels = [], tunables = []} = {}) {
      const opMode = run.opMode ?? 'Fake OpMode';
      const {opMode: _o, alliance, build, started, file, recordFile: _r, ...rest} = run;
      const more = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
      this.log = {
        run: {opMode, alliance: alliance ?? 'RED', build: build ?? 'fake', phase: 'INIT',
          started: started ?? '2026-12-20T14:03:11.250-0800',
          file: file ?? '2026_12_20__14_03_11__' + opMode.replace(/\W+/g, '_') + '.wpilog', ...more},
        channels: [{name: '/Robot/Phase', type: 'string', unit: '', policy: 'on change', value: 'INIT'},
          ...channels.map(c => ({unit: '', policy: 'every loop', ...c}))],
        tunables: tunables.map(t => ({type: 'double', unit: '', min: null, max: null, kind: 'number', ...t,
          initial: t.initial ?? t.value})),
      };
      for (const t of this.log.tunables)
        this.log.channels.push({name: t.name, type: 'double', unit: t.unit, policy: 'on change', tunable: t});
      this.backlog = [];
      for (const s of this.sessions) s.nextDue = null;     // the log's clock starts again (the robot's own tick is monotonic)
      if (run.recordFile !== false) this.logs.unshift({name: this.log.run.file, bytes: new Uint8Array(0), opMode,
        started: this.log.run.started, recording: true});
      this.describeAll();
    }

    /** The log closes (after STOP): `run` becomes null. The file stops recording. */
    detach() {
      if (!this.log) return;
      const file = this.logs.find(l => l.name === this.log.run.file);
      if (file) file.recording = false;
      this.log = null;
      this.describeAll();
    }

    /** More channels declared (a new revision, as diaglib's batched push). */
    declare(channels) {
      this.log.channels.push(...channels.map(c => ({unit: '', policy: 'every loop', ...c})));
      this.describeAll();
    }

    setReadonly(on) { this.readonly = on; this.describeAll(); }
    setCameras(cameras) { this.cameras = cameras; this.describeAll(); }

    channel(name) { return this.log?.channels.find(c => c.name === name); }
    set(name, value) {
      const c = this.channel(name);
      if (c) { if (c.tunable) c.tunable.value = value; else c.value = value; }
    }

    /** /Robot/Phase changes: RUN to every greeted client, and START/STOP events like MatchLog. */
    phase(name) {
      const c = this.channel('/Robot/Phase');
      if (!c || c.value === name) return;
      c.value = name;
      this.log.run.phase = name;
      const run = JSON.stringify({opMode: this.log.run.opMode, phase: name});
      for (const s of this.sessions) if (s.greeted) s.out.send('RUN ' + run);
      if (name === 'RUN') this.event('START');
      if (name === 'STOP') this.event('STOP: 1000 values, 0 dropped, queue peak 3, 1500 ns per value');
    }

    event(text) {
      const line = 'EVENT ' + Math.round(this.t * 1e6) + ' ' + text.replace(/[\r\n]/g, ' ');
      if (this.log) { this.backlog.push(line); if (this.backlog.length > 50) this.backlog.shift(); }
      for (const s of this.sessions) if (s.greeted) s.out.send(line);
    }

    /** The robot code changes a tunable itself (Tunable.sync()): TUNE to every greeted client. */
    sync(name, value) {
      const t = this.log?.tunables.find(x => x.name === name);
      if (!t) return;
      t.value = value;
      if (t.kind !== 'command') for (const s of this.sessions) if (s.greeted) s.out.send('TUNE ' + name + '=' + javaDouble(value));
    }

    /** Tells one client it missed n lines. */
    dropped(session, n) { session.out.send('DROPPED ' + n); }

    /** The server's tick at log time t (seconds): DATA to every subscriber that is due. */
    tick(t) {
      this.t = t;
      if (!this.log) return;
      for (const s of this.sessions) {
        if (!s.all && !s.names) continue;
        if (s.nextDue !== null && t + 1e-9 < s.nextDue) continue;
        s.nextDue = s.nextDue === null || t - s.nextDue >= s.interval ? t + s.interval : s.nextDue + s.interval;
        s.out.send(this.data(s));
      }
    }

    data(s) {
      const columns = s.all ? this.log.channels : s.names.map(n => this.channel(n));
      return 'DATA ' + Math.round(this.t * 1e6) + columns.map(c => ',' + (c ? textOf(c, c.tunable ? c.tunable.value : c.value) : '')).join('');
    }

    describe() {
      const d = {protocol_version: this.protocol, diaglib: this.diaglib, revision: this.revision, max_rate_hz: this.maxRate,
        run: this.log ? {...this.log.run} : null,
        channels: this.log ? this.log.channels.map(c => ({name: c.name, type: c.type, unit: c.unit,
          group: c.name.split('/').filter(Boolean).length > 1 ? c.name.split('/').filter(Boolean)[0] : '', policy: c.policy})) : [],
        tunables: this.log ? this.log.tunables.map(t => ({name: t.name, type: 'double', unit: t.unit, min: t.min, max: t.max,
          value: t.value, initial: t.initial, kind: t.kind, readonly: this.readonly})) : [],
        cameras: this.cameras};
      if (this.protocol !== 3) return {protocol_version: this.protocol, max_rate_hz: 50, fields: [], graphs: [], controls: [], cameras: []};
      return d;
    }

    describeAll() {
      this.revision++;
      const line = 'DESCRIBE ' + JSON.stringify(this.describe());
      for (const s of this.sessions) if (s.greeted) s.out.send(line);
    }

    // ---- Clients ------------------------------------------------------------------------------------

    /** A client connects: out = {send(line), sendBytes(bytes), close()}. Returns its session. */
    connect(out) {
      const s = {out, greeted: false, all: false, names: null, interval: 0.05, nextDue: null,
        receive: line => this.receive(s, line), close: () => this.sessions.delete(s)};
      this.sessions.add(s);
      return s;
    }

    error(s, code, text) { s.out.send(text ? 'ERR ' + code + ' ' + text : 'ERR ' + code); }

    receive(s, raw) {
      this.received.push(raw);
      if (raw.length > MAX_LINE) return this.error(s, 'invalid', 'line too long');
      const line = trim(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
      if (!line) return;
      const m = line.match(/^(\S+)[ \t]*(.*)$/);
      const command = m[1].toUpperCase(), args = trim(m[2]);
      switch (command) {
        case 'HOWDY':
          s.greeted = true;
          s.out.send('DESCRIBE ' + JSON.stringify(this.describe()));
          // The backlog of the attached log's recent events, with their own times (diaglib, after D2c).
          for (const line of this.backlog) s.out.send(line);
          return;
        case 'SUB': return this.sub(s, args);
        case 'SET': return this.setCommand(s, args);
        case 'LOGS': return s.out.send('LOGLIST ' + JSON.stringify(this.logs.map(l => ({name: l.name, size: l.bytes.length,
          opMode: l.opMode ?? '', started: l.started ?? '', recording: !!l.recording}))));
        case 'GETLOG': {
          const log = this.findLog(s, args);
          if (!log) return;
          const bytes = log.bytes.slice();
          s.out.send('LOGDATA ' + args + ' ' + bytes.length);
          return s.out.sendBytes(bytes);
        }
        case 'DELLOG': {
          const log = this.findLog(s, args);
          if (!log) return;
          if (log.recording) return this.error(s, 'busy', 'still recording: ' + args);
          this.logs.splice(this.logs.indexOf(log), 1);
          return s.out.send('OK');
        }
        case 'PING': return s.out.send(args ? 'PONG ' + args : 'PONG');
        default: return this.error(s, 'unknown', m[1]);
      }
    }

    findLog(s, name) {
      if (!FakeRobot.validName(name)) { this.error(s, 'invalid', 'not a log file name: ' + name); return null; }
      const log = this.logs.find(l => l.name === name);
      if (!log) { this.error(s, 'unknown', 'no such log: ' + name); return null; }
      return log;
    }

    static validName(name) {
      return name.length > 0 && name.length <= 255 && name.endsWith('.wpilog') && !name.startsWith('.') &&
        !/[\/\\:\u0000-\u001f\u007f]/.test(name);
    }

    sub(s, args) {
      if (!args) return this.error(s, 'invalid', 'SUB needs ALL, NONE or a list of channel names');
      const words = args.split(/[ \t]+/);
      let rate = 20, list = args;
      const last = words.at(-1);
      if (/^rate=/i.test(last)) {
        const n = last.slice(5);
        if (!WHOLE.test(n) || Number(n) < 1) return this.error(s, 'invalid', 'rate must be a whole number of lines per second, at least 1: ' + n);
        rate = Number(n);
        list = trim(args.slice(0, args.length - last.length));
        if (!list) return this.error(s, 'invalid', 'SUB needs ALL, NONE or a list of channel names');
      }
      if (words.slice(0, -1).some(w => /^rate=/i.test(w))) return this.error(s, 'invalid', 'rate= must be the last word');
      let names = null, all = false;
      if (/^all$/i.test(list) || list === '*') all = true;
      else if (!/^none$/i.test(list)) {
        names = list.split(',').map(trim);
        if (names.some(n => !n)) return this.error(s, 'invalid', 'empty channel name');
      }
      s.all = all;
      s.names = names;
      s.rate = Math.min(rate, this.maxRate);
      s.interval = 1 / s.rate;
      s.nextDue = null;
      s.out.send('OK');
    }

    setCommand(s, args) {
      const eq = args.indexOf('=');
      if (eq < 0) return this.error(s, 'invalid', 'SET needs name=value');
      const name = trim(args.slice(0, eq)), text = trim(args.slice(eq + 1));
      if (!name) return this.error(s, 'invalid', 'SET needs name=value');
      if (!NUMBER.test(text)) return this.error(s, 'invalid', 'not a number: ' + text);
      const v = Number(text);
      const t = this.log?.tunables.find(x => x.name === name);
      if (!t) return this.error(s, 'unknown', name);
      if (this.readonly) return this.error(s, 'readonly', 'tuning is off');
      if ((t.min !== null && v < t.min) || (t.max !== null && v > t.max))
        return this.error(s, 'range', name + ' must be within [' + javaDouble(t.min ?? -Infinity) + ', ' + javaDouble(t.max ?? Infinity) + ']');
      const was = t.value;
      t.value = v;
      s.out.send('OK');
      if (t.kind === 'command') return;
      for (const c of this.sessions) if (c.greeted) c.out.send('TUNE ' + name + '=' + javaDouble(v));
      this.event('Tune: ' + name + ' = ' + javaDouble(v) + ' (was ' + javaDouble(was) + ')');
    }
  }

  // ---- A demo robot: an Auto that drives a path and shoots (screenshots, trying the page) -------------

  const M = 0.0254;
  const ROUTE = [[0, 56, 8, 90], [4, 56, 60, 90], [6, 60, 84, 135], [10, 60, 84, 135], [14, 24, 36, 180],
    [16, 14, 36, 180], [20, 60, 84, 135], [24, 38, 33, 90]];
  function routeAt(t) {
    if (t <= ROUTE[0][0]) return ROUTE[0].slice(1);
    for (let i = 1; i < ROUTE.length; i++) {
      const [t1, x1, y1, h1] = ROUTE[i], [t0, x0, y0, h0] = ROUTE[i - 1];
      if (t <= t1) {
        const u = (t - t0) / (t1 - t0), s = u * u * (3 - 2 * u);
        return [x0 + (x1 - x0) * s, y0 + (y1 - y0) * s, h0 + (h1 - h0) * s];
      }
    }
    return ROUTE.at(-1).slice(1);
  }
  const pose = ([x, y, h]) => ({x: x * M, y: y * M, heading: h * Math.PI / 180});

  /** Channels and tunables like QUAL2's Auto (meters and radians for poses, the Pedro frame). */
  function demoLog(extra = {}) {
    return {
      run: {opMode: 'Demo Auto', alliance: 'RED', build: 'demo', mode: 'AUTONOMOUS', git: '77833d9ed75d', tree: 'clean',
        program: 'QUAL2', 'robot.name': 'Helios', 'robot.aheadIn': '6.61', 'robot.behindIn': '9.39', 'robot.leftIn': '7.52',
        'robot.rightIn': '6.69', ...extra},
      channels: [
        {name: '/Robot/LoopMs', type: 'double', unit: 'ms', value: 18},
        {name: '/Robot/BatteryV', type: 'double', unit: 'V', policy: 'on change', value: 13.1},
        {name: '/Robot/SdkWarning', type: 'string', unit: '', policy: 'on change', value: ''},
        {name: '/Robot/SdkError', type: 'string', unit: '', policy: 'on change', value: ''},
        {name: '/Odometry/Robot', type: 'struct:Pose2d', unit: 'm', value: pose(routeAt(0))},
        {name: '/Odometry/Trusted', type: 'boolean', unit: '', policy: 'on change', value: true},
        {name: '/Auto/Path', type: 'struct:Pose2d[]', unit: 'm', policy: 'on change', value: ROUTE.map(r => pose(r.slice(1)))},
        {name: '/Auto/Target', type: 'struct:Pose2d', unit: 'm', policy: 'on change', value: pose(ROUTE[1].slice(1))},
        {name: '/Auto/Step', type: 'int64', unit: '', policy: 'on change', value: 0},
        {name: '/Shot/RpmTarget', type: 'double', unit: 'rpm', value: 0},
        {name: '/Shot/RpmActual', type: 'double', unit: 'rpm', value: 0},
        {name: '/Shot/Ready', type: 'boolean', unit: '', policy: 'on change', value: false},
        {name: '/Shot/FeedPhase', type: 'string', unit: '', policy: 'on change', value: 'IDLE'},
      ],
      tunables: [
        {name: '/Shooter/P', unit: '', min: 0, max: 1, value: 0.0120000000000000002},
        {name: '/Shooter/F', unit: '', min: 0, max: 40, value: 12.199996948242188},
        {name: '/Shooter/I', unit: '', min: 0, max: 1, value: 0.0500030517578125},
        {name: '/Lab/Heartbeat', unit: '', min: 0, max: 1e9, value: 0, kind: 'command'},
      ],
    };
  }

  /** Moves the demo robot to time t (seconds since RUN when t ≥ 0): pose, steps, shots. */
  function demoStep(robot, t, startedAt = 2) {
    const s = t - startedAt;
    if (s < 0) { robot.tick(t); return; }
    if (robot.channel('/Robot/Phase')?.value === 'INIT') robot.phase('RUN');
    robot.set('/Odometry/Robot', pose(routeAt(s)));
    const k = Math.max(1, ROUTE.findIndex(([tw]) => tw >= s));
    if (robot.channel('/Auto/Step').value !== k) {
      robot.set('/Auto/Step', k);
      robot.set('/Auto/Target', pose(ROUTE[Math.min(k, ROUTE.length - 1)].slice(1)));
      robot.event('Auto: step ' + k);
    }
    const shooting = (s >= 6 && s < 10) || (s >= 20 && s < 24);
    const rpm = robot.channel('/Shot/RpmActual').value;
    const goal = 4500;
    robot.set('/Shot/RpmTarget', goal);
    robot.set('/Shot/RpmActual', rpm + (goal - rpm) * (1 - Math.exp(-0.02 / 1.13)) - (shooting && s % 1 < 0.2 ? 25 : 0));
    robot.set('/Shot/Ready', shooting && Math.abs(goal - rpm) < 150);
    const feed = !shooting ? 'IDLE' : s % 1 < 0.2 ? 'FEEDING' : 'SPINNING_UP';
    if (robot.channel('/Shot/FeedPhase').value !== feed && feed === 'FEEDING') robot.event('Shot: fired');
    robot.set('/Shot/FeedPhase', feed);
    robot.set('/Robot/LoopMs', 17 + 5 * Math.abs(Math.sin(t * 7.3)));
    robot.set('/Robot/BatteryV', 13.1 - 0.4 * Math.min(1, s / 20));
    robot.tick(t);
  }

  /** Node: puts a robot on TCP (127.0.0.1, an ephemeral port by default). Resolves {port, server, close()}. */
  function serve(robot, {port = 0, host = '127.0.0.1'} = {}) {
    const net = require('node:net');
    const sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket);
      let buffer = '';
      const session = robot.connect({
        send: line => { if (!socket.destroyed) socket.write(line + '\n'); },
        sendBytes: bytes => { if (!socket.destroyed) socket.write(Buffer.from(bytes)); },
        close: () => socket.destroy(),
      });
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          session.receive(line);
        }
      });
      socket.on('close', () => { session.close(); sockets.delete(socket); });
      socket.on('error', () => {});
    });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve({
        port: server.address().port, server,
        close: () => new Promise(done => { for (const s of sockets) s.destroy(); server.close(() => done()); }),
        drop: () => { for (const s of sockets) s.destroy(); },
      }));
    });
  }

  const api = {FakeRobot, serve, javaDouble, demoLog, demoStep, routeAt, ROUTE};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FakeRobotKit = api;
})(typeof self !== 'undefined' ? self : this);
