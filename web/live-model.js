'use strict';
// The live link to a robot running diaglib's LiveServer, protocol 3 (DiagServer docs/protocol.md), without
// the DOM or the transport: lines in (receive), lines out (the `send` function it is given). The desktop
// app's transport is the Rust side (src-tauri/src/main.rs); the tests use a TCP socket and a fake robot
// (test/support/fake-robot.js). What it keeps looks like a parsed WPILOG (web/wpilog.js) so the replay's
// charts, field and events show live data the same way:
//
//   const client = new LiveModel.LiveClient({send: line => socket.write(line + '\n')});
//   client.start();                              // HOWDY; SUB ALL after the first DESCRIBE
//   client.receive(line, hostMs);                // every line from the robot
//   client.run.channel('/Shot/RpmTarget')        // {name, type, unit, times: [s], values: [...]}
//   await client.set('/Shooter/P', 0.012)        // {ok: true} or {ok: false, code: 'range', text}
//
// Times are seconds since the robot's log opened (DATA and EVENT carry microseconds on the WPILOG clock),
// so a live trace and the downloaded log line up.
(function (root) {
  const RM = typeof module === 'object' && module.exports ? require('./replay-model.js') : root.ReplayModel;
  const PROTOCOL_VERSION = 3;
  const DEFAULT_RATE_HZ = 50;
  const BUFFER_SECONDS = 600;        // per run: ten minutes is a whole match with INIT and STOP to spare
  const KEPT_RUNS = 4;               // runs kept for a frozen view and reconnects
  const SDK_WARNING = '/Robot/SdkWarning', SDK_ERROR = '/Robot/SdkError';
  const BATTERY = '/Robot/BatteryV', LOOP = '/Robot/LoopMs', PHASE = '/Robot/Phase';
  // The battery for the status bar: /Robot/BatteryV, else (it has no value yet in INIT) the Control Hub's
  // input voltage, else the shooter's supply.
  const BATTERY_CHANNELS = [BATTERY, '/Power/ControlHubV', '/Shooter/SupplyV'];

  /** {value, name}: the latest battery voltage of a run from the first of BATTERY_CHANNELS with a number. */
  function batteryOf(run) {
    for (const name of BATTERY_CHANNELS) {
      const v = run?.channel(name)?.last;
      if (typeof v === 'number' && Number.isFinite(v)) return {value: v, name};
    }
    return {value: undefined, name: ''};
  }

  function indexAt(times, t) {
    let lo = 0, hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= t) lo = mid + 1; else hi = mid;
    }
    return lo - 1;
  }

  /** "x;y;heading" (meters, radians) as {x, y, heading}; NaN parts when it does not read. */
  function parsePose(text) {
    const [x, y, heading] = String(text).split(';').map(s => s.trim() === '' ? NaN : Number(s));
    return {x: x ?? NaN, y: y ?? NaN, heading: heading ?? NaN};
  }

  /** "x;y;h|x;y;h|..." as [{x, y, heading}, ...]. */
  function parsePoses(text) {
    return text === '' ? [] : String(text).split('|').map(parsePose);
  }

  /** One DATA field as a value of the channel's WPILOG type; undefined when empty (no value yet). */
  function parseValue(type, text) {
    if (text === '' || text === undefined) return undefined;
    switch (type) {
      case 'double': case 'float': return Number(text);
      case 'int64': {
        const n = Number(text);
        if (Number.isSafeInteger(n)) return n;
        try { return BigInt(text); } catch { return n; }
      }
      case 'boolean': return text === 'true';
      case 'struct:Pose2d': return parsePose(text);
      case 'struct:Pose2d[]': return parsePoses(text);
      default: return text;          // string, and anything newer as its text
    }
  }

  /** A live channel: the same shape as a WPILOG channel (web/wpilog.js), filled from DATA. */
  class LiveChannel {
    constructor(spec) {
      this.name = spec.name;
      this.type = spec.type;
      this.unit = typeof spec.unit === 'string' ? spec.unit : '';
      this.group = typeof spec.group === 'string' ? spec.group : RM.groupOf(spec.name);
      this.policy = typeof spec.policy === 'string' ? spec.policy : '';
      this.meta = {unit: this.unit, policy: this.policy};
      // diaglib's optional display hint: show exactly this many decimals (RM.formatReading).
      if (Number.isInteger(spec.decimals)) this.meta.decimals = spec.decimals;
      this.metadata = JSON.stringify(this.meta);
      this.start = null;
      this.finish = null;
      this.times = [];
      this.values = [];
    }
    indexAt(t) { return indexAt(this.times, t); }
    valueAt(t) {
      const i = this.indexAt(t);
      return i < 0 ? undefined : this.values[i];
    }
    get last() { return this.values.at(-1); }
  }

  /**
   * One robot log seen live (one OpMode from INIT to STOP), keyed by its file name: what DESCRIBE's `run`
   * says, the channels with their buffered samples, the events and the phase changes. Shaped like a parsed
   * WPILOG: channels, channel(name), start, end, info.
   */
  class LiveRun {
    constructor(run, bufferSeconds = BUFFER_SECONDS) {
      this.file = run.file || '';
      this.info = {...run};
      this.metadata = {};
      this.header = '';
      this.truncated = false;
      this.skipped = 0;           // DATA lines that did not match the columns
      this.records = 0;           // DATA lines taken
      this.channels = new Map();
      this.columns = [];
      this.events = [];
      this.eventKeys = new Set();
      this.phaseChanges = [];     // [{name, t}] from RUN (t: the latest sample time when it came)
      this.start = Infinity;
      this.end = 0;
      this.closed = false;
      this.bufferSeconds = bufferSeconds;
      this.trimmed = false;
    }
    get opMode() { return this.info.opMode || ''; }
    channel(name) { return this.channels.get(name); }
    get bytes() { return 0; }

    /** DESCRIBE's channel list: the SUB ALL column order from now on. Buffers of kept channels stay. */
    describe(specs, run) {
      if (run) this.info = {...this.info, ...run};
      this.columns = specs.map(spec => {
        let channel = this.channels.get(spec.name);
        if (!channel || channel.type !== spec.type) {
          channel = new LiveChannel(spec);
          this.channels.set(spec.name, channel);
        } else if (typeof spec.unit === 'string' && spec.unit !== channel.unit) {
          channel.unit = channel.meta.unit = spec.unit;
        }
        return channel;
      });
      if (!this.phaseChanges.length && run?.phase) this.phaseChanges.push({name: run.phase, t: null});
    }

    /** One DATA line's fields (the time first); false when it does not match the columns. */
    data(fields) {
      if (fields.length !== this.columns.length + 1) { this.skipped++; return false; }
      const us = Number(fields[0]);
      if (!Number.isFinite(us)) { this.skipped++; return false; }
      const t = us / 1e6;
      if (t < this.end) { this.skipped++; return false; }      // out of order: never from one server
      for (let i = 0; i < this.columns.length; i++) {
        const value = parseValue(this.columns[i].type, fields[i + 1]);
        if (value === undefined) continue;
        const c = this.columns[i];
        if (c.start === null) c.start = t;
        c.times.push(t);
        c.values.push(value);
      }
      if (t < this.start) this.start = t;
      this.end = t;
      this.records++;
      for (const change of this.phaseChanges) if (change.t === null) change.t = t;
      if (t - this.start > this.bufferSeconds * 1.1) this.trim(t - this.bufferSeconds);
      return true;
    }

    /** Drops samples older than `from` (seconds), so a long session keeps bufferSeconds of data. */
    trim(from) {
      for (const c of this.channels.values()) {
        const n = indexAt(c.times, from - 1e-9) + 1;
        if (n > 0) { c.times.splice(0, n); c.values.splice(0, n); }
      }
      this.start = from;
      this.trimmed = true;
    }

    /**
     * An EVENT, in time order; null when the run already has it. diaglib sends a backlog of recent events right
     * after DESCRIBE on connect (with their own times), so a reconnect repeats some: the same time (µs) and
     * text is the same event.
     */
    event(t, text) {
      const key = Math.round(t * 1e6) + ' ' + text;
      if (this.eventKeys.has(key)) return null;
      this.eventKeys.add(key);
      const e = RM.eventOf(t, text);
      let i = this.events.length;
      while (i > 0 && this.events[i - 1].t > t) i--;
      this.events.splice(i, 0, e);
      return e;
    }

    phaseChange(name) {
      const last = this.phaseChanges.at(-1);
      if (last && last.name === name) return;
      this.phaseChanges.push({name, t: this.records ? this.end : null});
    }

    /** The current phase: the latest RUN, else DESCRIBE's run.phase. */
    get phase() { return this.phaseChanges.at(-1)?.name ?? this.info.phase ?? ''; }

    /**
     * [{name, from, to}] for the timeline and the chart markers: from /Robot/Phase's samples when the run has
     * them (exact times), else from the RUN messages (the time of the latest sample when each came).
     */
    phases() {
      const c = this.channels.get(PHASE), out = [];
      const add = (name, t) => {
        const last = out.at(-1);
        if (last && last.name === name) return;
        if (last) last.to = t;
        out.push({name, from: t, to: this.end});
      };
      if (c && c.values.length) {
        for (let i = 0; i < c.values.length; i++) add(String(c.values[i]), c.times[i]);
        // A RUN that came after the last sample (STOP, then no more DATA).
        const last = this.phaseChanges.at(-1);
        if (last && out.length && last.name !== out.at(-1).name && last.t !== null && last.t >= out.at(-1).from) add(last.name, last.t);
      } else {
        for (const p of this.phaseChanges) if (p.t !== null) add(p.name, p.t);
      }
      if (out.length) out.at(-1).to = Math.max(out.at(-1).from, this.end);
      return out;
    }

    /** Enabled time: /DriverStation/* when the run has them, else from the phases (as MatchLog writes it). */
    enabled() {
      if (this.channels.get('/DriverStation/Enabled')?.values.length) return RM.enabledIntervals(this);
      return RM.enabledFromPhases(this.phases(), this.end, RM.autonomousOf(this.info));
    }
  }

  /** The runs seen on this computer during a session, kept across reconnects (same file, same run). */
  class LiveStore {
    constructor(kept = KEPT_RUNS) {
      this.runs = new Map();
      this.kept = kept;
    }
    open(run) {
      let r = this.runs.get(run.file);
      if (r) {
        this.runs.delete(run.file);       // most recent last
        r.closed = false;
      } else r = new LiveRun(run);
      this.runs.set(run.file, r);
      while (this.runs.size > this.kept) this.runs.delete(this.runs.keys().next().value);
      return r;
    }
  }

  const ERROR_TEXT = {
    unknown: 'The robot has no tunable of that name now (the OpMode changed?)',
    invalid: 'The robot did not accept that number',
    range: 'Outside the allowed range',
    readonly: 'Tuning is off on the robot',
    busy: 'The robot is busy',
    io: 'The robot could not read or write the file',
  };

  /** A tunable from DESCRIBE: {name, type, unit, min, max, value, initial, kind, readonly}. */
  function tunableOf(t) {
    const num = v => typeof v === 'number' ? v : v === null ? null : Number(v);
    return {
      name: String(t.name), type: t.type || 'double', unit: typeof t.unit === 'string' ? t.unit : '',
      min: t.min === null || t.min === undefined ? -Infinity : num(t.min),
      max: t.max === null || t.max === undefined ? Infinity : num(t.max),
      value: t.value === null || t.value === undefined ? NaN : num(t.value),
      initial: t.initial === undefined || t.initial === null ? null : num(t.initial),
      kind: t.kind === 'command' ? 'command' : 'number',
      decimals: Number.isInteger(t.decimals) ? t.decimals : null,
      readonly: t.readonly === true,
    };
  }

  /**
   * The client side of one connection. `send(line)` writes a line (without the LF) to the robot.
   * Replies are matched to the commands in the order they were sent (protocol 3: exactly one reply per line,
   * in order); DESCRIBE is state, never a counted reply.
   */
  class LiveClient {
    constructor({send, now = () => Date.now(), rate = DEFAULT_RATE_HZ, store = new LiveStore()} = {}) {
      this.sendLine = send;
      this.now = now;
      this.rate = rate;
      this.store = store;
      this.state = 'idle';           // idle → connecting → live; or old (protocol 2), failed, closed
      this.problem = '';             // why the state is old, failed or closed
      this.description = null;
      this.revision = 0;
      this.maxRate = 0;
      this.requestedRate = 0;
      this.run = null;               // the attached log (LiveRun) or null between OpModes
      this.tunables = new Map();
      this.cameras = [];
      this.dropped = 0;              // DATA/EVENT lines the robot dropped for this client (DROPPED n)
      this.rtt = null;               // ms, the latest PING round trip
      this.pending = [];             // [{command, resolve}] waiting for OK, ERR, LOGLIST, LOGDATA or PONG
      this.lastData = 0;             // host ms of the latest DATA
      this.unknownLines = 0;
      this.listeners = new Map();
    }

    on(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, []);
      this.listeners.get(name).push(fn);
      return this;
    }
    emit(name, ...args) {
      for (const fn of this.listeners.get(name) ?? []) fn(...args);
    }

    start() {
      this.state = 'connecting';
      this.sendLine('HOWDY');
    }

    /** Sends a command and resolves with its reply: {ok, code, text, line}. */
    command(line) {
      if (this.state === 'closed' || this.state === 'failed' || this.state === 'old')
        return Promise.resolve({ok: false, code: 'closed', text: 'Not connected', line: ''});
      return new Promise(resolve => {
        this.pending.push({command: line, resolve});
        try { this.sendLine(line); }
        catch (e) {
          this.pending.pop();
          resolve({ok: false, code: 'closed', text: String(e?.message ?? e), line: ''});
        }
      });
    }

    /** SET name=value: {ok: true} or {ok: false, code, text}; a read-only reply greys every editor. */
    async set(name, value) {
      if (/[\r\n=]/.test(name)) return {ok: false, code: 'invalid', text: 'Not a tunable name'};
      if (typeof value !== 'number' || !Number.isFinite(value)) return {ok: false, code: 'invalid', text: 'Enter a number'};
      const t = this.tunables.get(name);
      if (t && (value < t.min || value > t.max)) return {ok: false, code: 'range', text: rangeText(t)};
      const reply = await this.command('SET ' + name + '=' + numberText(value));
      if (!reply.ok && reply.code === 'readonly') {
        for (const tunable of this.tunables.values()) tunable.readonly = true;
        this.emit('tunables');
      }
      if (!reply.ok && !reply.text) reply.text = ERROR_TEXT[reply.code] ?? reply.line;
      if (t && reply.ok && t.kind === 'command') t.value = value;     // commands get no TUNE back
      return reply;
    }

    /** PING with the send time; the PONG's arrival gives the round trip (rtt, ms). */
    ping() {
      if (this.state !== 'live') return;
      const sent = this.now();
      this.command('PING ' + sent).then(reply => {
        if (reply.ok && reply.at !== undefined && Number(reply.text) === sent) {
          this.rtt = reply.at - sent;
          this.emit('rtt', this.rtt);
        }
      });
    }

    /** The connection ended: every waiting command gets {ok: false, code: 'closed'}. */
    close(reason = 'Disconnected') {
      if (this.state !== 'old' && this.state !== 'failed') this.state = 'closed';
      if (!this.problem) this.problem = reason;
      const waiting = this.pending.splice(0);
      for (const p of waiting) p.resolve({ok: false, code: 'closed', text: reason, line: ''});
      this.emit('state', this.state);
    }

    fail(state, problem) {
      this.state = state;
      this.problem = problem;
      const waiting = this.pending.splice(0);
      for (const p of waiting) p.resolve({ok: false, code: 'closed', text: problem, line: ''});
      this.emit('state', state);
    }

    reply(result) {
      const p = this.pending.shift();
      if (p) p.resolve(result);
      else this.unknownLines++;
    }

    /** One line from the robot (without the LF), `at` its arrival time in host ms. */
    receive(line, at = this.now()) {
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const space = line.indexOf(' ');
      const word = space < 0 ? line : line.slice(0, space);
      const rest = space < 0 ? '' : line.slice(space + 1);
      switch (word) {
        case 'DATA': return this.onData(rest, at);
        case 'DESCRIBE': return this.onDescribe(rest);
        case 'EVENT': return this.onEvent(rest);
        case 'TUNE': return this.onTune(rest);
        case 'RUN': return this.onRun(rest);
        case 'DROPPED': {
          const n = Number(rest);
          if (Number.isFinite(n) && n > 0) { this.dropped += n; this.emit('dropped', this.dropped); }
          return;
        }
        case 'OK': return this.reply({ok: true, code: '', text: rest, line, at});
        case 'PONG': return this.reply({ok: true, code: '', text: rest, line, at});
        case 'LOGLIST': case 'LOGDATA': return this.reply({ok: true, code: '', text: rest, line, at});
        case 'ERR': {
          const sp = rest.indexOf(' ');
          const code = sp < 0 ? rest : rest.slice(0, sp), text = sp < 0 ? '' : rest.slice(sp + 1);
          if (this.state === 'connecting' && !this.pending.length) {
            // The reply to HOWDY: an old server (protocol 1 has no HOWDY) or a full robot.
            if (code === 'busy') return this.fail('failed', 'The robot already has 8 dashboards connected: close one and reconnect.');
            return this.fail('old', OLD_ROBOT + ' (it does not know HOWDY).');
          }
          if (code === 'busy' && !this.pending.length) return this.fail('failed', 'The robot already has 8 dashboards connected: close one and reconnect.');
          return this.reply({ok: false, code, text, line, at});
        }
        default:
          this.unknownLines++;
      }
    }

    onDescribe(json) {
      let d;
      try { d = JSON.parse(json); } catch { this.unknownLines++; return; }
      if (!d || typeof d !== 'object') return;
      if (d.protocol_version !== PROTOCOL_VERSION) {
        const version = d.protocol_version;
        return this.fail('old', version === 2 || version === 1
          ? OLD_ROBOT + ' (protocol ' + version + ', the YAML DiagServer).'
          : 'This robot speaks DiagServer protocol ' + version + '; this EclipseDashboard speaks protocol 3. Update the app or the robot.');
      }
      const revision = Number(d.revision) || 0;
      if (this.description && revision <= this.revision) return;       // revisions only go up
      const first = !this.description;
      this.description = d;
      this.revision = revision;
      this.maxRate = Number(d.max_rate_hz) || 100;
      const run = d.run && typeof d.run === 'object' ? d.run : null;
      const was = this.run;
      if (!run) {
        if (was) was.closed = true;
        this.run = null;
      } else {
        if (was && was.file !== run.file) was.closed = true;
        this.run = was && was.file === run.file ? was : this.store.open(run);
        const channels = Array.isArray(d.channels) ? d.channels.filter(c => c && typeof c.name === 'string') : [];
        this.run.describe(channels, run);
      }
      this.tunables = new Map((Array.isArray(d.tunables) ? d.tunables : [])
        .filter(t => t && typeof t.name === 'string').map(t => [t.name, tunableOf(t)]));
      this.cameras = Array.isArray(d.cameras) ? d.cameras.filter(c => c && typeof c === 'object') : [];
      if (first) {
        this.state = 'live';
        this.requestedRate = Math.max(1, Math.min(this.rate, this.maxRate));
        this.command('SUB ALL rate=' + this.requestedRate).then(reply => {
          if (!reply.ok && reply.code !== 'closed') this.emit('notice', 'The robot refused the subscription: ' + reply.line);
        });
        this.emit('state', this.state);
      }
      this.emit('describe', {first, newRun: this.run !== was, run: this.run, previous: was});
    }

    onData(rest, at) {
      if (!this.run) return;
      if (this.run.data(rest.split(','))) this.lastData = at;
    }

    onEvent(rest) {
      const sp = rest.indexOf(' ');
      const us = Number(sp < 0 ? rest : rest.slice(0, sp)), text = sp < 0 ? '' : rest.slice(sp + 1);
      if (!this.run || !Number.isFinite(us)) return;
      const e = this.run.event(us / 1e6, text);
      if (e) this.emit('event', e);
    }

    onTune(rest) {
      const eq = rest.indexOf('=');
      if (eq < 0) return;
      const t = this.tunables.get(rest.slice(0, eq));
      if (!t) return;
      t.value = Number(rest.slice(eq + 1));
      this.emit('tune', t);
    }

    onRun(json) {
      let r;
      try { r = JSON.parse(json); } catch { return; }
      if (!r || typeof r.phase !== 'string') return;
      this.run?.phaseChange(r.phase);
      this.emit('run', {opMode: String(r.opMode ?? this.run?.opMode ?? ''), phase: r.phase});
    }

    /** The latest number of a channel of the attached run, or undefined. */
    latest(name) {
      return this.run?.channel(name)?.last;
    }

    /** The SDK's warning and error now ('' when clear), from /Robot/SdkWarning and /Robot/SdkError. */
    sdk() {
      const text = name => {
        const v = this.latest(name);
        return typeof v === 'string' ? v : '';
      };
      return {warning: text(SDK_WARNING), error: text(SDK_ERROR)};
    }
  }

  const OLD_ROBOT = 'This robot runs an old diaglib: EclipseDashboard needs diaglib 1.0 (DiagServer protocol 3). ' +
    'Update TeamCode to diaglib 1.0 and turn the server on with the "Enable DiagServer" OpMode';

  /** A number for SET: plain decimal (the robot refuses NaN, Infinity, hex and suffixes). */
  function numberText(v) {
    return String(v);       // JS prints 1e-7 as "1e-7": a plain decimal with an exponent, which SET accepts
  }

  function rangeText(t) {
    const f = v => v === -Infinity ? '−∞' : v === Infinity ? '∞' : RM.formatNumber(v);
    return 'Allowed: ' + f(t.min) + ' to ' + f(t.max);
  }

  const api = {LiveClient, LiveRun, LiveChannel, LiveStore, parsePose, parsePoses, parseValue, tunableOf, rangeText,
    numberText, batteryOf, BATTERY_CHANNELS, ERROR_TEXT, OLD_ROBOT, PROTOCOL_VERSION, DEFAULT_RATE_HZ, BUFFER_SECONDS, SDK_WARNING, SDK_ERROR,
    BATTERY, LOOP, PHASE};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LiveModel = api;
})(typeof self !== 'undefined' ? self : this);
