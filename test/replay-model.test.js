'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const WpiLog = require('../web/wpilog.js');
const RM = require('../web/replay-model.js');
const synthetic = require('./support/synthetic-auto');

const log = WpiLog.parse(fs.readFileSync(path.join(__dirname, 'data', 'synthetic-auto.wpilog')));

test('channels group by their first path part', () => {
  assert.equal(RM.groupOf('/Shot/RpmTarget'), 'Shot');
  assert.equal(RM.groupOf('/Events'), 'Events');
  assert.equal(RM.groupOf('Plain'), 'Plain');
  assert.equal(RM.groupOf('/A/B/C'), 'A');
});

test('graphs: numbers as lines, booleans and text as bands, info and poses not graphed', () => {
  assert.equal(RM.graphKind('double'), 'line');
  assert.equal(RM.graphKind('int64'), 'line');
  assert.equal(RM.graphKind('boolean'), 'band');
  assert.equal(RM.graphKind('string'), 'band');
  assert.equal(RM.graphKind('struct:Pose2d'), null);
  assert.equal(RM.graphKind('double[]'), null);
  const names = RM.graphable(log);
  assert.ok(!names.some(n => n.startsWith('/Metadata/') || n.startsWith('/Logger/') || n === '/Events' || n === '/Odometry/Robot'));
  assert.deepEqual(names, ['/Robot/Phase', '/Robot/LoopMs', '/Robot/BatteryV', '/Odometry/Trusted', '/Auto/Step',
    '/Shot/RpmTarget', '/Shot/RpmActual', '/Shot/Purple', '/Shot/FeedPhase']);
});

test('default layout: one chart per group in file order', () => {
  const layout = RM.defaultLayout(RM.graphable(log));
  assert.deepEqual(layout.charts.map(c => [c.title, c.channels.length]), [['Robot', 3], ['Odometry', 1], ['Auto', 1], ['Shot', 4]]);
  assert.equal(layout.format, RM.LAYOUT_FORMAT);
  assert.equal(layout.known.length, 9);
});

test('saved layout: kept as the user left it; new channels join their group; removed ones stay removed', () => {
  const names = RM.graphable(log);
  const saved = JSON.parse(JSON.stringify(RM.defaultLayout(names)));
  saved.charts[0].channels = ['/Robot/LoopMs', '/Shot/RpmActual'];        // dropped Phase and BatteryV, added a Shot channel
  saved.charts.push({title: 'Mine', channels: ['/Auto/Step', '/Not/InThisLog'], size: 'wide'});
  saved.charts.splice(1, 1);                                              // removed the Odometry chart
  const merged = RM.mergeLayout(saved, [...names, '/Shot/New', '/Fresh/Thing']);
  assert.deepEqual(merged.charts.map(c => c.title), ['Robot', 'Auto', 'Shot', 'Mine', 'Fresh']);
  assert.deepEqual(merged.charts[0].channels, ['/Robot/LoopMs', '/Shot/RpmActual']);
  assert.ok(merged.charts[2].channels.includes('/Shot/New'));
  assert.deepEqual(merged.charts[3], {title: 'Mine', channels: ['/Auto/Step', '/Not/InThisLog'], size: 'wide'});
  assert.deepEqual(merged.charts[4].channels, ['/Fresh/Thing']);
  assert.ok(!merged.charts.some(c => c.channels.includes('/Odometry/Trusted')));
  // Merging again adds nothing.
  assert.deepEqual(RM.mergeLayout(merged, [...names, '/Shot/New', '/Fresh/Thing']), merged);
});

// The AdvantageKit-compatible keys the robot logs (SystemStats, DriverStation): not charted by default.
const AK_NAMES = ['/DriverStation/Enabled', '/DriverStation/Autonomous', '/DriverStation/AllianceStation',
  '/SystemStats/EpochTimeMicros', '/Robot/LoopMs', '/Shot/RpmTarget'];

test('default layout: no charts for SystemStats and DriverStation; they stay out until added by hand', () => {
  const layout = RM.defaultLayout(AK_NAMES);
  assert.deepEqual(layout.charts.map(c => c.title), ['Robot', 'Shot']);
  assert.deepEqual(layout.known, AK_NAMES);                      // placed, so a merge does not bring them back
  assert.deepEqual(RM.mergeLayout(layout, AK_NAMES), layout);
  assert.ok(RM.hiddenByDefault('/DriverStation/Enabled') && !RM.hiddenByDefault('/Driver/Station'));
  // A layout saved before the robot logged them (it has never seen them): still no new charts.
  const before = RM.defaultLayout(['/Robot/LoopMs', '/Shot/RpmTarget']);
  const merged = RM.mergeLayout(before, AK_NAMES);
  assert.deepEqual(merged.charts.map(c => c.title), ['Robot', 'Shot']);
  assert.ok(AK_NAMES.every(n => merged.known.includes(n)));
  // A layout saved with them as charts (the old default) loads as saved; new keys of the group join that chart.
  const old = {format: RM.LAYOUT_FORMAT, version: 1, known: ['/DriverStation/Enabled', '/SystemStats/EpochTimeMicros', '/Robot/LoopMs'],
    charts: [{title: 'DriverStation', channels: ['/DriverStation/Enabled'], size: 'standard'},
      {title: 'SystemStats', channels: ['/SystemStats/EpochTimeMicros'], size: 'standard'},
      {title: 'Robot', channels: ['/Robot/LoopMs'], size: 'wide'}]};
  const kept = RM.mergeLayout(old, AK_NAMES);
  assert.deepEqual(kept.charts.map(c => c.title), ['DriverStation', 'SystemStats', 'Robot', 'Shot']);
  assert.deepEqual(kept.charts[0].channels, ['/DriverStation/Enabled', '/DriverStation/Autonomous', '/DriverStation/AllianceStation']);
  // A channel the user added by hand to another chart stays there.
  const mine = JSON.parse(JSON.stringify(layout));
  mine.charts[0].channels.push('/DriverStation/Enabled');
  assert.deepEqual(RM.mergeLayout(mine, AK_NAMES).charts[0].channels, ['/Robot/LoopMs', '/DriverStation/Enabled']);
  // "Reset to groups" is the default again.
  assert.deepEqual(RM.defaultLayout(AK_NAMES).charts.map(c => c.title), ['Robot', 'Shot']);
});

test('enabled time from /DriverStation/Enabled, split by /DriverStation/Autonomous', () => {
  const ch = (type, times, values, finish = null) => ({type, times, values, finish});
  const fake = (channels, end = 30) => ({end, channel: name => channels[name]});
  assert.deepEqual(RM.enabledIntervals(log), []);                                  // no DriverStation keys
  assert.deepEqual(RM.enabledIntervals(fake({'/DriverStation/Enabled': ch('boolean', [0, 6.4, 26.3], [false, true, false]),
    '/DriverStation/Autonomous': ch('boolean', [0], [false])})), [{from: 6.4, to: 26.3, auto: false}]);
  // An Auto, then TeleOp, in one run; the last enabled stretch runs to the end of the log.
  const both = fake({
    '/DriverStation/Enabled': ch('boolean', [0, 2, 17, 20, 22], [false, true, false, true, true]),
    '/DriverStation/Autonomous': ch('boolean', [0, 10, 18], [true, true, false])}, 25);
  assert.deepEqual(RM.enabledIntervals(both), [{from: 2, to: 17, auto: true}, {from: 20, to: 25, auto: false}]);
  const mid = fake({'/DriverStation/Enabled': ch('boolean', [1], [true], 9),
    '/DriverStation/Autonomous': ch('boolean', [0, 4], [true, false])}, 12);
  assert.deepEqual(RM.enabledIntervals(mid), [{from: 1, to: 4, auto: true}, {from: 4, to: 9, auto: false}]);   // finish ends it
  assert.deepEqual(RM.enabledIntervals(fake({'/DriverStation/Enabled': ch('boolean', [1, 3], [true, false])})),
    [{from: 1, to: 3, auto: false}]);                                              // no Autonomous: TeleOp
  assert.deepEqual(RM.enabledIntervals(fake({'/DriverStation/Enabled': ch('double', [1], [1])})), []);
});

test('a broken saved layout falls back to the default', () => {
  const names = RM.graphable(log);
  for (const bad of [null, 'x', {charts: []}, {format: RM.LAYOUT_FORMAT, charts: [{title: 3, channels: []}]},
    {format: RM.LAYOUT_FORMAT, charts: [{title: 'a', channels: [1]}]}])
    assert.deepEqual(RM.mergeLayout(bad, names), RM.defaultLayout(names));
  assert.equal(RM.layoutKey({opMode: 'Red Alliance'}), 'eclipse.layout.v2:Red Alliance');
  assert.equal(RM.layoutKey(null), 'eclipse.layout.v2:default');
  assert.equal(RM.oldLayoutKey({opMode: 'Red Alliance'}), 'eclipse.layout.v1:Red Alliance');
});

test('events and phases', () => {
  const events = RM.eventsOf(log);
  assert.equal(events[0].text, 'PinpointInit: status=READY');
  assert.equal(events[0].tag, 'PinpointInit');
  assert.equal(events.find(e => e.text === 'START').kind, 'phase');
  assert.equal(events.find(e => e.text.startsWith('Fault')).kind, 'fault');
  assert.equal(events.find(e => e.text.startsWith('Fault')).t, synthetic.NAN_FROM);
  assert.equal(events.find(e => e.text === 'Shot: fired').kind, 'shot');
  const phases = RM.phasesOf(log);
  assert.deepEqual(phases, [{name: 'INIT', from: 0, to: 2}, {name: 'RUN', from: 2, to: 32}, {name: 'STOP', from: 32, to: 32}]);
  assert.equal(RM.sinceRun(1, phases), null);
  assert.equal(RM.sinceRun(12.5, phases), 10.5);
});

test('pose track: meters to inches, radians to degrees, NaN as gaps', () => {
  const track = RM.poseTrack(log.channel('/Odometry/Robot'));
  assert.equal(track.times.length, 801);
  assert.ok(Math.abs(track.x[0] - 56) < 1e-9 && Math.abs(track.y[0] - 8) < 1e-9 && Math.abs(track.heading[0] - 90) < 1e-9);
  const gap = [...track.valid].filter(v => !v).length;
  assert.equal(gap, Math.round((synthetic.NAN_TO - synthetic.NAN_FROM) / synthetic.DT));
  assert.equal(track.validCount, 801 - gap);
  const during = RM.lastValid(track, 14.3);
  assert.ok(during.t < synthetic.NAN_FROM && during.t > synthetic.NAN_FROM - 0.05);
  const [x, y] = synthetic.poseAt(20);
  const at = RM.lastValid(track, 20);
  assert.ok(Math.abs(at.x - x) < 1e-9 && Math.abs(at.y - y) < 1e-9);
  assert.equal(RM.lastValid(track, -1), null);
  const target = RM.poseTrack(log.channel('/Auto/Target'));
  assert.ok(target.validCount >= 4);
  assert.equal(RM.poseTrack(undefined).validCount, 0);
});

test('run information and the STOP summary', () => {
  const rows = RM.runInfoRows(log);
  assert.deepEqual(rows.slice(0, 4), [['OpMode', 'Synthetic Auto'], ['Alliance', 'RED'], ['Build', 'synthetic'], ['Git', '0000000']]);
  assert.ok(rows.some(([k, v]) => k === 'Started' && v === '2026-12-20T18:00:00.000+0000'));
  assert.deepEqual(RM.loggerRows(log), [['Values', '6000'], ['Dropped', '0'], ['QueuePeak', '12'], ['PushNs', '2500 ns']]);
});

test('values for display', () => {
  assert.equal(RM.formatValue(undefined), '—');
  // Float noise trimmed: the Hub's 16.16 fixed-point gains, float32 and double rounding; at most 6 digits.
  assert.equal(RM.formatValue(0.0500030517578125), '0.05');
  assert.equal(RM.formatValue(12.199996948242188), '12.2');
  assert.equal(RM.formatValue(Math.fround(0.1)), '0.1');
  assert.equal(RM.formatValue(Math.fround(2.95)), '2.95');
  assert.equal(RM.formatValue(0.1 + 0.2), '0.3');
  assert.equal(RM.formatValue(11.136600000000001, 'V'), '11.1366 V');
  assert.equal(RM.formatValue(2278.3482944344705, 'ns'), '2278.35 ns');
  assert.equal(RM.formatValue(0.100009), '0.100009');                              // real digits stay
  assert.equal(RM.formatValue(0.0000123), '0.0000123');
  assert.equal(RM.formatValue(2 ** -16), '0.00001526');                            // on the grid but tiny: not rounded to 0.00002
  assert.equal(RM.formatValue(123456789.123), '123456789');
  assert.equal(RM.formatValue(1797812646325000), '1797812646325000');              // integers are whole
  assert.equal(RM.exactValue(0.0500030517578125), '0.0500030517578125');          // the tooltip keeps it all
  assert.equal(RM.exactValue(9223372036854775807n), '9223372036854775807');
  assert.equal(RM.formatValue(NaN, 'deg'), 'NaN deg');
  assert.equal(RM.formatValue(1 / 3, 'in'), '0.333333 in');
  assert.equal(RM.formatValue(9223372036854775807n), '9223372036854775807');
  assert.equal(RM.formatValue(true), 'true');
  assert.equal(RM.formatValue([1.5, -2.5]), '[1.5, -2.5]');
  assert.equal(RM.formatValue(Uint8Array.of(1, 2)), '2 bytes');
});

// ---- Robot outline -------------------------------------------------------------------------------------

const helios = WpiLog.parse(fs.readFileSync(path.join(__dirname, 'data', 'synthetic-helios.wpilog')));
const local = WpiLog.parse(fs.readFileSync(path.join(__dirname, 'data', 'synthetic-local.wpilog')));
const round2 = values => values.map(v => Math.round(v * 100) / 100);

test('robot outline from the log header (and /Metadata), with its caption', () => {
  const info = RM.runInfo(helios);
  assert.equal(RM.robotName(info), 'Helios');
  assert.deepEqual(RM.outlineFromInfo(info), RM.HELIOS);
  const fromMetadata = RM.runInfo({metadata: helios.metadata, info: null});
  assert.deepEqual(RM.outlineFromInfo(fromMetadata), RM.HELIOS);
  const robot = RM.robotOutline(info, null);
  assert.equal(robot.choice, 'log');
  assert.deepEqual(robot.outline, RM.HELIOS);
  assert.equal(robot.caption, 'Robot: Helios, 16.0 × 14.2 in (from log)');
  assert.ok(RM.runInfoRows(helios).some(([k, v]) => k === 'Robot' && v.startsWith('Helios, ')));
});

test('Run panel: robot.name and the robot.*In keys fold into one Robot row', () => {
  const rows = RM.runInfoRows(helios);
  assert.deepEqual(rows.filter(([k]) => k === 'Robot'),
    [['Robot', 'Helios, 16.0 × 14.2 in (ahead 6.61, behind 9.39, left 7.52, right 6.69)']]);
  assert.ok(!rows.some(([k]) => k.startsWith('robot.')));
  assert.ok(rows.some(([k]) => k === 'OpMode') && rows.some(([k]) => k === 'Git'));
  const keys = {'robot.aheadIn': '6', 'robot.behindIn': '6', 'robot.leftIn': '7', 'robot.rightIn': '7'};
  assert.equal(RM.robotRowText(keys), '12.0 × 14.0 in (ahead 6, behind 6, left 7, right 7)');
  assert.equal(RM.robotRowText({'robot.name': 'Helios'}), 'Helios');
  assert.equal(RM.robotRowText({}), '');
  // A size that is not an outline keeps its raw keys, so the broken value is visible.
  const broken = RM.runInfoRows({info: {opMode: 'X', 'robot.name': 'Helios', ...keys, 'robot.leftIn': 'oops', mode: 'TELEOP'}});
  assert.deepEqual(broken.slice(0, 3), [['OpMode', 'X'], ['Mode', 'TELEOP'], ['Robot', 'Helios']]);
  assert.ok(broken.some(([k, v]) => k === 'robot.leftIn' && v === 'oops'));
  assert.ok(!broken.some(([k]) => k === 'robot.name'));
});

test('the Helios outline reproduces the box the replay drew before (RobotGeometry, mm)', () => {
  // The old hard-coded box in the heading frame: [-238.4, -191, 406.4, 361] mm (x ahead, y to the right).
  const before = [-238.4, -191, 406.4, 361].map(mm => mm / 25.4);
  assert.deepEqual(round2(RM.outlineRect(RM.HELIOS)), round2(before));
  assert.deepEqual(round2(RM.outlineRect(RM.outlineFromInfo(RM.runInfo(helios)))), round2(before));
  for (const [a, b] of RM.outlineRect(RM.HELIOS).map((v, i) => [v, before[i]])) assert.ok(Math.abs(a - b) <= 0.005);
});

test('a log without a usable outline: Helios by default, the saved choice otherwise', () => {
  const plain = RM.runInfo(log);
  assert.equal(RM.outlineFromInfo(plain), null);
  const keys = {'robot.aheadIn': '6', 'robot.behindIn': '6', 'robot.leftIn': '7', 'robot.rightIn': '7'};
  assert.deepEqual(RM.outlineFromInfo(keys), {name: '', ahead: 6, behind: 6, left: 7, right: 7});
  assert.deepEqual(RM.outlineFromInfo({...keys, 'robot.aheadIn': 6}).ahead, 6);
  for (const bad of [{'robot.aheadIn': undefined}, {'robot.aheadIn': ''}, {'robot.aheadIn': 'six'},
    {'robot.leftIn': '-1'}, {'robot.leftIn': '0', 'robot.rightIn': '0'}, {'robot.behindIn': 'NaN'}])
    assert.equal(RM.outlineFromInfo({...keys, ...bad}), null, JSON.stringify(bad));
  assert.equal(RM.robotOutline({...keys}, null).caption, 'Robot: 12.0 × 14.0 in (from log)');

  const fallback = RM.robotOutline(plain, null);
  assert.equal(fallback.choice, 'helios');
  assert.deepEqual(fallback.outline, RM.HELIOS);
  assert.equal(fallback.caption, 'Robot: Helios, 16.0 × 14.2 in (QUAL2 CAD)');
  assert.equal(RM.robotOutline(plain, {choice: 'log'}).choice, 'helios');      // saved "From log", but this log has none
  const ftc = RM.robotOutline(plain, {choice: 'ftc'});
  assert.deepEqual(ftc.outline, {name: 'FTC maximum', ahead: 9, behind: 9, left: 9, right: 9});
  assert.equal(ftc.caption, 'Robot: 18.0 × 18.0 in (FTC maximum)');
  const custom = RM.robotOutline(plain, {choice: 'custom', length: 17.5, width: 15});
  assert.deepEqual(RM.outlineRect(custom.outline), [-8.75, -7.5, 17.5, 15]);
  assert.equal(custom.caption, 'Robot: 17.5 × 15.0 in (custom)');
  assert.deepEqual([RM.robotOutline(plain, {choice: 'custom', length: 0, width: 'x'}).length,
    RM.robotOutline(plain, {choice: 'custom'}).width], [18, 18]);
  // The log's own outline wins unless the user chose otherwise for this robot.
  assert.equal(RM.robotOutline(RM.runInfo(helios), {choice: 'ftc'}).choice, 'ftc');
  for (const bad of [null, 'helios', {choice: 'huge'}, []])
    assert.equal(RM.robotOutline(RM.runInfo(helios), bad).choice, 'log');
});

test('robot size choices and where they are remembered', () => {
  assert.deepEqual(RM.robotSizeOptions(false).map(([v]) => v), ['helios', 'ftc', 'custom']);
  assert.deepEqual(RM.robotSizeOptions(true).map(([v]) => v), ['log', 'helios', 'ftc', 'custom']);
  assert.equal(RM.robotSizeKey(RM.runInfo(helios)), 'eclipse.robotSize.v1:Helios');
  assert.equal(RM.robotSizeKey(RM.runInfo(log)), 'eclipse.robotSize.v1:default');
  assert.equal(RM.robotSizeKey({'robot.name': '  '}), 'eclipse.robotSize.v1:default');
  assert.deepEqual(RM.validRobotSize({choice: 'custom', length: '20', width: 16}), {choice: 'custom', length: 20, width: 16});
  assert.equal(RM.validRobotSize({choice: 'other'}), null);
  assert.equal(RM.customSize(0.4, 10), null);
  assert.equal(RM.customSize(10, 101), null);
  assert.ok(Math.abs(RM.outlineRadius(RM.HELIOS) - Math.hypot(9.39, 7.52)) < 1e-12);
});

// ---- Local path ----------------------------------------------------------------------------------------

test('raw Pinpoint path: paired X, Y and heading; the local view only without a field pose', () => {
  assert.equal(RM.rawTrack(log), null);                                        // no raw channels
  assert.equal(RM.defaultFieldView(RM.poseTrack(log.channel('/Odometry/Robot')), null), 'field');
  const both = RM.rawTrack(helios);
  assert.equal(RM.defaultFieldView(RM.poseTrack(helios.channel('/Odometry/Robot')), both), 'field');   // field wins
  const pose = RM.poseTrack(local.channel('/Odometry/Robot'));
  assert.equal(pose.validCount, 0);
  const raw = RM.rawTrack(local);
  assert.equal(RM.defaultFieldView(pose, raw), 'local');
  assert.equal(RM.defaultFieldView(pose, null), 'field');
  assert.equal(raw.validCount, raw.times.length);
  assert.equal(raw.times.length, 801);
  for (const i of [0, 100, 250, 400, 600, 800]) {
    const [x, y, h] = synthetic.rawAt(Math.round(i * synthetic.DT * 1000) / 1000);     // logged a few µs after the loop time
    assert.ok(Math.abs(raw.x[i] - x) < 1e-9 && Math.abs(raw.y[i] - y) < 1e-9 && Math.abs(raw.heading[i] - h) < 1e-9, 'sample ' + i);
  }
  // The Pinpoint frame: started at heading 90° on the field, so driving field +y is raw +x (forward).
  const at6 = RM.lastValid(raw, 6);
  assert.ok(at6.x > 50 && Math.abs(at6.y) < 1e-6 && Math.abs(at6.heading) < 1e-9);
  // Channels with different sample counts pair by time.
  const fake = {channel: name => ({
    '/Pinpoint/RawXIn': {times: [0, 1, 2], values: [0, 1, 2]},
    '/Pinpoint/RawYIn': {times: [0.5, 1.5], values: [10, 11]},
    '/Pinpoint/RawHeadingDeg': {times: [0], values: [5]},
  })[name]};
  const paired = RM.rawTrack(fake);
  assert.deepEqual([...paired.y], [10, 11, 11]);
  assert.deepEqual([...paired.heading], [5, 5, 5]);
  assert.deepEqual([...paired.valid], [1, 1, 1]);
});

test('local view: centred on the start, fits the path and the robot, inch grid through the start', () => {
  const raw = RM.rawTrack(local);
  const radius = RM.outlineRadius(RM.HELIOS);
  const view = RM.localView(raw, radius);
  assert.equal(view.cx, raw.x[0]);
  assert.equal(view.cy, raw.y[0]);
  let reach = 0;
  for (let i = 0; i < raw.times.length; i++) reach = Math.max(reach, Math.abs(raw.x[i] - view.cx), Math.abs(raw.y[i] - view.cy));
  assert.ok(view.span / 2 >= reach + radius + RM.LOCAL_MARGIN);
  assert.ok(view.span / 2 < reach + radius + RM.LOCAL_MARGIN + view.step);    // no more than one grid step spare
  assert.equal((view.span / 2) % view.step, 0);
  assert.ok(view.span / view.step <= 14);
  // A robot that never moved still gets a sensible square.
  const still = {times: [0, 1], x: [3, 3], y: [-2, -2], heading: [0, 0], valid: [1, 1]};
  assert.deepEqual(RM.localView(still, 0), {cx: 3, cy: -2, span: RM.LOCAL_MIN_SPAN, step: 6});
  assert.equal(RM.localView({times: [0], x: [NaN], y: [NaN], heading: [NaN], valid: [0]}), null);

  const tf = RM.localTransform({cx: 3, cy: -2, span: 48, step: 6}, {left: 48, top: 25, size: 480});
  assert.equal(tf.scale, 10);
  assert.deepEqual([tf.x(3), tf.y(-2)], [288, 265]);                          // the start is the centre
  assert.deepEqual([tf.x(3 + 24), tf.y(-2 + 24)], [528, 25]);                 // +x right, +y up
  assert.deepEqual([tf.x(3 - 24), tf.y(-2 - 24)], [48, 505]);
});

// Real QUAL2 logs from 2026-12-20 (not in the repository; set WPILOG_REAL to a folder holding them): a TeleOp
// on carpet with no field pose but a moving Pinpoint, and Park Auto 1 with a real field path. Both predate
// the robot.* keys, so they take the fallback outline.
function realLog(name, fallback) {
  for (const file of [process.env.WPILOG_REAL && path.join(process.env.WPILOG_REAL, name), fallback])
    if (file && fs.existsSync(file)) return WpiLog.parse(fs.readFileSync(file));
  return null;
}
const Q6A = '/tmp/q2runs/q6a/all/logs/';
const realTeleop = realLog('2026_12_20__22_38_29__Red_Alliance.wpilog', Q6A + '2026_12_20__22_38_29__Red_Alliance.wpilog');
const realAuto = realLog('2026_12_20__22_38_08__Red_Park_Auto_1_Qual_1.wpilog',
  Q6A + '2026_12_20__22_38_08__Red_Park_Auto_1_Qual_1.wpilog');

test('real TeleOp without a field pose opens in the local path view', {skip: !realTeleop && 'real log missing'}, () => {
  const pose = RM.poseTrack(realTeleop.channel('/Odometry/Robot'));
  const raw = RM.rawTrack(realTeleop);
  assert.equal(pose.validCount, 0);
  assert.equal(raw.validCount, raw.times.length);
  assert.equal(RM.defaultFieldView(pose, raw), 'local');
  const robot = RM.robotOutline(RM.runInfo(realTeleop), null);
  assert.equal(robot.choice, 'helios');
  assert.deepEqual(RM.robotSizeOptions(!!RM.outlineFromInfo(RM.runInfo(realTeleop))).map(([v]) => v), ['helios', 'ftc', 'custom']);
  const view = RM.localView(raw, RM.outlineRadius(robot.outline));
  assert.ok(Math.abs(view.cx) < 0.01 && Math.abs(view.cy) < 0.01);            // zeroed at INIT
  assert.ok(view.span >= 48 && view.span <= 84);                               // the path spans about 36 × 20 in
});

test('real Auto with a field path stays on the field', {skip: !realAuto && 'real log missing'}, () => {
  const pose = RM.poseTrack(realAuto.channel('/Odometry/Robot'));
  assert.ok(pose.validCount > 800);
  assert.equal(RM.rawTrack(realAuto), null);                                   // the raw channels are declared but empty
  assert.equal(RM.defaultFieldView(pose, RM.rawTrack(realAuto)), 'field');
  assert.equal(RM.robotOutline(RM.runInfo(realAuto), null).caption, 'Robot: Helios, 16.0 × 14.2 in (QUAL2 CAD)');
});

// ---- Axis labels ---------------------------------------------------------------------------------------

test('axis ticks: round steps, labels that always differ, offsets for huge values over a small span', () => {
  const cases = [[1797812646325000, 1797812661000000], [1797812646325000, 1797812743000000], [0.04999, 0.05001],
    [4499.9, 4500.1], [-1, 1], [0, 5000], [1e-5, 1.1e-5], [1e9, 1e9 + 3], [10.9, 11.4], [-2e-5, 2e-5], [0, 1e7],
    [12.1999, 12.2001], [1e20, 2e20], [0.0500030517578125, 12.199996948242188], [-4500.3, -4499.8]];
  for (const [lo, hi] of cases) for (const count of [2, 4, 8]) {
    const {ticks, base} = RM.axisTicks(lo, hi, count);
    const what = lo + '..' + hi + ' /' + count + ': ' + ticks.map(t => t.label).join(' ');
    assert.ok(ticks.length >= 2, what);
    assert.equal(new Set(ticks.map(t => t.label)).size, ticks.length, what);         // no two alike
    const slack = (hi - lo) * 1e-6;
    assert.ok(ticks.every(t => t.v >= lo - slack && t.v <= hi + slack), what);
    assert.ok(ticks.every(t => t.label.length <= RM.AXIS_CHARS), what);
    // Every label reads back as its value (from the base when there is one), to the step.
    const step = ticks[1].v - ticks[0].v;
    for (const t of ticks) assert.ok(Math.abs((base ? base.v + Number(t.label) : Number(t.label)) - t.v) < step / 100, what);
  }
  const epoch = RM.axisTicks(1797812646325000, 1797812661000000);
  assert.deepEqual(epoch.ticks.map(t => t.label), ['+0', '+5e6', '+1e7']);
  assert.deepEqual(epoch.base, {v: 1797812650000000, label: '1797812650000000'});
  assert.deepEqual(RM.axisTicks(4499.9, 4500.1, 2).ticks.map(t => t.label), ['4499.9', '4500.0', '4500.1']);
  assert.deepEqual(RM.axisTicks(4499.9, 4500.1).ticks.map(t => t.label), ['4499.90', '4499.95', '4500.00', '4500.05', '4500.10']);
  assert.deepEqual(RM.axisTicks(1797812490000000, 1797812598000000).ticks.map(t => t.label), ['+0', '+2e7', '+4e7', '+6e7', '+8e7']);
  assert.deepEqual(RM.axisTicks(1e-5, 1.1e-5).ticks.map(t => t.label), ['1e-5', '1.02e-5', '1.04e-5', '1.06e-5', '1.08e-5', '1.1e-5']);
  assert.deepEqual(RM.axisTicks(-1, 1).ticks.map(t => t.label), ['-1.0', '-0.5', '0', '0.5', '1.0']);
  assert.equal(RM.axisTicks(0, 5000).base, null);
  assert.deepEqual(RM.timeTicks(0, 26.3, 6).map(t => t.label), ['0 s', '5 s', '10 s', '15 s', '20 s', '25 s']);
  assert.deepEqual(RM.timeTicks(0, 0.2, 4).map(t => t.label), ['0 s', '0.05 s', '0.10 s', '0.15 s', '0.20 s']);
});

// Real QUAL2 logs from 2026-12-21 with the robot.* size and the DriverStation keys (WPILOG_REAL or ~/Downloads).
const DOWNLOADS = path.join(require('node:os').homedir(), 'Downloads', 'diaglib-logs', '');
const realTeleopDs = realLog('2026_12_21__00_24_06__Red_Alliance.wpilog', DOWNLOADS + '2026_12_21__00_24_06__Red_Alliance.wpilog');
const realAutoDs = realLog('2026_12_21__00_23_47__Red_Park_Auto_1_Qual_1.wpilog',
  DOWNLOADS + '2026_12_21__00_23_47__Red_Park_Auto_1_Qual_1.wpilog');

test('real TeleOp with DriverStation keys: enabled time, no DS charts, one Robot row', {skip: !realTeleopDs && 'real log missing'}, () => {
  const names = RM.graphable(realTeleopDs);
  assert.ok(names.includes('/DriverStation/Enabled') && names.includes('/SystemStats/EpochTimeMicros'));
  const titles = RM.defaultLayout(names).charts.map(c => c.title);
  assert.ok(!titles.includes('DriverStation') && !titles.includes('SystemStats') && titles.includes('Shot'));
  const enabled = RM.enabledIntervals(realTeleopDs);
  assert.equal(enabled.length, 1);
  assert.equal(enabled[0].auto, false);
  assert.ok(Math.abs(enabled[0].from - 6.38) < 0.01 && Math.abs(enabled[0].to - 26.34) < 0.01);
  const rows = RM.runInfoRows(realTeleopDs);
  assert.deepEqual(rows.find(([k]) => k === 'Robot'), ['Robot', 'Helios, 16.0 × 14.2 in (ahead 6.61, behind 9.39, left 7.52, right 6.69)']);
  assert.ok(!rows.some(([k]) => k.startsWith('robot.')));
  assert.deepEqual(rows.find(([k]) => k === 'Mode'), ['Mode', 'TELEOP']);
});

test('real Auto: its enabled time is Auto', {skip: !realAutoDs && 'real log missing'}, () => {
  const enabled = RM.enabledIntervals(realAutoDs);
  assert.equal(enabled.length, 1);
  assert.equal(enabled[0].auto, true);
});

test('readouts by unit: only the digits the measurement means; exact values stay for the tooltip', () => {
  const r = (v, unit, d) => RM.formatReading(v, unit, d);
  // The table: in 0.1; mm, ticks, ticks/s, rpm, Hz whole; deg, deg/s 0.1; deg/min 0.01; in/s 0.1; V, A 0.01;
  // ms 0.1; ns whole.
  assert.equal(r(23.4567, 'in'), '23.5 in');
  for (const unit of ['mm', 'ticks', 'ticks/s', 'rpm', 'Hz']) assert.equal(r(4499.62, unit), '4500 ' + unit);
  assert.equal(r(135.04, 'deg'), '135.0 deg');
  assert.equal(r(-12.36, 'deg/s'), '-12.4 deg/s');
  assert.equal(r(0.0123, 'deg/min'), '0.01 deg/min');
  assert.equal(r(31.25, 'in/s'), '31.3 in/s');
  assert.equal(r(12.8421, 'V'), '12.84 V');
  assert.equal(r(1.2345, 'A'), '1.23 A');
  assert.equal(r(19.2006, 'ms'), '19.2 ms');
  assert.equal(r(1450.6, 'ns'), '1451 ns');
  assert.equal(r(4500, 'RPM'), '4500 RPM', 'units in any case');
  // Smaller than the resolution: 0 with the unit, never -0.
  assert.equal(r(0.0000259, 'in'), '0.0 in');
  assert.equal(r(-0.0000259, 'in'), '0.0 in');
  assert.equal(r(-0.4, 'rpm'), '0 rpm');
  assert.equal(r(-0.004, 'V'), '0.00 V');
  // No unit or an unknown one: 3 significant digits after the float noise is trimmed; whole numbers whole.
  assert.equal(r(0.0500030517578125, ''), '0.05');
  assert.equal(r(12.199996948242188, ''), '12.2');
  assert.equal(r(0.0123456, ''), '0.0123');
  assert.equal(r(1.5707963, 'rad'), '1.57 rad');
  assert.equal(r(133485, ''), '133485');
  assert.equal(r(4499.34, 'furlongs'), '4499 furlongs');
  assert.equal(r(-0.00004, ''), '-0.00004', 'no unit: no resolution to round to');
  // A "decimals" hint wins over the unit.
  assert.equal(r(23.4567, 'in', 3), '23.457 in');
  assert.equal(r(4499.62, 'rpm', 1), '4499.6 rpm');
  assert.equal(r(0.0500030517578125, '', 4), '0.0500');
  assert.equal(r(-0.0001, 'in', 2), '0.00 in');
  assert.equal(r(7, '', '2'), '7.00', 'from JSON text too');
  // Not numbers: as before.
  assert.equal(r(true, ''), 'true');
  assert.equal(r('IDLE', ''), 'IDLE');
  assert.equal(r(undefined, 'in'), '—');
  assert.ok(Number.isNaN(Number(r(NaN, 'in').split(' ')[0])));
  assert.equal(RM.readingNumber(12.8421, 'V'), '12.84');
  assert.equal(RM.exactValue(0.0000259), '0.0000259');
});

test('axis ticks: no more decimals than the unit means unless the ticks need them to differ', () => {
  const labels = (lo, hi, d) => RM.axisTicks(lo, hi, 4, d).ticks.map(t => t.label);
  assert.deepEqual(labels(0, 1, null), ['0', '0.2', '0.4', '0.6', '0.8', '1.0']);
  assert.deepEqual(labels(0, 1, 0), ['0', '0.2', '0.4', '0.6', '0.8', '1.0'], 'rpm 0..1: whole numbers would repeat, so the decimals stay');
  assert.deepEqual(labels(0.001, 0.009, 1), ['0.002', '0.004', '0.006', '0.008'], 'in: 0.0 four times would not do');
  assert.deepEqual(labels(4499.2, 4499.8, 0), ['4499.2', '4499.4', '4499.6', '4499.8']);
  assert.deepEqual(labels(10, 50, 1), labels(10, 50, null), 'coarse steps are left alone');
  assert.equal(RM.axisDecimals([{unit: 'rpm', meta: {}}, {unit: 'V', meta: {}}]), 2);
  assert.equal(RM.axisDecimals([{unit: 'rpm', meta: {}}, {unit: '', meta: {}}]), null);
  assert.equal(RM.axisDecimals([{unit: '', meta: {decimals: 1}}]), 1);
});

test('the decimals hint comes from WPILOG metadata', () => {
  const {WpiLogWriter} = require('./support/wpilog-writer');
  const w = new WpiLogWriter('{}');
  const id = w.start('/Turret/AngleDeg', 'double', '{"unit":"deg","policy":"every loop","decimals":2}', 0);
  w.double(id, 12.3456, 1);
  const c = WpiLog.parse(w.bytes()).channel('/Turret/AngleDeg');
  assert.equal(RM.formatReading(c.last, c.unit, c.meta.decimals), '12.35 deg');
});

test('default charts: a big group whose channels share a second level is split one level deeper', () => {
  const init = ['/Init/Pinpoint/Status', '/Init/Pinpoint/Ok', '/Init/Pinpoint/HoldS', '/Init/Pinpoint/YawScalar',
    '/Init/StartPose/X', '/Init/StartPose/Y', '/Init/StartPose/Heading', '/Init/StartPose/Source', '/Init/Done'];
  const names = [...init, '/Shot/RpmTarget', '/Shot/RpmActual', '/Robot/LoopMs'];
  const layout = RM.defaultLayout(names);
  assert.deepEqual(layout.charts.map(c => [c.title, c.channels.length]),
    [['Init/Pinpoint', 4], ['Init/StartPose', 4], ['Init', 1], ['Shot', 2], ['Robot', 1]]);
  // Small groups stay whole even with a second level.
  assert.deepEqual(RM.defaultLayout(['/A/B/C', '/A/B/D', '/A/E']).charts.map(c => c.title), ['A']);
  // A layout saved before the split keeps its Init chart; new Init channels join it.
  const before = RM.defaultLayout(['/Init/Done', '/Shot/RpmTarget']);
  const merged = RM.mergeLayout(before, names);
  assert.deepEqual(merged.charts.map(c => c.title), ['Init', 'Shot', 'Robot']);
  assert.equal(merged.charts[0].channels.length, 9);
  // Without one, new channels get their sub-chart.
  const fresh = RM.mergeLayout(RM.defaultLayout(['/Shot/RpmTarget']), names);
  assert.deepEqual(fresh.charts.map(c => c.title), ['Shot', 'Init/Pinpoint', 'Init/StartPose', 'Init', 'Robot']);
});
