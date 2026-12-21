'use strict';
// AdvantageScope layout files as EclipseDashboard's layout format (web/as-layout.js), and the planned path
// (struct:Pose2d[]) in logs and live.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AS = require('../web/as-layout.js');
const RM = require('../web/replay-model.js');
const WpiLog = require('../web/wpilog.js');
const LM = require('../web/live-model.js');
const synthetic = require('./support/synthetic-auto');

// QUAL2's layout, exported by AdvantageScope 26.0.2 (doc/advantagescope/shooter_rpm.json in the QUAL2 repo).
const FIXTURE = path.join(__dirname, 'data', 'advantagescope-shooter_rpm.json');
const QUAL2 = path.join(process.env.HOME ?? '', 'git-personal/robotics/30618-BIOBUZZ-QUAL2/doc/advantagescope/shooter_rpm.json');
const shooter = () => JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const withoutExtra = file => { const copy = JSON.parse(JSON.stringify(file)); delete copy[AS.EXTRA]; return copy; };
const TYPES = {'/Shot/RpmTarget': 'double', '/Shot/RpmActual': 'double', '/Robot/LoopMs': 'double', '/Pinpoint/Status': 'string',
  '/Shot/FeedPhase': 'string', '/Shot/Ready': 'boolean', '/Turret/AngleDeg': 'double'};

test('the QUAL2 layout reads as one chart; the 2D Field, 3D Field, Video and Mechanism tabs are kept', () => {
  const layout = AS.fromAdvantageScope(shooter());
  assert.equal(layout.charts.length, 1);
  const chart = layout.charts[0];
  assert.equal(chart.title, 'Line Graph');
  assert.deepEqual(chart.channels, ['/Shot/RpmTarget', '/Shot/RpmActual', '/Robot/LoopMs', '/Pinpoint/Status', '/Shot/FeedPhase']);
  assert.deepEqual(chart.hidden, ['/Robot/LoopMs']);            // visible: false in AdvantageScope
  assert.equal(chart.uuid, 'plqjuyo1dhufaumnt9mjd48csbcuehia');
  assert.deepEqual(layout.field, {pose: null, path: null});    // its 2D Field has no sources
  assert.equal(layout.fixed, true, 'made in AdvantageScope: new channels do not get charts');
  assert.ok(RM.validLayout(layout));
  assert.equal(RM.mergeLayout(layout, ['/Shot/RpmTarget', '/Brand/New']).charts.length, 1);
});

test('round trip: import then export gives the same file plus our extras (the real QUAL2 file too)', () => {
  for (const file of [FIXTURE, QUAL2]) {
    if (!fs.existsSync(file)) continue;
    const original = JSON.parse(fs.readFileSync(file, 'utf8'));
    const layout = RM.mergeLayout(AS.fromAdvantageScope(original), Object.keys(TYPES));
    const out = AS.toAdvantageScope(layout, TYPES);
    assert.deepEqual(withoutExtra(out), original, file);
    assert.deepEqual(out[AS.EXTRA], {version: 1, known: null, charts: {plqjuyo1dhufaumnt9mjd48csbcuehia: {size: 'standard'}}});
    // And again: stable.
    assert.deepEqual(AS.toAdvantageScope(AS.fromAdvantageScope(out), TYPES), out);
  }
});

test('edits map back onto the AdvantageScope tabs: added, removed, hidden, retitled, resized, new charts', () => {
  const original = shooter();
  const layout = AS.fromAdvantageScope(original);
  const chart = layout.charts[0];
  chart.channels = chart.channels.filter(n => n !== '/Pinpoint/Status');      // both of its stripes go
  chart.channels.push('/Shot/Ready', '/Turret/AngleDeg');
  chart.hidden = ['/Shot/RpmActual'];                                         // LoopMs shown again, RpmActual hidden
  chart.title = 'Shooter';
  chart.size = 'wide';
  layout.charts.unshift({title: 'Turret', channels: ['/Turret/AngleDeg'], size: 'tall'});
  layout.field = {pose: '/Odometry/Robot', path: '/Auto/Path'};
  const out = AS.toAdvantageScope(layout, TYPES);
  const tabs = out.hubs[0].state.tabs.tabs;
  assert.deepEqual(tabs.map(t => t.type), [0, 2, 7, 10, 3, 1, 1], 'Line Graph places filled in order, the rest kept');
  const [first, second] = tabs.filter(t => t.type === 1);
  assert.equal(first.title, 'Turret');
  assert.equal(first.controllerUUID, layout.charts[0].uuid);
  assert.equal(first.controller.leftSources[0].logKey, '/Turret/AngleDeg');
  assert.deepEqual(first.controller.leftSources[0].options, {color: '#2b66a2', size: 'normal'});
  assert.equal(second.title, 'Shooter');
  assert.equal(second.controllerUUID, 'plqjuyo1dhufaumnt9mjd48csbcuehia');
  const c = second.controller;
  assert.deepEqual(c.leftSources.map(s => [s.logKey, s.visible]), [['/Shot/RpmTarget', true], ['/Shot/RpmActual', false], ['/Turret/AngleDeg', true]]);
  assert.deepEqual(c.rightSources.map(s => [s.logKey, s.visible]), [['/Robot/LoopMs', true]]);
  assert.deepEqual(c.discreteSources.map(s => [s.type, s.logKey, s.logType]), [['stripes', '/Shot/FeedPhase', 'String'], ['stripes', '/Shot/Ready', 'Boolean']]);
  assert.equal(c.leftFilter, 0, 'controller keys we do not use are kept');
  const field = tabs[1].controller;
  assert.equal(field.field, 'FRC:Evergreen');
  assert.deepEqual(field.sources.map(s => [s.type, s.logKey, s.logType]), [['robot', '/Odometry/Robot', 'Pose2d'], ['trajectory', '/Auto/Path', 'Pose2d[]']]);
  assert.deepEqual(tabs[4], original.hubs[0].state.tabs.tabs[4], '3D Field untouched');
  assert.deepEqual(out[AS.EXTRA].charts[layout.charts[0].uuid], {size: 'tall'});
  assert.deepEqual(out[AS.EXTRA].charts.plqjuyo1dhufaumnt9mjd48csbcuehia, {size: 'wide', order: chart.channels},
    'our legend order kept where it differs from AdvantageScope\'s');
  // Back in: the same charts.
  const again = AS.fromAdvantageScope(out);
  assert.deepEqual(again.charts.map(x => [x.title, x.channels, x.size, x.hidden]), [
    ['Turret', ['/Turret/AngleDeg'], 'tall', []],
    ['Shooter', ['/Shot/RpmTarget', '/Shot/RpmActual', '/Robot/LoopMs', '/Shot/FeedPhase', '/Shot/Ready', '/Turret/AngleDeg'], 'wide', ['/Shot/RpmActual']]]);
  assert.deepEqual(again.field, {pose: '/Odometry/Robot', path: '/Auto/Path'});
  // Removing the chart removes its tab.
  layout.charts.pop();
  assert.equal(AS.toAdvantageScope(layout, TYPES).hubs[0].state.tabs.tabs.filter(t => t.type === 1).length, 1);
});

test('our own layout (default groups) exports as an AdvantageScope file and reads back the same', () => {
  const log = WpiLog.parse(fs.readFileSync(path.join(__dirname, 'data', 'synthetic-path.wpilog')));
  const names = RM.graphable(log);
  const layout = RM.defaultLayout(names);
  layout.charts[0].size = 'large';
  const types = new Map([...log.channels.values()].map(c => [c.name, c.type]));
  const fields = RM.fieldSources(log, null);
  const out = AS.toAdvantageScope(layout, types, fields);
  assert.ok(AS.isAdvantageScope(out));
  assert.equal(out.version, AS.AS_VERSION);
  const tabs = out.hubs[0].state.tabs.tabs;
  assert.equal(tabs[0].type, 0, 'the documentation tab first, as AdvantageScope always has');
  assert.deepEqual(tabs.filter(t => t.type === 1).map(t => t.title), layout.charts.map(c => c.title));
  assert.equal(out.hubs[0].state.tabs.selected, 1);
  const robot = tabs.find(t => t.type === 2).controller.sources;
  assert.deepEqual(robot.map(s => s.logKey), ['/Odometry/Robot', '/Auto/Path']);
  // Every tab has the keys AdvantageScope's Tabs.restoreState reads.
  for (const t of tabs) for (const k of ['type', 'title', 'controller', 'controllerUUID', 'renderer', 'controlsHeight']) assert.ok(k in t, k);
  const back = RM.mergeLayout(AS.fromAdvantageScope(JSON.parse(AS.layoutText(out))), names);
  assert.equal(back.fixed, undefined);
  assert.deepEqual(back.charts.map(c => [c.title, c.channels, c.size]), layout.charts.map(c => [c.title, c.channels, c.size]));
  assert.deepEqual(back.known, layout.known);
  // Not AdvantageScope files.
  assert.throws(() => AS.fromAdvantageScope({layout: []}), /old AdvantageScope layout/);
  assert.throws(() => AS.fromAdvantageScope({charts: []}), /not an AdvantageScope layout/);
});

test('the planned path: struct:Pose2d[] read from a log, chosen as the field path, in inches at each time', () => {
  const log = WpiLog.parse(fs.readFileSync(path.join(__dirname, 'data', 'synthetic-path.wpilog')));
  assert.deepEqual(Buffer.from(synthetic.build(synthetic.VARIANTS['synthetic-path.wpilog'])),
    fs.readFileSync(path.join(__dirname, 'data', 'synthetic-path.wpilog')), 'regenerate with: node test/support/synthetic-auto.js test/data');
  const c = log.channel('/Auto/Path');
  assert.equal(c.type, 'struct:Pose2d[]');
  assert.equal(c.values.length, 2);
  assert.equal(c.values[0].length, synthetic.ROUTE.length);
  assert.deepEqual(RM.fieldSources(log, null), {pose: '/Odometry/Robot', path: '/Auto/Path'});
  assert.deepEqual(RM.fieldSources(log, {pose: '/Auto/Target', path: '/Nope'}), {pose: '/Auto/Target', path: '/Auto/Path'});
  assert.deepEqual(RM.pathAt(c, 1), []);
  const start = RM.pathAt(c, 3);
  assert.equal(start.length, synthetic.ROUTE.length);
  assert.ok(Math.abs(start[0].x - 56) < 1e-9 && Math.abs(start[0].heading - 90) < 1e-9);
  assert.equal(RM.pathAt(c, 20).length, synthetic.ROUTE.filter(([t]) => t >= synthetic.REPLAN_AT).length);
  assert.equal(RM.formatValue(c.values[0]), synthetic.ROUTE.length + ' poses');
  assert.equal(RM.graphKind(c.type), null, 'not charted');
  // Live: the same from DATA text.
  const run = new LM.LiveRun({file: 'x.wpilog'});
  run.describe([{name: '/Auto/Path', type: 'struct:Pose2d[]'}, {name: '/Odometry/Robot', type: 'struct:Pose2d'}]);
  run.data(['1000000', '1.4224;0.2032;1.5707963267948966|1.4224;1.524;1.5707963267948966', '1.4224;0.2032;1.57']);
  assert.deepEqual(RM.fieldSources(run, null), {pose: '/Odometry/Robot', path: '/Auto/Path'});
  assert.deepEqual(RM.pathAt(run.channel('/Auto/Path'), 1).map(p => [Math.round(p.x), Math.round(p.y)]), [[56, 8], [56, 60]]);
});
