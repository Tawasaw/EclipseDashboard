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

test('a broken saved layout falls back to the default', () => {
  const names = RM.graphable(log);
  for (const bad of [null, 'x', {charts: []}, {format: RM.LAYOUT_FORMAT, charts: [{title: 3, channels: []}]},
    {format: RM.LAYOUT_FORMAT, charts: [{title: 'a', channels: [1]}]}])
    assert.deepEqual(RM.mergeLayout(bad, names), RM.defaultLayout(names));
  assert.equal(RM.layoutKey({opMode: 'Red Alliance'}), 'eclipse.layout.v1:Red Alliance');
  assert.equal(RM.layoutKey(null), 'eclipse.layout.v1:default');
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
  assert.equal(RM.formatValue(NaN, 'deg'), 'NaN deg');
  assert.equal(RM.formatValue(1 / 3, 'in'), '0.333333 in');
  assert.equal(RM.formatValue(9223372036854775807n), '9223372036854775807');
  assert.equal(RM.formatValue(true), 'true');
  assert.equal(RM.formatValue([1.5, -2.5]), '[1.5, -2.5]');
  assert.equal(RM.formatValue(Uint8Array.of(1, 2)), '2 bytes');
});
