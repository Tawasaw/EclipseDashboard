'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const WpiLog = require('../web/wpilog.js');
const {WpiLogWriter} = require('./support/wpilog-writer');
const synthetic = require('./support/synthetic-auto');

const data = name => fs.readFileSync(path.join(__dirname, 'data', name));
const golden = data('all-types.wpilog');

// Real robot logs (QUAL2 TeleOp, 2026-12-20). Not in the repository (2 MB each): set WPILOG_REAL to a
// folder holding them, or leave them at the paths below; the tests skip when they are missing.
const REAL_TELEOP = '2026_12_20__20_34_57__Red_Alliance.wpilog';
const REAL_HEADING = '2026_12_20__21_29_35__Red_Alliance.wpilog';
function realLog(name, fallback) {
  for (const file of [process.env.WPILOG_REAL && path.join(process.env.WPILOG_REAL, name), fallback])
    if (file && fs.existsSync(file)) return fs.readFileSync(file);
  return null;
}
const teleop = realLog(REAL_TELEOP, '/tmp/q2runs/after/' + REAL_TELEOP);
const heading = realLog(REAL_HEADING, '/tmp/q2runs/heading/2b/logs/' + REAL_HEADING);

test('golden file (diaglib WpiLogWriterTest.allTypes): header and run info', () => {
  const log = WpiLog.parse(golden);
  assert.equal(log.version, 0x0100);
  assert.equal(log.header, '{"diaglib":"golden","opMode":"Golden"}');
  assert.deepEqual(log.info, {diaglib: 'golden', opMode: 'Golden'});
  assert.equal(log.truncated, false);
  assert.equal(log.skipped, 0);
  assert.equal(log.bytesRead, golden.length);
  assert.deepEqual([...log.channels.keys()], ['/Shot/Ready', '/Auto/Step', '/F', '/Turret/TargetDeg', '/Events', '/DA', '/IA',
    '/BA', '/SA', '/.schema/struct:Translation2d', '/.schema/struct:Rotation2d', '/.schema/struct:Pose2d', '/Odometry/Robot']);
});

test('golden file: every type reads back exactly as written', () => {
  const log = WpiLog.parse(golden);
  const ch = name => log.channel(name);
  assert.equal(ch('/Shot/Ready').type, 'boolean');
  assert.deepEqual(ch('/Shot/Ready').meta, {unit: '', policy: 'on change'});
  assert.deepEqual(ch('/Shot/Ready').values, [true, false, true]);
  assert.deepEqual(ch('/Shot/Ready').times, [0.02, 0.04, 0.06]);
  assert.deepEqual(ch('/Auto/Step').values, [0, -1, -2]);
  assert.equal(ch('/Auto/Step').metadata, '');
  assert.deepEqual(ch('/F').values, [0.5, 1.5, 2.5]);
  assert.equal(ch('/Turret/TargetDeg').unit, 'deg');
  assert.deepEqual(ch('/Turret/TargetDeg').values, [0, 12.5, 25, 99]);
  assert.deepEqual(ch('/Turret/TargetDeg').times, [0.02, 0.04, 0.06, 0x1_0000_0000 / 1e6]);   // a 5-byte timestamp
  assert.equal(ch('/Turret/TargetDeg').finish, 0x1_0000_0001 / 1e6);
  assert.equal(ch('/Turret/TargetDeg').start, 0.001);
  assert.equal(ch('/Shot/Ready').finish, null);
  assert.deepEqual(ch('/Events').values, ['Support: pose reset — ünïcode']);
  assert.deepEqual(ch('/Events').times, [0.07]);
  assert.deepEqual(ch('/DA').values, [[1.5, -2.5]]);
  assert.deepEqual(ch('/IA').values, [[1, -1, 9223372036854775807n]]);    // Long.MAX_VALUE stays exact as a BigInt
  assert.deepEqual(ch('/BA').values, [[true, false]]);
  assert.deepEqual(ch('/SA').values, [['a', '', 'ccc']]);
  assert.equal(ch('/.schema/struct:Pose2d').type, 'structschema');
  assert.deepEqual(ch('/.schema/struct:Translation2d').values, ['double x;double y']);
  assert.deepEqual([...log.schemas], [['Translation2d', 'double x;double y'], ['Rotation2d', 'double value'],
    ['Pose2d', 'Translation2d translation;Rotation2d rotation']]);
  const pose = ch('/Odometry/Robot');
  assert.equal(pose.type, 'struct:Pose2d');
  assert.equal(pose.unit, 'm');
  assert.deepEqual(pose.values, [1, 2, 3].map(x => ({x, y: 2, heading: Math.PI / 2})));
  assert.equal(log.start, 0.001);
  assert.equal(log.end, 0x1_0000_0000 / 1e6);
  assert.equal(pose.valueAt(0.05).x, 2);
  assert.equal(pose.valueAt(0.01), undefined);
  assert.equal(pose.group, 'Odometry');
});

test('a file cut at any byte reads up to its last whole record', () => {
  const full = WpiLog.parse(golden);
  const extra = golden.readUInt32LE(8);
  let cutMidRecord = 0;
  for (let n = 12 + extra; n < golden.length; n++) {
    const log = WpiLog.parse(golden.subarray(0, n));
    if (log.truncated) cutMidRecord++;
    assert.ok(log.bytesRead <= n);
    for (const [name, channel] of log.channels) {
      const whole = full.channel(name);
      assert.deepEqual(channel.values, whole.values.slice(0, channel.values.length), name + ' at ' + n);
      assert.deepEqual(channel.times, whole.times.slice(0, channel.times.length));
    }
    // Cut exactly between records: nothing lost, nothing flagged.
    if (!log.truncated) assert.equal(log.bytesRead, n);
  }
  assert.ok(cutMidRecord > golden.length / 2);
});

test('a cut-off robot log (first 64 KiB of a real TeleOp) still opens', () => {
  const log = WpiLog.parse(data('teleop-cut.wpilog'));
  assert.equal(log.truncated, true);
  assert.equal(log.info.opMode, 'Red Alliance');
  assert.deepEqual(log.channel('/Robot/Phase').values, ['INIT', 'RUN']);
  assert.ok(log.channel('/Robot/LoopMs').values.length > 100);
  assert.equal(log.channel('/Logger/Values'), undefined);     // the STOP summary never got written
  if (teleop) {
    const full = WpiLog.parse(teleop);
    for (const [name, channel] of log.channels)
      assert.deepEqual(channel.values.slice(0, 50), full.channel(name).values.slice(0, Math.min(50, channel.values.length)));
  }
});

test('not a WPILOG, a cut header and an unknown version are refused', () => {
  assert.throws(() => WpiLog.parse(Buffer.from('capture_ms,a\n1,2\n')), /Not a WPILOG/);
  assert.throws(() => WpiLog.parse(golden.subarray(0, 20)), /header is cut off/);
  const v2 = Buffer.from(golden);
  v2.writeUInt16LE(0x0200, 6);
  assert.throws(() => WpiLog.parse(v2), /version 2\.0/);
  assert.equal(WpiLog.parse(golden.subarray(0, 12 + golden.readUInt32LE(8))).channels.size, 0);
});

test('writer round trip: NaN, metadata changes, finish and id reuse, other structs, long timestamps', () => {
  const w = new WpiLogWriter('not json');
  const d = w.start('/A/D', 'double', '{"unit":"in"}', 1);
  w.double(d, NaN, 10);
  w.double(d, -0, 11);
  w.double(d, Infinity, 12);
  w.setMetadata(d, '{"unit":"mm"}', 13);
  const s = w.start('/A/S', 'string', '', 14);
  w.string(s, '', 15);
  w.finish(s, 16);
  w.string(s, 'after finish (dropped)', 17);
  w.schema('Translation2d', 'double x;double y', 18);
  w.schema('Flags', 'bool ready;int16 n[2];uint8 m', 18);
  const tr = w.start('/A/T', 'struct:Translation2d[]', '', 19);
  w.doubles(tr, [1, 2, 3, 4], 20);
  const fl = w.start('/A/Flags', 'struct:Flags', '', 21);
  w.record(fl, 22, Uint8Array.of(1, 0xff, 0xff, 2, 0, 7));
  const unknown = w.start('/A/U', 'struct:Missing', '', 23);
  w.record(unknown, 24, Uint8Array.of(9, 8));
  const big = 2 ** 40 + 5;
  w.double(d, 1, big);
  w.record(99, 25, Uint8Array.of(1));       // a value for an entry that was never started
  const log = WpiLog.parse(w.bytes());
  assert.equal(log.info, null);
  assert.equal(log.header, 'not json');
  const ch = log.channel('/A/D');
  assert.ok(Number.isNaN(ch.values[0]));
  assert.ok(Object.is(ch.values[1], -0));
  assert.equal(ch.values[2], Infinity);
  assert.equal(ch.unit, 'mm');
  assert.equal(ch.times.at(-1), big / 1e6);
  assert.deepEqual(log.channel('/A/S').values, ['']);
  assert.equal(log.channel('/A/S').finish, 16e-6);
  assert.deepEqual(log.channel('/A/T').values, [[{x: 1, y: 2}, {x: 3, y: 4}]]);
  assert.deepEqual(log.channel('/A/Flags').values, [{ready: true, n: [-1, 2], m: 7}]);
  assert.deepEqual([...log.channel('/A/U').values[0]], [9, 8]);    // raw bytes when the schema is unknown
  assert.equal(log.skipped, 2);
});

test('synthetic Auto in test/data matches its generator and has a moving pose', () => {
  const bytes = synthetic.build();
  assert.deepEqual(Buffer.from(bytes), data('synthetic-auto.wpilog'),
    'regenerate with: node test/support/synthetic-auto.js test/data');
  const log = WpiLog.parse(bytes);
  assert.equal(log.info.opMode, 'Synthetic Auto');
  assert.deepEqual(log.channel('/Robot/Phase').values, ['INIT', 'RUN', 'STOP']);
  const pose = log.channel('/Odometry/Robot');
  const valid = pose.values.filter(p => Number.isFinite(p.x));
  assert.ok(valid.length > 700 && valid.length < pose.values.length);
  const first = valid[0];
  assert.ok(Math.abs(first.x / 0.0254 - 56) < 1e-9 && Math.abs(first.y / 0.0254 - 8) < 1e-9);
  assert.ok(log.channel('/Auto/Target').values.length >= 4);
  assert.ok(log.channel('/Events').values.some(e => e.startsWith('Shot: fired')));
});

test('real TeleOp log: driving and shots, pose NaN all run, every counted value read', {skip: !teleop && 'real log missing'}, () => {
  const log = WpiLog.parse(teleop);
  assert.equal(log.truncated, false);
  assert.equal(log.skipped, 0);
  assert.deepEqual(log.info, {diaglib: '1.0.0-dev', opMode: 'Red Alliance', started: '2026-12-20T20:34:57.226+0000',
    alliance: 'RED', build: '2bc82a4488f6', git: '5f4114b5ca10', tree: 'clean', program: 'QUAL2'});
  assert.equal(log.metadata.build, '2bc82a4488f6');
  assert.deepEqual(log.channel('/Robot/Phase').values, ['INIT', 'RUN', 'STOP']);
  const pose = log.channel('/Odometry/Robot');
  assert.equal(pose.values.length, 14742);
  assert.ok(pose.values.every(p => Number.isNaN(p.x) && Number.isNaN(p.y) && Number.isNaN(p.heading)));
  assert.equal(log.channel('/Shot/FeedPhase').values.filter(v => v === 'FEEDING').length, 4);
  assert.equal(log.channel('/Shot/RpmTarget').last, 4500);
  assert.equal(log.channel('/Logger/Dropped').last, 0);
  assert.equal(log.channel('/Robot/LoopMs').unit, 'ms');
  // The robot counted every value it queued before the STOP summary: the 4 /Logger values and the STOP event come after.
  let values = 0;
  for (const c of log.channels.values()) if (!c.name.startsWith('/.schema/')) values += c.values.length;
  assert.equal(values - 5, log.channel('/Logger/Values').last);
  assert.match(log.channel('/Events').last, /^STOP: 133485 values, 0 dropped/);
});

test('real heading-check log reads completely', {skip: !heading && 'real log missing'}, () => {
  const log = WpiLog.parse(heading);
  assert.equal(log.truncated, false);
  assert.equal(log.info.git, '94184cb0f453');
  assert.equal(log.channel('/Pinpoint/RawHeadingDeg').unit, 'deg');
  let values = 0;
  for (const c of log.channels.values()) if (!c.name.startsWith('/.schema/')) values += c.values.length;
  assert.equal(values - 5, log.channel('/Logger/Values').last);
});

test('synthetic Helios and local-path logs match their generator', () => {
  for (const [name, options] of Object.entries(synthetic.VARIANTS)) {
    assert.deepEqual(Buffer.from(synthetic.build(options)), data(name), 'regenerate with: node test/support/synthetic-auto.js test/data');
  }
  const helios = WpiLog.parse(data('synthetic-helios.wpilog'));
  assert.equal(helios.info['robot.name'], 'Helios');
  assert.equal(helios.metadata['robot.aheadIn'], '6.61');
  assert.equal(helios.channel('/Pinpoint/RawXIn').unit, 'in');
  const local = WpiLog.parse(data('synthetic-local.wpilog'));
  assert.ok(local.channel('/Odometry/Robot').values.every(p => Number.isNaN(p.x)));
  assert.equal(local.channel('/Auto/Target').values.length, 0);
});
