'use strict';
// The live client (web/live-model.js) end to end against the fake protocol-3 robot (test/support/fake-robot.js)
// over a real TCP connection on 127.0.0.1.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const LM = require('../web/live-model.js');
const RM = require('../web/replay-model.js');
const {FakeRobot, serve, demoLog} = require('./support/fake-robot');

/** Resolves when cond() is true (checked every few ms), rejects after `ms`. */
function until(cond, what = 'condition', ms = 2000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      let v;
      try { v = cond(); } catch (e) { return reject(e); }
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(Error('timed out waiting for ' + what));
      setTimeout(check, 3);
    };
    check();
  });
}

/** A LiveClient on a TCP socket to the robot: lines split at LF, like the app's Rust transport. */
async function connect(port, options = {}) {
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const client = new LM.LiveClient({send: line => socket.write(line + '\n'), ...options});
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      client.receive(buffer.slice(0, nl), Date.now());
      buffer = buffer.slice(nl + 1);
    }
  });
  socket.on('close', () => client.close('Robot closed the connection'));
  client.socket = socket;
  return client;
}

async function robotWithDemo(options) {
  const robot = new FakeRobot(options);
  robot.attach(demoLog());
  const server = await serve(robot);
  return {robot, server};
}

test('HOWDY → DESCRIBE → SUB ALL at the rate the robot allows; channels and tunables from DESCRIBE', async () => {
  const {robot, server} = await robotWithDemo({maxRate: 40});
  const client = await connect(server.port);
  try {
    client.start();
    await until(() => client.state === 'live', 'live');
    await until(() => robot.received.includes('SUB ALL rate=40'), 'SUB');
    await until(() => client.pending.length === 0, 'the OK to SUB');
    assert.equal(client.requestedRate, 40);
    assert.equal(client.revision, robot.revision);
    const run = client.run;
    assert.equal(run.opMode, 'Demo Auto');
    assert.equal(run.info.alliance, 'RED');
    // The rest of the run information (diaglib a922ea6): the Auto tint and the robot outline, as in a log.
    assert.equal(run.info.mode, 'AUTONOMOUS');
    assert.equal(RM.autonomousOf(run.info), true);
    assert.deepEqual(RM.outlineFromInfo(run.info), {name: 'Helios', ahead: 6.61, behind: 9.39, left: 7.52, right: 6.69});
    assert.equal(RM.robotOutline(run.info, null).source, 'from log');
    assert.equal(run.info.git, '77833d9ed75d');
    const rows = Object.fromEntries(RM.runInfoRows({info: run.info, metadata: {}, header: ''}));
    assert.equal(rows.Mode, 'AUTONOMOUS');
    assert.match(rows.Robot, /^Helios, 16\.0 × 14\.2 in/);
    assert.equal(run.columns[0].name, '/Robot/Phase');
    assert.ok(run.channel('/Shooter/P'), 'tunables are channels too');
    assert.equal(run.channel('/Robot/LoopMs').unit, 'ms');
    assert.equal(run.channel('/Shot/Ready').policy, 'on change');
    const p = client.tunables.get('/Shooter/P');
    assert.equal(p.min, 0);
    assert.equal(p.max, 1);
    assert.equal(p.initial, p.value);
    assert.equal(p.kind, 'number');
    assert.equal(client.tunables.get('/Lab/Heartbeat').kind, 'command');
  } finally {
    client.socket.destroy();
    await server.close();
  }
});

test('DATA: robot time first (µs → s), every type read, poses and pose arrays, empty columns', async () => {
  const {robot, server} = await robotWithDemo();
  const client = await connect(server.port);
  try {
    client.start();
    await until(() => client.pending.length === 0 && client.state === 'live', 'subscribed');
    robot.set('/Shot/FeedPhase', 'A,B');            // a comma becomes ';' on the wire
    robot.set('/Robot/SdkWarning', undefined);       // no value yet: an empty column
    robot.tick(2.41);
    robot.tick(2.47);
    await until(() => client.run.records === 2, 'two DATA lines');
    const run = client.run;
    assert.deepEqual(run.channel('/Robot/LoopMs').times, [2.41, 2.47]);
    assert.equal(run.channel('/Robot/LoopMs').last, 18);
    assert.equal(run.channel('/Robot/Phase').last, 'INIT');
    assert.equal(run.channel('/Shot/Ready').last, false);
    assert.equal(run.channel('/Auto/Step').last, 0);
    assert.equal(run.channel('/Shot/FeedPhase').last, 'A;B');
    assert.equal(run.channel('/Robot/SdkWarning').values.length, 0);
    const pose = run.channel('/Odometry/Robot').last;
    assert.ok(Math.abs(pose.x / 0.0254 - 56) < 1e-9 && Math.abs(pose.heading - Math.PI / 2) < 1e-12);
    const path = run.channel('/Auto/Path').last;
    assert.equal(path.length, 8);
    assert.ok(Math.abs(path[1].y / 0.0254 - 60) < 1e-9);
    assert.equal(run.start, 2.41);
    assert.equal(run.end, 2.47);
    assert.ok(client.lastData > 0);
    // The shapes the replay draws from work on live runs.
    const track = RM.poseTrack(run.channel('/Odometry/Robot'));
    assert.equal(track.validCount, 2);
    assert.equal(RM.graphKind(run.channel('/Shot/Ready').type), 'band');
  } finally {
    client.socket.destroy();
    await server.close();
  }
});

test('a new DESCRIBE revision (more channels) keeps the buffers and follows the new column order', async () => {
  const {robot, server} = await robotWithDemo();
  const client = await connect(server.port);
  let describes = 0;
  client.on('describe', () => describes++);
  try {
    client.start();
    await until(() => client.pending.length === 0 && client.state === 'live', 'subscribed');
    robot.tick(1);
    await until(() => client.run.records === 1, 'DATA');
    const before = client.revision;
    robot.declare([{name: '/Late/Thing', type: 'double', unit: 'in', value: 7.5}]);
    robot.tick(1.1);
    await until(() => client.run.records === 2, 'DATA after the new DESCRIBE');
    assert.equal(client.revision, before + 1);
    assert.equal(describes, 2);
    assert.deepEqual(client.run.channel('/Late/Thing').values, [7.5]);
    assert.deepEqual(client.run.channel('/Robot/LoopMs').times, [1, 1.1]);
    assert.equal(client.run.skipped, 0);
    // An old revision is ignored.
    client.receive('DESCRIBE ' + JSON.stringify({...robot.describe(), revision: 1, run: null}));
    assert.ok(client.run, 'still attached');
  } finally {
    client.socket.destroy();
    await server.close();
  }
});

test('SET: OK then TUNE keeps the editor value; ERR unknown, invalid, range and readonly', async () => {
  const {robot, server} = await robotWithDemo();
  const client = await connect(server.port);
  const tunes = [], events = [];
  client.on('tune', t => tunes.push([t.name, t.value]));
  client.on('event', e => events.push(e));
  try {
    client.start();
    await until(() => client.pending.length === 0 && client.state === 'live', 'subscribed');
    const ok = await client.set('/Shooter/P', 0.02);
    assert.equal(ok.ok, true);
    assert.equal(ok.line, 'OK');
    await until(() => tunes.some(([n, v]) => n === '/Shooter/P' && v === 0.02), 'TUNE');
    assert.equal(client.tunables.get('/Shooter/P').value, 0.02);
    await until(() => events.some(e => e.text.startsWith('Tune: /Shooter/P = 0.02')), 'the Tune event');
    // Another client's SET (or the robot itself) also comes as TUNE.
    robot.sync('/Shooter/F', 12.5);
    await until(() => client.tunables.get('/Shooter/F').value === 12.5, 'TUNE from the robot');
    // Errors, each matched to its own command in order.
    const [unknown, invalid, range] = await Promise.all([
      client.set('/Shooter/Q', 1),
      client.command('SET /Shooter/P=fast'),
      client.command('SET /Shooter/P=7'),
    ]);
    assert.equal(unknown.code, 'unknown');
    assert.equal(unknown.text, '/Shooter/Q');
    assert.equal(invalid.code, 'invalid');
    assert.equal(invalid.text, 'not a number: fast');
    assert.equal(range.code, 'range');
    assert.match(range.text, /within \[0\.0, 1\.0\]/);
    // The client refuses an out-of-range value itself, without asking.
    const sent = robot.received.length;
    const local = await client.set('/Shooter/P', 7);
    assert.equal(local.code, 'range');
    assert.equal(local.text, 'Allowed: 0 to 1');
    assert.equal(robot.received.length, sent);
    // Commands: accepted, no TUNE, the value kept on the client.
    const beat = await client.set('/Lab/Heartbeat', 42);
    assert.equal(beat.ok, true);
    assert.equal(client.tunables.get('/Lab/Heartbeat').value, 42);
    // Read-only: from DESCRIBE, and from an ERR readonly (greys every editor).
    robot.setReadonly(true);
    await until(() => client.tunables.get('/Shooter/P').readonly, 'readonly from DESCRIBE');
    robot.readonly = true;
    client.tunables.get('/Shooter/F').readonly = false;
    const ro = await client.set('/Shooter/F', 1);
    assert.equal(ro.code, 'readonly');
    assert.equal(ro.text, 'tuning is off');
    assert.ok([...client.tunables.values()].every(t => t.readonly));
  } finally {
    client.socket.destroy();
    await server.close();
  }
});

test('EVENT, RUN and phases (enabled time tinted Auto from run.mode); DROPPED; PING; STOP, run null and the next OpMode', async () => {
  const {robot, server} = await robotWithDemo();
  const client = await connect(server.port);
  const runs = [];
  client.on('run', r => runs.push(r.phase));
  try {
    client.start();
    await until(() => client.pending.length === 0 && client.state === 'live', 'subscribed');
    robot.tick(1);
    robot.t = 2;
    robot.phase('RUN');
    robot.tick(2);
    robot.t = 2.5;
    robot.event('SDK warning: Motor 2 is not responding');
    robot.event('Shot: fired');
    robot.dropped([...robot.sessions][0], 12);
    robot.tick(3);
    await until(() => client.run.records === 3 && client.run.events.length === 3, 'events and data');
    const run = client.run;
    assert.deepEqual(runs, ['RUN']);
    assert.deepEqual(run.events.map(e => [e.t, e.kind]), [[2, 'phase'], [2.5, 'fault'], [2.5, 'shot']]);
    assert.equal(run.phase, 'RUN');
    assert.deepEqual(run.phases(), [{name: 'INIT', from: 1, to: 2}, {name: 'RUN', from: 2, to: 3}]);
    assert.deepEqual(run.enabled(), [{from: 2, to: 3, auto: true}]);
    assert.equal(client.dropped, 12);
    client.ping();
    await until(() => client.rtt !== null, 'PONG');
    assert.ok(client.rtt >= 0 && client.rtt < 1000);
    // STOP: RUN STOP, the STOP event, then DESCRIBE with run null; the next log gets the same subscription.
    robot.t = 4;
    robot.phase('STOP');
    robot.detach();
    await until(() => client.run === null, 'run null');
    assert.equal(run.closed, true);
    assert.deepEqual(runs, ['RUN', 'STOP']);
    assert.equal(run.phases().at(-1).name, 'STOP');
    assert.deepEqual(run.enabled(), [{from: 2, to: 3, auto: true}]);
    robot.attach(demoLog({opMode: 'Demo TeleOp', file: '2026_12_20__14_10_00__Demo_TeleOp.wpilog'}));
    robot.tick(0.5);
    await until(() => client.run?.records === 1, 'DATA of the next run');
    assert.equal(client.run.opMode, 'Demo TeleOp');
    assert.notEqual(client.run, run);
    assert.equal(client.store.runs.size, 2);
    assert.equal(run.records, 3, 'the old run keeps its data');
  } finally {
    client.socket.destroy();
    await server.close();
  }
});

test('a reconnect continues the same run; the buffer keeps a fixed number of seconds', async () => {
  const {robot, server} = await robotWithDemo();
  const store = new LM.LiveStore();
  let client = await connect(server.port, {store});
  try {
    client.start();
    await until(() => client.pending.length === 0 && client.state === 'live', 'subscribed');
    robot.tick(1);
    await until(() => client.run.records === 1, 'DATA');
    const run = client.run;
    client.socket.destroy();
    await until(() => client.state === 'closed', 'closed');
    client = await connect(server.port, {store});
    client.start();
    await until(() => client.pending.length === 0 && client.state === 'live', 'subscribed again');
    robot.tick(2);
    await until(() => client.run.records === 2, 'DATA again');
    assert.equal(client.run, run);
    assert.deepEqual(run.channel('/Robot/LoopMs').times, [1, 2]);
  } finally {
    client.socket.destroy();
    await server.close();
  }
  const short = new LM.LiveRun({file: 'x.wpilog'}, 10);
  short.describe([{name: '/A', type: 'double'}]);
  for (let t = 0; t <= 20; t += 0.5) short.data([String(t * 1e6), String(t)]);
  assert.ok(short.trimmed);
  assert.ok(short.channel('/A').times[0] >= 9 && short.end === 20);
  assert.equal(short.data(['1', '1']), false, 'out of order');
  assert.equal(short.data(['1']), false, 'wrong width');
});

test('a protocol-2 robot (or one without HOWDY) gets a clear "old diaglib" message', async () => {
  for (const reply of ['DESCRIBE ' + JSON.stringify({protocol_version: 2, max_rate_hz: 50, fields: [], graphs: [], controls: [], cameras: []}),
    'ERR unknown']) {
    const lines = [];
    const client = new LM.LiveClient({send: line => lines.push(line)});
    client.start();
    client.receive(reply);
    assert.equal(client.state, 'old');
    assert.match(client.problem, /old diaglib.*diaglib 1\.0/);
    assert.deepEqual(lines, ['HOWDY'], 'no SUB to an old robot');
  }
  const busy = new LM.LiveClient({send: () => {}});
  busy.start();
  busy.receive('ERR busy too many clients');
  assert.equal(busy.state, 'failed');
  assert.match(busy.problem, /8 dashboards/);
  // Over TCP too.
  const robot = new FakeRobot({protocol: 2});
  const server = await serve(robot);
  const client = await connect(server.port);
  try {
    client.start();
    await until(() => client.state === 'old', 'old');
  } finally {
    client.socket.destroy();
    await server.close();
  }
});

test('values from DATA text: Java doubles, int64, booleans, poses, pose arrays', () => {
  assert.equal(LM.parseValue('double', '1.0E-5'), 1e-5);
  assert.ok(Number.isNaN(LM.parseValue('double', 'NaN')));
  assert.equal(LM.parseValue('double', '-Infinity'), -Infinity);
  assert.equal(LM.parseValue('double', ''), undefined);
  assert.equal(LM.parseValue('int64', '-3'), -3);
  assert.equal(LM.parseValue('int64', '9223372036854775807'), 9223372036854775807n);
  assert.equal(LM.parseValue('boolean', 'true'), true);
  assert.deepEqual(LM.parseValue('struct:Pose2d', '1.2192;0.6096;1.5707963267948966'), {x: 1.2192, y: 0.6096, heading: 1.5707963267948966});
  assert.deepEqual(LM.parseValue('struct:Pose2d[]', '1;2;3|4;5;6'), [{x: 1, y: 2, heading: 3}, {x: 4, y: 5, heading: 6}]);
  const bad = LM.parseValue('struct:Pose2d', 'NaN;NaN;NaN');
  assert.ok(Number.isNaN(bad.x));
  assert.equal(LM.parseValue('string', 'a;b'), 'a;b');
  assert.deepEqual(LM.tunableOf({name: '/A', min: null, max: 5, value: null}),
    {name: '/A', type: 'double', unit: '', min: -Infinity, max: 5, value: NaN, initial: null, kind: 'number', decimals: null, readonly: false});
});

test('enabled time from phases (live: no DriverStation channels) and the Auto tint from run.mode', () => {
  const phases = [{name: 'INIT', from: 0, to: 2}, {name: 'RUN', from: 2, to: 5}, {name: 'SHOOT', from: 5, to: 8}, {name: 'STOP', from: 8, to: 9}];
  assert.deepEqual(RM.enabledFromPhases(phases, 9, true), [{from: 2, to: 8, auto: true}]);
  assert.deepEqual(RM.enabledFromPhases(phases.slice(0, 3), 10), [{from: 2, to: 10, auto: false}]);
  assert.equal(RM.autonomousOf({mode: 'AUTONOMOUS'}), true);
  assert.equal(RM.autonomousOf({mode: 'TELEOP'}), false);
  assert.equal(RM.autonomousOf({}), null);
  assert.equal(RM.eventOf(1, 'SDK error: OpMode stuck in stop()').kind, 'fault');
});

test('reconnect: the event backlog after DESCRIBE does not duplicate events; events stay in time order', async () => {
  const {robot, server} = await robotWithDemo();
  const store = new LM.LiveStore();
  let client = await connect(server.port, {store});
  try {
    robot.t = 0.3;
    robot.event('PinpointInit: status=READY');
    client.start();
    await until(() => client.pending.length === 0 && client.state === 'live', 'subscribed');
    await until(() => client.run.events.length === 1, 'the backlog');
    robot.t = 0.5;
    robot.event('StartPose: from Auto handoff');
    await until(() => client.run.events.length === 2, 'a live event');
    client.socket.destroy();
    await until(() => client.state === 'closed', 'closed');
    robot.t = 0.7;
    robot.event('Fault: Pinpoint FAULT_BAD_READ');      // while disconnected: only the backlog has it
    client = await connect(server.port, {store});
    const seen = [];
    client.on('event', e => seen.push(e.text));
    client.start();
    await until(() => client.run?.events.length === 3, 'the backlog again');
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(client.run.events.map(e => [e.t, e.text]), [[0.3, 'PinpointInit: status=READY'],
      [0.5, 'StartPose: from Auto handoff'], [0.7, 'Fault: Pinpoint FAULT_BAD_READ']]);
    assert.deepEqual(seen, ['Fault: Pinpoint FAULT_BAD_READ'], 'only the new one is announced');
  } finally {
    client.socket.destroy();
    await server.close();
  }
  const run = new LM.LiveRun({file: 'x.wpilog'});
  run.event(2, 'b');
  run.event(1, 'a');
  assert.equal(run.event(2, 'b'), null);
  assert.deepEqual(run.events.map(e => e.text), ['a', 'b']);
});

test('decimals from DESCRIBE; the status bar battery falls back to the Control Hub, then the shooter supply', () => {
  const run = new LM.LiveRun({file: 'x.wpilog'});
  run.describe([{name: '/Turret/AngleDeg', type: 'double', unit: 'deg', decimals: 2}, {name: '/Robot/BatteryV', type: 'double', unit: 'V'},
    {name: '/Power/ControlHubV', type: 'double', unit: 'V'}, {name: '/Shooter/SupplyV', type: 'double', unit: 'V'}]);
  assert.equal(run.channel('/Turret/AngleDeg').meta.decimals, 2);
  assert.equal(run.channel('/Robot/BatteryV').meta.decimals, undefined);
  assert.deepEqual(LM.batteryOf(run), {value: undefined, name: ''});
  run.data(['1000', '1.5', '', '', '12.9']);
  assert.deepEqual(LM.batteryOf(run), {value: 12.9, name: '/Shooter/SupplyV'});
  run.data(['2000', '1.5', '', '13.02', '12.9']);
  assert.deepEqual(LM.batteryOf(run), {value: 13.02, name: '/Power/ControlHubV'});
  run.data(['3000', '1.5', '12.84', '13.02', '12.9']);
  assert.deepEqual(LM.batteryOf(run), {value: 12.84, name: '/Robot/BatteryV'});
  assert.equal(LM.tunableOf({name: '/P', decimals: 4}).decimals, 4);
});
