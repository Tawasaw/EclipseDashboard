'use strict';
// Builds small synthetic match logs (an Auto that drives, shoots and parks) for the reader tests and for
// trying the field replay. Variants (build(options)):
//   synthetic-auto.wpilog    the field pose only (as before the robot wrote its size)
//   synthetic-helios.wpilog  + the robot.* run information (Helios outline) and the raw Pinpoint channels
//   synthetic-local.wpilog   the same drive with no field pose (all NaN), like a TeleOp started without one:
//                            only /Pinpoint/Raw* shows where it went (the replay's local path view)
//   synthetic-path.wpilog    the Helios log plus /Auto/Path (struct:Pose2d[]): the planned path, logged at
//                            START and again (the rest of the route) when the Auto re-plans at 16 s
//
//   node test/support/synthetic-auto.js test/data
const {WpiLogWriter} = require('./wpilog-writer');

const M = 0.0254;            // meters per inch; poses are stored in meters like diaglib's MatchLog
const RUN_AT = 2, STOP_AT = 32, DT = 0.04;
// Waypoints in the Pedro frame (inches, degrees): [time s, x, y, heading].
const ROUTE = [
  [2, 56, 8, 90], [6, 56, 60, 90], [8, 60, 84, 135], [12, 60, 84, 135],
  [16, 24, 36, 180], [18, 14, 36, 180], [22, 60, 84, 135], [26, 60, 84, 135], [30, 38, 33, 90], [32, 38, 33, 90],
];
const NAN_FROM = 14.0, NAN_TO = 14.6;     // pose rejected for a moment (a gap on the field)
// The robot.* run information Helios writes (inches from the pose point, around the logged heading).
const HELIOS_INFO = {'robot.name': 'Helios', 'robot.aheadIn': '6.61', 'robot.behindIn': '9.39', 'robot.leftIn': '7.52',
  'robot.rightIn': '6.69'};
const VARIANTS = {
  'synthetic-auto.wpilog': {},
  'synthetic-helios.wpilog': {robot: true, raw: true},
  'synthetic-local.wpilog': {robot: true, raw: true, fieldPose: false},
  'synthetic-path.wpilog': {robot: true, raw: true, path: true},
};
const REPLAN_AT = 16;

function poseAt(t) {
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

/**
 * The Pinpoint's own reading at t: the field pose relative to the start (zeroed at INIT) in the robot's
 * starting frame, +x along the starting heading, +y left, heading CCW, in (-180, 180].
 */
function rawAt(t) {
  const [x0, y0, h0] = poseAt(0), [x, y, h] = poseAt(t);
  const a = h0 * Math.PI / 180, dx = x - x0, dy = y - y0;
  let heading = (h - h0) % 360;
  if (heading > 180) heading -= 360;
  if (heading <= -180) heading += 360;
  return [Math.cos(a) * dx + Math.sin(a) * dy, -Math.sin(a) * dx + Math.cos(a) * dy, heading];
}

function build({robot: withRobot = false, raw: withRaw = false, fieldPose = true, path: withPath = false} = {}) {
  const info = {diaglib: '1.0.0-test', opMode: fieldPose ? 'Synthetic Auto' : 'Synthetic TeleOp', started: '2026-12-20T18:00:00.000+0000',
    alliance: 'RED', build: 'synthetic', git: '0000000', tree: 'clean', program: 'EclipseDashboard test',
    ...(withRobot ? HELIOS_INFO : {})};
  const w = new WpiLogWriter(JSON.stringify(info));
  const us = s => Math.round(s * 1e6);
  const meta = (unit, policy) => JSON.stringify({unit, policy});
  for (const [k, v] of Object.entries(info)) w.string(w.start('/Metadata/' + k, 'string', '', 0), v, 0);
  const events = w.start('/Events', 'string', meta('', 'on change'), 0);
  const phase = w.start('/Robot/Phase', 'string', meta('', 'on change'), 0);
  const loop = w.start('/Robot/LoopMs', 'double', meta('ms', 'every loop'), 0);
  const battery = w.start('/Robot/BatteryV', 'double', meta('V', 'on change'), 0);
  w.poseSchemas(0);
  const robot = w.start('/Odometry/Robot', 'struct:Pose2d', meta('m', 'every loop'), 0);
  const trusted = w.start('/Odometry/Trusted', 'boolean', meta('', 'on change'), 0);
  const raw = withRaw ? [['/Pinpoint/RawXIn', 'in'], ['/Pinpoint/RawYIn', 'in'], ['/Pinpoint/RawHeadingDeg', 'deg']]
    .map(([name, unit]) => w.start(name, 'double', meta(unit, 'every loop'), 0)) : null;
  const target = w.start('/Auto/Target', 'struct:Pose2d', meta('m', 'on change'), 0);
  const step = w.start('/Auto/Step', 'int64', meta('', 'on change'), 0);
  const rpmTarget = w.start('/Shot/RpmTarget', 'double', meta('rpm', 'every loop'), 0);
  const rpmActual = w.start('/Shot/RpmActual', 'double', meta('rpm', 'every loop'), 0);
  const purple = w.start('/Shot/Purple', 'boolean', meta('', 'on change'), 0);
  const feed = w.start('/Shot/FeedPhase', 'string', meta('', 'on change'), 0);
  const path = withPath ? w.start('/Auto/Path', 'struct:Pose2d[]', meta('m', 'on change'), 0) : null;
  const poses = route => route.flatMap(([, x, y, h]) => [x * M, y * M, h * Math.PI / 180]);

  w.string(phase, 'INIT', 0);
  w.string(events, 'PinpointInit: status=READY', us(0.1));
  w.double(battery, 13.1, us(0.1));
  let seed = 1;
  const noise = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let rpm = 0, lastStep = -1, lastTarget = '', lastPurple = null, lastFeed = '', lastTrusted = null;
  for (let t = 0; t <= STOP_AT + 1e-9; t += DT) {
    t = Math.round(t * 1000) / 1000;
    const time = us(t);
    if (Math.abs(t - RUN_AT) < 1e-9) { w.string(phase, 'RUN', time); w.string(events, 'START', time); }
    if (path && Math.abs(t - RUN_AT) < 1e-9) w.doubles(path, poses(ROUTE), time);
    if (path && Math.abs(t - REPLAN_AT) < 1e-9) w.doubles(path, poses(ROUTE.filter(([tw]) => tw >= REPLAN_AT)), time);
    w.double(loop, 18 + 6 * noise(), time);
    const rejected = t >= NAN_FROM && t < NAN_TO;
    const [x, y, h] = poseAt(t);
    if (rejected || !fieldPose) w.pose(robot, NaN, NaN, NaN, time);
    else w.pose(robot, x * M, y * M, h * Math.PI / 180, time);
    if (raw) rawAt(t).forEach((v, k) => w.double(raw[k], v, time + 5 * (k + 1)));   // a few µs apart, like the robot
    if (lastTrusted !== !rejected) {
      w.boolean(trusted, !rejected, time);
      if (rejected) w.string(events, 'Fault: Pinpoint FAULT_BAD_READ, pose rejected', time);
      lastTrusted = !rejected;
    }
    if (t >= RUN_AT) {
      const k = Math.max(1, ROUTE.findIndex(([tw]) => tw >= t));
      if (k !== lastStep) {
        w.int64(step, k, time);
        w.string(events, 'Auto: step ' + k, time);
        lastStep = k;
      }
      const [, tx, ty, th] = ROUTE[k];
      const key = [tx, ty, th].join();
      if (key !== lastTarget && fieldPose) { w.pose(target, tx * M, ty * M, th * Math.PI / 180, time); lastTarget = key; }
    }
    const shooting = (t >= 8 && t < 12) || (t >= 22 && t < 26);
    const goal = t >= RUN_AT ? 4500 : 0;
    rpm += (goal - rpm) * (1 - Math.exp(-DT / 1.13)) - (shooting && t % 1 < 0.2 ? 30 : 0);
    w.double(rpmTarget, goal, time);
    w.double(rpmActual, rpm, time);
    const p = shooting && Math.abs(goal - rpm) < 150;
    if (p !== lastPurple) { w.boolean(purple, p, time); lastPurple = p; }
    const f = !shooting ? 'IDLE' : t % 1 < 0.2 ? 'FEEDING' : 'SPINNING_UP';
    if (f !== lastFeed) {
      w.string(feed, f, time);
      if (f === 'FEEDING') w.string(events, 'Shot: fired', time);
      lastFeed = f;
    }
  }
  const end = us(STOP_AT);
  w.string(phase, 'STOP', end);
  for (const [name, value] of [['Values', 6000], ['Dropped', 0], ['QueuePeak', 12]])
    w.int64(w.start('/Logger/' + name, 'int64', '', end), value, end);
  w.double(w.start('/Logger/PushNs', 'double', meta('ns', 'on change'), end), 2500, end);
  w.string(events, 'STOP: 6000 values, 0 dropped, queue peak 12, 2500 ns per value', end);
  return w.bytes();
}

module.exports = {build, poseAt, rawAt, ROUTE, RUN_AT, STOP_AT, NAN_FROM, NAN_TO, DT, HELIOS_INFO, VARIANTS, REPLAN_AT};

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: node test/support/synthetic-auto.js <folder>'); process.exit(1); }
  const path = require('node:path'), fs = require('node:fs');
  for (const [name, options] of Object.entries(VARIANTS)) {
    fs.writeFileSync(path.join(dir, name), build(options));
    console.log('wrote', path.join(dir, name));
  }
}
