'use strict';
// The viewer: the robot's match logs (.wpilog, diaglib MatchLog, AdvantageScope's format) and live data from
// the robot (live.js) in the same panels: the run information, the pose on the field, an events timeline and
// graphs, with a time slider (playback for recordings; pause and scrub back through the buffer live).
// Reading is in wpilog.js, the layout/events/pose logic in replay-model.js, the live link in live-model.js.
//
// A "run" here is what one panel set shows: {name, log, info, phases, enabled, events, pose, raw, target,
// view, graphable, t0}. `log` is a parsed WPILOG, or live a LiveRun with the same shape (channels,
// channel(name), start, end, info). t0 is where the slider starts: 0 for a recording, the oldest buffered
// sample live.
const RM = window.ReplayModel;
const replay = {mode: 'replay', runs: [], run: null, t: 0, timer: null, lastTick: 0, layout: null, charts: [],
  hidden: new Map(), follow: true};
const PHASE_COLORS = {INIT: '#dfe6ea', RUN: '#cfe8dc', STOP: '#f3d9cf'};
const KIND_COLORS = {fault: '#b63a19', shot: '#007b63', phase: '#142d31', '': '#6a7f83'};
const BAND_TINTS = ['#cfe8dc', '#f6dccb', '#d6e0f6', '#ecd6e7', '#efe4c4', '#d2e7ec'];
// Chart backgrounds while the robot is enabled (/DriverStation/Enabled), tinted for Auto (/DriverStation/Autonomous).
const ENABLED_SHADE = 'rgba(0, 123, 99, 0.08)', AUTO_SHADE = 'rgba(214, 140, 20, 0.11)';
const SIZES = [['Standard', 'standard', false, false], ['Wide', 'wide', true, false], ['Tall', 'tall', false, true],
  ['Wide and tall', 'large', true, true]];

// ---- Opening files ------------------------------------------------------------------------------------

async function readFiles(fileList) {
  return Promise.all([...fileList].map(async file => ({name: file.name, bytes: await file.arrayBuffer()})));
}

/** Opens recordings: [{name, bytes}] (bytes: an ArrayBuffer or typed array). With `add`, keeps the open ones. */
function openRecordings(list, add = false) {
  const errors = [], opened = [];
  for (const {name, bytes} of list) {
    try {
      opened.push(prepareRun(name, bytes));
    } catch (e) {
      errors.push(name + ': ' + e.message);
    }
  }
  if (!opened.length) {
    const message = errors.join(' · ') || 'No file selected';
    if (replay.run) notifyReplay(message); else $('failure').textContent = message;
    return false;
  }
  if (!add) replay.runs = [];
  for (const run of opened) {
    const same = replay.runs.findIndex(r => r.name === run.name);
    if (same >= 0) replay.runs[same] = run; else replay.runs.push(run);
  }
  replay.runs.sort((a, b) => a.name.localeCompare(b.name));
  showReplay();
  $('replayRun').replaceChildren(...replay.runs.map((r, i) =>
    new Option(r.name + (r.log.info?.opMode ? ' · ' + r.log.info.opMode : ''), i)));
  $('replayRun').hidden = replay.runs.length < 2;
  selectRun(replay.runs.indexOf(opened[0]));
  notifyReplay(errors.join(' · '));
  return true;
}
window.openRecordings = openRecordings;

function prepareRun(name, bytes) {
  const log = WpiLog.parse(bytes);
  if (!log.channels.size) throw Error('no channels in this log');
  const robot = log.channel('/Odometry/Robot');
  const target = log.channel('/Auto/Target');
  const isPose = c => c && c.type === 'struct:Pose2d';
  const pose = isPose(robot) ? RM.poseTrack(robot) : null, raw = RM.rawTrack(log);
  return {
    name, log, size: log.bytes, t0: 0,
    info: RM.runInfo(log),
    phases: RM.phasesOf(log),
    enabled: RM.enabledIntervals(log),           // [{from, to, auto}]: shaded on every chart
    events: RM.eventsOf(log),
    pose, raw,
    view: RM.defaultFieldView(pose, raw),        // 'field' or 'local' (the raw Pinpoint path)
    target: isPose(target) ? RM.poseTrack(target) : null,
    graphable: RM.graphable(log),
  };
}

/** Shows the viewer for recordings or live data ('replay' or 'live'). */
function setViewerMode(mode) {
  if (replay.mode !== mode) pauseReplay();
  replay.mode = mode;
  session++;
  $('setup').hidden = true;
  $('replay').hidden = false;
  $('replay').classList.toggle('live', mode === 'live');
  $('failure').textContent = '';
  $('replayClose').textContent = mode === 'live' ? 'Disconnect' : 'Close recording';
  $('backToLive').hidden = mode === 'live' || !window.liveConnected?.();
  $('replayWindow').value = mode === 'live' ? (replay.liveWindow ?? '15') : (replay.replayWindow ?? 'all');
  showTransport();
}

function showReplay() {
  if (replay.mode === 'live') replay.liveWindow = $('replayWindow').value;
  setViewerMode('replay');
}

function closeReplay() {
  pauseReplay();
  replay.runs = [];
  replay.run = null;
  replay.charts = [];
  $('replayGrid').replaceChildren();
  if (window.liveConnected?.()) return window.backToLive();
  $('replay').hidden = true;
  setup();
}

function notifyReplay(message) {
  $('replayNotice').textContent = message || '';
}

async function openChosen(event, add) {
  const files = event.target.files;
  try {
    if (files.length) openRecordings(await readFiles(files), add);
  } catch (e) {
    if (add) notifyReplay(e.message); else $('failure').textContent = e.message;
  } finally {
    event.target.value = '';
  }
}

/** On macOS the desktop app picks files itself (Backend.pickFiles): `open` gets the chosen paths. */
function pickWithBackend(input, kind, open) {
  input.addEventListener('click', async event => {
    if (!window.Backend?.pickFiles) return;
    event.preventDefault();
    const paths = await window.Backend.pickFiles(kind).catch(e => { notifyReplay(String(e?.message ?? e)); return null; });
    if (paths?.length) await open(paths);
  });
}
const baseName = path => path.split(/[\\/]/).pop();
async function openPaths(paths, add) {
  try {
    const list = await Promise.all(paths.map(async path => ({name: baseName(path), bytes: await window.Backend.readLog(path)})));
    openRecordings(list, add);
  } catch (e) {
    const message = String(e?.message ?? e);
    if (add) notifyReplay(message); else $('failure').textContent = message;
  }
}
$('matchFile').onchange = event => openChosen(event, false);
$('replayAdd').onchange = event => openChosen(event, true);
pickWithBackend($('matchFile'), 'wpilog', paths => openPaths(paths, false));
pickWithBackend($('replayAdd'), 'wpilog', paths => openPaths(paths, true));
$('replayClose').onclick = () => replay.mode === 'live' ? window.disconnectLive() : closeReplay();
$('backToLive').onclick = () => { replay.replayWindow = $('replayWindow').value; window.backToLive(); };
$('replayRun').onchange = () => selectRun(Number($('replayRun').value));

// ---- One run ------------------------------------------------------------------------------------------

function selectRun(index) {
  pauseReplay();
  const run = replay.run = replay.runs[index];
  $('replayRun').value = String(index);
  $('replayName').textContent = run.name;
  $('replayPosition').max = String(run.log.end);
  replay.t = run.log.end;
  showRunInfo(run);
  replay.layout = loadLayout(run);
  applyFieldSources(run);
  showFieldControls(run);
  showEvents();
  buildCharts();
  $('enabledNote').hidden = !run.enabled.length;
  $('replaySignals').open = false;
  window.scrollTo(0, 0);
  drawReplay();
}

/**
 * Live (live.js): shows a run that is still filling. `fresh`: a different run than the one shown (or the
 * first, or after a recording): everything is rebuilt; otherwise only what changed (new channels join the
 * layout, new events the list, the field controls when a pose or the raw Pinpoint path appears).
 */
function showLiveRun(run, fresh) {
  if (replay.mode !== 'live') return;
  fresh = fresh || replay.run !== run;
  replay.run = run;
  const names = run.graphable.join('\n'), field = [!!run.pose?.validCount, !!run.raw].join();
  if (fresh) {
    $('replayName').textContent = run.name;
    showRunInfo(run);
    replay.layout = loadLayout(run);
    applyFieldSources(run);
    showFieldControls(run);
    showEvents();
    buildCharts();
    $('replaySignals').open = $('replaySignals').open && !fresh;
  } else {
    if (names !== run.chartedNames) {
      replay.layout = RM.mergeLayout(replay.layout, run.graphable);
      buildCharts();
    }
    if (field !== run.fieldState) { applyFieldSources(run); showFieldControls(run); }
    else if (run.pathName !== window.fieldSourcesOf(run).path) applyFieldSources(run);
    if (run.events.length !== run.shownEvents) showEvents();
    const info = [run.log.phase, run.log.closed, run.log.revision, Math.floor(run.log.records / 50)].join();
    if (info !== run.infoState) showRunInfo(run);
  }
  run.infoState = [run.log.phase, run.log.closed, run.log.revision, Math.floor(run.log.records / 50)].join();
  run.chartedNames = names;
  run.fieldState = field;
  $('enabledNote').hidden = !run.enabled.length;
  drawReplay();
}
window.showLiveRun = showLiveRun;

function showRunInfo(run) {
  if (run.live) return window.showLiveRunInfo(run);
  const log = run.log;
  const rows = RM.runInfoRows(log);
  rows.push(['File', run.name + ' · ' + (run.size / 1024).toFixed(0) + ' KiB · ' + log.records.toLocaleString() + ' records']);
  $('runInfoList').replaceChildren(...rows.flatMap(([k, v]) => [element('dt', k), element('dd', v)]));
  const logger = RM.loggerRows(log);
  $('loggerInfo').hidden = !logger.length;
  $('loggerList').replaceChildren(...logger.flatMap(([k, v]) => [element('dt', k), element('dd', v)]));
  const warnings = [];
  // A copy downloaded from the logs panel while the robot was still recording (logs-model.js partialName).
  if (/\.partial\.wpilog$/.test(run.name))
    warnings.push('Partial copy: the robot was still recording when this was downloaded, so the log ends where the download did.');
  if (log.truncated)
    warnings.push('This log was cut off (power cut or crash): it shows everything up to ' + log.end.toFixed(2) +
      ' s, the last whole record (' + log.bytesRead.toLocaleString() + ' of ' + log.bytes.toLocaleString() + ' bytes).');
  else if (!logger.length) warnings.push('No STOP summary (/Logger/*) in this log.');
  if (log.skipped) warnings.push(log.skipped + ' records could not be read and were skipped.');
  $('runWarning').textContent = warnings.join(' ');
  $('runWarning').hidden = !warnings.length;
  const opMode = log.info?.opMode || log.metadata.opMode || '';
  const alliance = log.info?.alliance || log.metadata.alliance || '';
  $('replayStatus').textContent = [opMode, alliance, log.end.toFixed(1) + ' s'].filter(Boolean).join(' · ');
}

// ---- Transport ----------------------------------------------------------------------------------------

/** Stops playback; live, stops following the robot (the view stays at its time while data keeps coming). */
function pauseReplay() {
  if (replay.timer !== null) cancelAnimationFrame(replay.timer);
  replay.timer = null;
  if (replay.mode === 'live') replay.follow = false;
  showTransport();
}

function showTransport() {
  $('replayPlay').textContent = replay.mode === 'live' ? (replay.follow ? 'Pause' : 'Go live')
    : replay.timer !== null ? 'Pause' : 'Play';
  window.showLiveState?.();
}

function seek(t) {
  if (!replay.run) return;
  replay.t = Math.min(Math.max(replay.run.t0, t), replay.run.log.end);
  drawReplay();
}

function frame(now) {
  const speed = parseFloat($('replaySpeed').value) || 1;
  replay.t = Math.min(replay.run.log.end, replay.t + (now - replay.lastTick) * speed / 1000);
  replay.lastTick = now;
  drawReplay(true);
  if (replay.t >= replay.run.log.end) pauseReplay();
  else replay.timer = requestAnimationFrame(frame);
}

$('replayPlay').onclick = () => {
  if (replay.mode === 'live') return replay.follow ? pauseReplay() : window.goLive();
  if (replay.timer !== null) return pauseReplay();
  if (replay.t >= replay.run.log.end) replay.t = 0;
  replay.lastTick = performance.now();
  replay.timer = requestAnimationFrame(frame);
  showTransport();
};
$('replayPosition').oninput = () => {
  pauseReplay();
  seek(Number($('replayPosition').value));
};
document.addEventListener('keydown', event => {
  if ($('replay').hidden || event.key !== ' ' || event.target.closest('input,select,textarea,button')) return;
  event.preventDefault();
  $('replayPlay').click();
});

function clock(t) {
  const sinceStart = RM.sinceRun(t, replay.run.phases);
  return t.toFixed(2) + ' s' + (sinceStart === null ? '' : ' (RUN +' + sinceStart.toFixed(2) + ' s)');
}

function drawReplay(playing = false) {
  const run = replay.run;
  if (!run || $('replay').hidden) return;
  if (replay.mode === 'live' && replay.follow) replay.t = run.log.end;
  const t = replay.t;
  $('replayPosition').min = String(run.t0);
  $('replayPosition').max = String(run.log.end);
  $('replayPosition').value = String(t);
  $('replayTime').textContent = clock(t) + ' / ' + run.log.end.toFixed(2) + ' s';
  const phase = run.phases[RM.indexAt(run.phases.map(p => p.from), t)];
  $('replayPhase').textContent = phase ? phase.name : '';
  $('replayPhase').hidden = !phase;
  if (phase) $('replayPhase').style.background = PHASE_COLORS[phase.name] ?? '#e8e0f3';
  drawTimeline();
  drawField();
  markEvent(playing);
  for (const chart of replay.charts) drawReplayChart(chart);
  if ($('replaySignals').open) showChannels();
}

// ---- Timeline: phases and events ----------------------------------------------------------------------

const TIMELINE_LEFT = 8, TIMELINE_RIGHT = 8;
function drawTimeline() {
  const run = replay.run, canvas = $('timeline');
  const w = canvas.clientWidth, h = canvas.clientHeight, ratio = devicePixelRatio || 1;
  if (!w) return;
  if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const t0 = run.t0, end = run.log.end > t0 ? run.log.end : t0 + 1;
  const x = t => TIMELINE_LEFT + (t - t0) / (end - t0) * (w - TIMELINE_LEFT - TIMELINE_RIGHT);
  ctx.font = '12px system-ui';
  ctx.textBaseline = 'middle';
  for (const p of run.phases) {
    if (p.to < t0) continue;
    ctx.fillStyle = PHASE_COLORS[p.name] ?? '#e8e0f3';
    ctx.fillRect(x(Math.max(t0, p.from)), 2, Math.max(1, x(p.to) - x(Math.max(t0, p.from))), 18);
    ctx.fillStyle = '#142d31';
    if (x(p.to) - x(p.from) > 60) ctx.fillText(p.name + ' ' + p.from.toFixed(1) + ' s', x(p.from) + 5, 11);
  }
  for (const e of run.events) {
    if (e.t < t0) continue;
    ctx.fillStyle = KIND_COLORS[e.kind];
    ctx.fillRect(Math.round(x(e.t)), e.kind ? 22 : 26, 1.5, e.kind ? 14 : 8);
  }
  ctx.fillStyle = '#4b6465';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(+t0.toFixed(1) + ' s', TIMELINE_LEFT, h - 2);
  const label = end.toFixed(1) + ' s';
  ctx.fillText(label, w - TIMELINE_RIGHT - ctx.measureText(label).width, h - 2);
  ctx.strokeStyle = '#176550';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x(replay.t), 0);
  ctx.lineTo(x(replay.t), h);
  ctx.stroke();
}
$('timeline').onclick = event => {
  const rect = $('timeline').getBoundingClientRect();
  pauseReplay();
  const t0 = replay.run.t0, end = replay.run.log.end;
  seek(t0 + (event.clientX - rect.left - TIMELINE_LEFT) / (rect.width - TIMELINE_LEFT - TIMELINE_RIGHT) * (end - t0));
};

function showEvents() {
  const run = replay.run, list = $('eventList');
  const query = $('eventSearch').value.trim().toLowerCase(), faults = $('eventFaults').checked;
  run.buttons = [];
  run.buttonTimes = [];
  run.events.forEach(e => {
    if (faults && e.kind !== 'fault') return;
    if (query && !e.text.toLowerCase().includes(query)) return;
    const button = element('button', '');
    button.type = 'button';
    button.className = 'event ' + e.kind;
    button.append(element('time', e.t.toFixed(2)), element('span', e.text));
    button.onclick = () => { pauseReplay(); seek(e.t); };
    run.buttons.push(button);
    run.buttonTimes.push(e.t);
  });
  list.replaceChildren(...run.buttons);
  if (!run.buttons.length) list.textContent = run.events.length ? 'No matching events' : run.live ? 'No events yet' : 'No events in this log';
  if (run.live && replay.follow) list.scrollTop = list.scrollHeight;
  run.shownEvents = run.events.length;
  $('eventCount').textContent = run.events.length ? run.buttons.length + ' of ' + run.events.length : '';
  run.activeButton = null;
  markEvent(false);
}
$('eventSearch').oninput = showEvents;
$('eventFaults').onchange = showEvents;

function markEvent(playing) {
  const run = replay.run;
  if (!run?.buttons) return;
  const active = run.buttons[RM.indexAt(run.buttonTimes, replay.t)] ?? null;
  if (active === run.activeButton) return;
  run.activeButton?.classList.remove('active');
  active?.classList.add('active');
  run.activeButton = active;
  if (active && playing) {
    const list = $('eventList');
    list.scrollTop = active.offsetTop - list.offsetTop - list.clientHeight / 2;
  }
}

// ---- Field --------------------------------------------------------------------------------------------
// Pedro frame: 141.5 in square, origin in the red audience corner, +x right, +y up, heading CCW from +x.
// The same drawing as QUAL2's tools/replay.html (scale, hive frame, robot outline), so the two line up.

const FIELD = RM.FIELD_INCHES, FX = x => 48 + x * 4.4, FY = y => 648 - y * 4.4;
function fieldText(c, s, x, y, color = '#142d31', size = 14) {
  c.fillStyle = color;
  c.font = '600 ' + size + 'px system-ui';
  c.textAlign = 'center';
  c.fillText(s, x, y);
}
function fieldDot(c, x, y, color, r) {
  c.fillStyle = color;
  c.strokeStyle = 'white';
  c.lineWidth = 2;
  c.beginPath();
  c.arc(FX(x), FY(y), r, 0, 2 * Math.PI);
  c.fill();
  c.stroke();
}
function drawFieldBase(c) {
  c.setTransform(2, 0, 0, 2, 0, 0);
  c.fillStyle = 'white';
  c.fillRect(0, 0, 700, 700);
  c.fillStyle = '#f4f7fa';
  c.fillRect(FX(0), FY(FIELD), FIELD * 4.4, FIELD * 4.4);
  c.lineWidth = 1;
  c.strokeStyle = '#cbd7e1';
  for (let i = 0; i <= 6; i++) {
    const v = FIELD * i / 6;
    c.beginPath();
    c.moveTo(FX(v), FY(0)); c.lineTo(FX(v), FY(FIELD));
    c.moveTo(FX(0), FY(v)); c.lineTo(FX(FIELD), FY(v));
    c.stroke();
    const tick = String(+v.toFixed(1));
    fieldText(c, tick, FX(v), 667, '#142d31', 12);
    fieldText(c, tick, 23, FY(v) + 4, '#142d31', 12);
  }
  c.fillStyle = '#d9e2ea';
  c.fillRect(FX(46), FY(90.2), 49.5 * 4.4, 38.9 * 4.4);
  fieldText(c, 'HIVE FRAME', FX(70.75), FY(70.75) + 5, '#607589');
  c.fillStyle = '#d6e8ff';
  c.fillRect(FX(130.5), FY(47.17), 48.4, 103.8);
  c.fillStyle = '#ffe0da';
  c.fillRect(FX(0), FY(117.92), 48.4, 103.8);
  fieldText(c, 'AUDIENCE WALL', 350, 686, '#526980', 12);
}

// ---- Field controls: the robot outline and the local path view ------------------------------------------

const robotSizeKeyOf = run => RM.robotSizeKey(run.info);

function loadRobotSize(run) {
  let stored = null;
  try { stored = JSON.parse(saved(robotSizeKeyOf(run)) || 'null'); } catch { stored = null; }
  return RM.robotOutline(run.info, stored);
}

function showFieldControls(run) {
  replay.robot = loadRobotSize(run);
  replay.robotKey = robotSizeKeyOf(run);
  run.local = run.raw && RM.localView(run.raw, RM.outlineRadius(replay.robot.outline));
  const options = RM.robotSizeOptions(!!RM.outlineFromInfo(run.info));
  $('robotSizeChoice').replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  $('localToggle').hidden = !run.raw;
  showRobotSize();
  showFieldView();
}

function showRobotSize() {
  const robot = replay.robot;
  $('robotSizeChoice').value = robot.choice;
  $('robotCustom').hidden = robot.choice !== 'custom';
  if (document.activeElement !== $('robotLength')) $('robotLength').value = String(+robot.length.toFixed(2));
  if (document.activeElement !== $('robotWidth')) $('robotWidth').value = String(+robot.width.toFixed(2));
  $('robotCaption').textContent = robot.caption;
}

function changeRobotSize() {
  const run = replay.run;
  const choice = $('robotSizeChoice').value;
  const size = RM.customSize(parseFloat($('robotLength').value), parseFloat($('robotWidth').value))
    ?? {length: replay.robot.length, width: replay.robot.width};
  save(robotSizeKeyOf(run), JSON.stringify({choice, ...size}));
  replay.robot = loadRobotSize(run);
  run.local = run.raw && RM.localView(run.raw, RM.outlineRadius(replay.robot.outline));
  showRobotSize();
  drawField();
}
$('robotSizeChoice').onchange = changeRobotSize;
$('robotLength').oninput = changeRobotSize;
$('robotWidth').oninput = changeRobotSize;

function showFieldView() {
  const run = replay.run, local = run.view === 'local' && !!run.local;
  $('localPath').checked = local;
  $('fieldTitle').textContent = local ? 'Local path' : 'Field';
  $('localNote').hidden = !local;
  $('localNote').textContent = (run.pose?.validCount ? '' : 'No field position in this log. ') +
    'Showing the Pinpoint’s path relative to where INIT started — not the field.';
  $('field').setAttribute('aria-label', local ? 'The Pinpoint’s path from where INIT started (inches, not the field)'
    : 'Robot pose on the field (Pedro frame, inches)');
  $('fieldCaption').textContent = local
    ? 'Inches from the first Pinpoint reading. +X is where the robot faced at INIT (to the right), +Y its left (up). ' +
      'Dashed blue: /Pinpoint/RawXIn, RawYIn, RawHeadingDeg.'
    : 'Pedro frame in inches, origin in the red audience corner. Blue: ' + (run.poseName || '/Odometry/Robot') +
      '; purple: /Auto/Target' + (run.pathName ? '; dashed orange: ' + run.pathName + ' (the planned path)' : '') +
      '. Gaps are missing (NaN) poses.';
  $('robotSize').hidden = !(local || run.pose?.validCount);
}
$('localPath').onchange = () => {
  replay.run.view = $('localPath').checked ? 'local' : 'field';
  replay.run.viewChosen = true;
  showFieldView();
  drawField();
};

/** The robot outline and heading arrow at a pose, `scale` canvas pixels per inch. */
function drawRobot(c, x, y, heading, scale, color) {
  c.save();
  c.translate(x, y);
  c.rotate(-heading * Math.PI / 180);
  // +x along the logged heading (Helios: toward the shooter), +y to its right; the pose point is the origin.
  const body = RM.outlineRect(replay.robot.outline).map(v => v * scale);
  c.fillStyle = '#0064bb26';
  c.strokeStyle = color;
  c.lineWidth = 1.6;
  c.fillRect(...body);
  c.strokeRect(...body);
  // The arrow along the heading: 5 in long (22 px on the field, as before).
  c.fillStyle = '#142d31';
  c.beginPath();
  c.moveTo(5 * scale, 0); c.lineTo(-1.36 * scale, 2.05 * scale); c.lineTo(-1.36 * scale, -2.05 * scale);
  c.closePath();
  c.fill();
  c.restore();
}

function drawField() {
  const run = replay.run, c = $('field').getContext('2d');
  if (run.view === 'local' && run.local) return drawLocal(run, c);
  drawFieldBase(c);
  const t = replay.t, blue = '#0567c6', green = '#007e67', purple = '#803eb0';
  const track = run.pose;
  if (!track) {
    drawPlannedPath(c, run, t);
    $('poseInfo').textContent = run.live ? 'No pose channel' : 'No pose in this log';
    return;
  }
  drawPlannedPath(c, run, t);
  const end = RM.indexAt(track.times, t);
  c.lineWidth = 3;
  c.strokeStyle = blue;
  c.lineJoin = 'round';
  c.beginPath();
  let prev = -1, first = -1;
  for (let i = 0; i <= end; i++) {
    if (!track.valid[i]) { prev = -1; continue; }
    if (prev < 0 || track.times[i] - track.times[prev] > 1) c.moveTo(FX(track.x[i]), FY(track.y[i]));
    else c.lineTo(FX(track.x[i]), FY(track.y[i]));
    if (first < 0) first = i;
    prev = i;
  }
  c.stroke();
  if (first >= 0) fieldDot(c, track.x[first], track.y[first], green, 6);

  const goal = run.target && RM.lastValid(run.target, t);
  const now = RM.lastValid(track, t);
  if (goal) {
    if (now) {
      c.setLineDash([8, 6]);
      c.strokeStyle = purple;
      c.lineWidth = 2;
      c.beginPath();
      c.moveTo(FX(now.x), FY(now.y));
      c.lineTo(FX(goal.x), FY(goal.y));
      c.stroke();
      c.setLineDash([]);
    }
    c.save();
    c.translate(FX(goal.x), FY(goal.y));
    c.rotate(-goal.heading * Math.PI / 180);
    c.strokeStyle = purple;
    c.lineWidth = 2.5;
    c.beginPath();
    c.arc(0, 0, 9, 0, 2 * Math.PI);
    c.moveTo(0, 0);
    c.lineTo(20, 0);
    c.stroke();
    c.restore();
  }
  if (now) {
    drawRobot(c, FX(now.x), FY(now.y), now.heading, 4.4, blue);
    fieldDot(c, now.x, now.y, blue, 5);
  }
  const parts = [];
  if (now) {
    parts.push('X ' + now.x.toFixed(1) + ' in', 'Y ' + now.y.toFixed(1) + ' in', (((now.heading % 360) + 360) % 360).toFixed(1) + '°');
    if (t - now.t > 0.5) parts.push('last valid at ' + now.t.toFixed(2) + ' s');
  } else if (!track.times.length) parts.push('No position yet');           // INIT, before the first pose
  else if (!track.validCount) parts.push(run.live
    ? 'No valid position yet (all ' + track.times.length.toLocaleString() + ' poses so far are NaN)'
    : 'No valid position in this log (all ' + track.times.length.toLocaleString() + ' poses are NaN)');
  else parts.push('No valid position yet');
  if (goal) parts.push('target X ' + goal.x.toFixed(1) + ', Y ' + goal.y.toFixed(1) + ', ' + goal.heading.toFixed(0) + '°');
  $('poseInfo').textContent = parts.join(' · ');
}

const ORANGE = '#d9730d';
/** The planned path (a struct:Pose2d[] channel, e.g. /Auto/Path) as it was at t: a dashed line through its poses. */
function drawPlannedPath(c, run, t) {
  const poses = run.pathChannel ? RM.pathAt(run.pathChannel, t) : [];
  run.plannedCount = poses.length;
  if (!poses.length) return;
  c.save();
  c.strokeStyle = ORANGE;
  c.globalAlpha = 0.85;
  c.lineWidth = 2.5;
  c.setLineDash([10, 7]);
  c.lineJoin = 'round';
  c.beginPath();
  poses.forEach((p, i) => i ? c.lineTo(FX(p.x), FY(p.y)) : c.moveTo(FX(p.x), FY(p.y)));
  c.stroke();
  c.setLineDash([]);
  for (const p of poses) {
    c.fillStyle = 'white';
    c.beginPath();
    c.arc(FX(p.x), FY(p.y), 4.5, 0, 2 * Math.PI);
    c.fill();
    c.stroke();
    // A tick along the pose's heading.
    const a = p.heading * Math.PI / 180;
    c.beginPath();
    c.moveTo(FX(p.x), FY(p.y));
    c.lineTo(FX(p.x) + 12 * Math.cos(a), FY(p.y) - 12 * Math.sin(a));
    c.stroke();
  }
  c.restore();
}

// The local path: the Pinpoint's own frame (zeroed at INIT) on a plain inch grid centred on the start, in
// the same square as the field so the panel keeps its size.
function drawLocal(run, c) {
  const view = run.local, track = run.raw, t = replay.t, blue = '#0567c6', green = '#007e67';
  const box = {left: FX(0), top: FY(FIELD), size: FIELD * 4.4};
  const tf = RM.localTransform(view, box);
  c.setTransform(2, 0, 0, 2, 0, 0);
  c.fillStyle = 'white';
  c.fillRect(0, 0, 700, 700);
  c.fillStyle = '#f4f7fa';
  c.fillRect(box.left, box.top, box.size, box.size);
  c.lineWidth = 1;
  const lines = Math.round(view.span / view.step);
  for (let k = 0; k <= lines; k++) {
    const offset = -view.span / 2 + k * view.step;
    c.strokeStyle = offset === 0 ? '#9fb3c4' : '#cbd7e1';
    c.beginPath();
    c.moveTo(tf.x(view.cx + offset), box.top); c.lineTo(tf.x(view.cx + offset), box.top + box.size);
    c.moveTo(box.left, tf.y(view.cy + offset)); c.lineTo(box.left + box.size, tf.y(view.cy + offset));
    c.stroke();
    if (lines > 8 && offset % (2 * view.step)) continue;     // label every other line (always 0) when they are close
    const tick = String(offset);
    fieldText(c, tick, tf.x(view.cx + offset), 667, '#142d31', 12);
    fieldText(c, tick, 23, tf.y(view.cy + offset) + 4, '#142d31', 12);
  }
  fieldText(c, 'PINPOINT PATH FROM INIT — NOT THE FIELD (+X: FORWARD AT INIT, +Y: LEFT)', 350, 686, '#526980', 12);

  const end = RM.indexAt(track.times, t);
  c.setLineDash([9, 6]);
  c.lineWidth = 3;
  c.strokeStyle = blue;
  c.lineJoin = 'round';
  c.beginPath();
  let prev = -1, first = -1;
  for (let i = 0; i <= end; i++) {
    if (!track.valid[i]) { prev = -1; continue; }
    if (prev < 0 || track.times[i] - track.times[prev] > 1) c.moveTo(tf.x(track.x[i]), tf.y(track.y[i]));
    else c.lineTo(tf.x(track.x[i]), tf.y(track.y[i]));
    if (first < 0) first = i;
    prev = i;
  }
  c.stroke();
  c.setLineDash([]);
  const dot = (x, y, color, r) => {
    c.fillStyle = color;
    c.strokeStyle = 'white';
    c.lineWidth = 2;
    c.beginPath();
    c.arc(tf.x(x), tf.y(y), r, 0, 2 * Math.PI);
    c.fill();
    c.stroke();
  };
  if (first >= 0) dot(track.x[first], track.y[first], green, 6);
  const now = RM.lastValid(track, t);
  if (now) {
    drawRobot(c, tf.x(now.x), tf.y(now.y), now.heading, tf.scale, blue);
    dot(now.x, now.y, blue, 5);
  }
  // The Pinpoint's own reading, as the Driver Station shows it (zeroed at INIT).
  $('poseInfo').textContent = now
    ? ['Pinpoint X ' + now.x.toFixed(1) + ' in', 'Y ' + now.y.toFixed(1) + ' in', 'heading ' + now.heading.toFixed(1) + '°']
      .join(' · ') + (t - now.t > 0.5 ? ' · last reading at ' + now.t.toFixed(2) + ' s' : '')
    : 'No Pinpoint reading yet';
}

// ---- Graph layout -------------------------------------------------------------------------------------

const layoutKeyOf = run => RM.layoutKey(run.log.info ?? run.log.metadata);

const AS = window.AsLayout;
const oldLayoutKeyOf = run => RM.oldLayoutKey(run.log.info ?? run.log.metadata);

/**
 * The layout for a run's OpMode: the saved AdvantageScope file (the working copy, one per OpMode on this
 * computer), or one saved by 0.3.0 in the old format, merged with the run's channels; the groups without one.
 */
function loadLayout(run) {
  let layout = null;
  try {
    const file = JSON.parse(saved(layoutKeyOf(run)) || 'null');
    if (file) layout = AS.fromAdvantageScope(file);
  } catch { layout = null; }
  if (!layout) {
    try { layout = JSON.parse(saved(oldLayoutKeyOf(run)) || 'null'); } catch { layout = null; }
  }
  return RM.mergeLayout(layout, run.graphable);
}

/** The run's channel types (for the AdvantageScope sources of new chart entries). */
function channelTypes(run) {
  return new Map([...run.log.channels.values()].map(c => [c.name, c.type]));
}

/** The layout as an AdvantageScope file; it becomes the layout's base, so tab ids stay from save to save. */
function layoutFile(run, layout) {
  const file = AS.toAdvantageScope(layout, channelTypes(run), window.fieldSourcesOf(run));
  layout.base = JSON.parse(JSON.stringify(file));
  delete layout.base[AS.EXTRA];
  return file;
}

function saveLayout() {
  const run = replay.run;
  if (!run || !replay.layout) return;
  save(layoutKeyOf(run), JSON.stringify(layoutFile(run, replay.layout)));
}

function changeLayout(change) {
  change(replay.layout);
  saveLayout();
  buildCharts();
  drawReplay();
}

$('exportLayout').onclick = async () => {
  const run = replay.run;
  if (!run) return;
  const text = AS.layoutText(layoutFile(run, replay.layout));
  const opMode = run.log.info?.opMode || run.log.metadata?.opMode || 'EclipseDashboard';
  const name = opMode.replace(/[^\w .-]+/g, '_').trim() + ' layout.json';
  try {
    if (window.Backend?.saveLayout) {
      const path = await window.Backend.saveLayout(name, text);
      $('layoutInfo').textContent = 'Saved ' + path + ' (AdvantageScope: File → Import Layout…)';
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], {type: 'application/json'}));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      $('layoutInfo').textContent = 'Downloaded ' + name;
    }
    $('layoutInfo').hidden = false;
    notifyReplay('');
  } catch (e) {
    notifyReplay('Could not save the layout: ' + (e?.message ?? e));
  }
};

$('importLayout').onchange = event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (file) importLayoutText(file.name, () => file.text());
};
pickWithBackend($('importLayout'), 'json', paths => importLayoutText(baseName(paths[0]), () => window.Backend.readLayout(paths[0])));

/** Imports an AdvantageScope layout: `name` for the messages, `readText` gives the file's text. */
async function importLayoutText(name, readText) {
  const file = {name};
  const run = replay.run;
  if (!run) return;
  try {
    const layout = AS.fromAdvantageScope(JSON.parse(await readText()));
    if (replay.run !== run) return;
    if (layout.robotSize) save(robotSizeKeyOf(run), JSON.stringify(layout.robotSize));
    replay.layout = RM.mergeLayout(layout, run.graphable);
    saveLayout();
    applyFieldSources(run);
    showFieldControls(run);
    buildCharts();
    drawReplay();
    const shown = replay.charts.length, total = replay.layout.charts.length;
    $('layoutInfo').textContent = file.name + ': ' + total + (total === 1 ? ' chart' : ' charts') +
      (shown < total ? ' (' + (total - shown) + ' for channels this run does not have)' : '') + ', now the layout of ' +
      (run.log.info?.opMode || 'this OpMode');
    $('layoutInfo').hidden = false;
    notifyReplay('');
  } catch (e) {
    notifyReplay(file.name + ': ' + (e instanceof SyntaxError ? 'not a JSON file' : String(e?.message ?? e)));
  }
}

// ---- Field sources: the pose and the planned path (the layout's 2D Field tab) -------------------------

/** The field's pose and path channels for a run: the layout's choice, else the defaults (RM.fieldSources). */
window.fieldSourcesOf = run => {
  const src = RM.fieldSources(run.log, replay.layout?.field);
  if (replay.layout?.field?.path === '') src.path = null;        // "(none)" chosen
  return src;
};

/** Sets the run's pose track and path channel from the layout's field sources. */
function applyFieldSources(run) {
  const src = window.fieldSourcesOf(run);
  if (!run.live) {
    if (src.pose !== run.poseName) run.pose = src.pose ? RM.poseTrack(run.log.channel(src.pose)) : null;
    if (!run.viewChosen) run.view = RM.defaultFieldView(run.pose, run.raw);
  }
  run.poseName = src.pose;
  run.pathName = src.path;
  run.pathChannel = src.path ? run.log.channel(src.path) : null;
  showFieldSources(run);
}

function showFieldSources(run) {
  const of = type => [...run.log.channels.values()].filter(c => c.type === type).map(c => c.name);
  const poses = of('struct:Pose2d'), paths = of('struct:Pose2d[]');
  $('poseSource').replaceChildren(...(poses.length ? poses.map(n => new Option(n, n)) : [new Option('(none)', '')]));
  $('poseSource').value = run.poseName ?? '';
  $('pathSource').replaceChildren(new Option('(none)', ''), ...paths.map(n => new Option(n, n)));
  $('pathSource').value = run.pathName ?? '';
  $('fieldSources').hidden = poses.length < 2 && !paths.length;
}

function changeFieldSources() {
  const run = replay.run;
  replay.layout.field = {pose: $('poseSource').value || null, path: $('pathSource').value};
  saveLayout();
  applyFieldSources(run);
  showFieldView();
  drawField();
}
$('poseSource').onchange = changeFieldSources;
$('pathSource').onchange = changeFieldSources;

$('newChart').onclick = () => changeLayout(layout =>
  layout.charts.push({title: 'Chart ' + (layout.charts.length + 1), channels: [], size: 'standard'}));
$('resetReplayLayout').onclick = () => {
  const run = replay.run;
  try { localStorage.removeItem(layoutKeyOf(run)); } catch {}
  try { localStorage.removeItem(oldLayoutKeyOf(run)); } catch {}
  replay.layout = RM.defaultLayout(run.graphable);
  $('layoutInfo').hidden = true;
  applyFieldSources(run);
  buildCharts();
  drawReplay();
};
$('replayWindow').onchange = () => {
  replay[replay.mode === 'live' ? 'liveWindow' : 'replayWindow'] = $('replayWindow').value;
  drawReplay();
};

function shortName(name, title) {
  return name.startsWith('/' + title + '/') ? name.slice(title.length + 2) : name;
}

function buildCharts() {
  const run = replay.run, grid = $('replayGrid');
  const present = new Set(run.graphable);
  grid.replaceChildren();
  replay.charts = [];
  replay.layout.charts.forEach((spec, index) => {
    const channels = spec.channels.filter(n => present.has(n)).map(n => run.log.channel(n));
    if (spec.channels.length && !channels.length) return;        // a saved chart for channels this log lacks
    const details = element('details', '');
    details.className = 'card chart';
    details.open = true;
    const shape = SIZES.find(s => s[1] === spec.size) ?? SIZES[0];
    details.classList.toggle('wide-chart', shape[2]);
    details.classList.toggle('tall-chart', shape[3]);
    const summary = element('summary', spec.title);
    const actions = element('div', '');
    actions.className = 'chart-actions';
    for (const [label, size] of SIZES) {
      const button = element('button', '');
      button.type = 'button';
      button.className = 'size-button';
      button.title = 'Graph size: ' + label;
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-pressed', String(size === shape[1]));
      const icon = element('span', '');
      icon.className = 'size-icon size-' + size;
      button.append(icon);
      button.onclick = () => changeLayout(() => { spec.size = size; });
      actions.append(button);
    }
    const earlier = element('button', '◀'), later = element('button', '▶'), remove = element('button', 'Remove chart');
    earlier.title = 'Move earlier';
    later.title = 'Move later';
    earlier.disabled = index === 0;
    later.disabled = index === replay.layout.charts.length - 1;
    const move = delta => changeLayout(layout => {
      const [c] = layout.charts.splice(index, 1);
      layout.charts.splice(index + delta, 0, c);
    });
    earlier.onclick = () => move(-1);
    later.onclick = () => move(1);
    remove.onclick = () => changeLayout(layout => layout.charts.splice(index, 1));
    const title = document.createElement('input');
    title.value = spec.title;
    title.setAttribute('aria-label', 'Chart title');
    title.className = 'chart-title';
    title.onchange = () => changeLayout(() => { spec.title = title.value.trim() || spec.title; });
    const add = document.createElement('select');
    add.setAttribute('aria-label', 'Add a channel to this chart');
    add.append(new Option('Add channel…', ''));
    for (const name of run.graphable) if (!spec.channels.includes(name)) add.append(new Option(name, name));
    add.onchange = () => { if (add.value) changeLayout(() => spec.channels.push(add.value)); };
    actions.append(earlier, later, title, add, remove);

    const hidden = new Set(spec.hidden ?? []);
    const legend = element('div', '');
    legend.className = 'legend';
    const canvas = element('canvas', (run.live ? 'Live values of ' : 'Recorded values of ') + spec.title);
    const message = element('p', channels.length ? '' : 'Empty chart: add a channel above.');
    const chart = {spec, details, canvas, message, channels, entries: [], hidden, base: null, range: null};
    chart.entries = channels.map((channel, i) => {
      const item = element('span', '');
      item.className = 'legend-item';
      const button = element('button', '');
      button.type = 'button';
      button.style.borderLeftColor = colors[i % colors.length];
      button.setAttribute('aria-pressed', String(!hidden.has(channel.name)));
      button.dataset.about = channel.name + ' (' + channel.type + (channel.meta.policy ? ', ' + channel.meta.policy : '') + ')';
      button.title = button.dataset.about;
      button.onclick = () => {
        if (!hidden.delete(channel.name)) hidden.add(channel.name);
        button.setAttribute('aria-pressed', String(!hidden.has(channel.name)));
        spec.hidden = [...hidden];         // saved with the layout (AdvantageScope's "visible")
        saveLayout();
        drawReplayChart(chart);
      };
      const drop = element('button', '×');
      drop.type = 'button';
      drop.className = 'legend-remove';
      drop.title = 'Remove ' + channel.name + ' from this chart';
      drop.setAttribute('aria-label', drop.title);
      drop.onclick = () => changeLayout(() => { spec.channels = spec.channels.filter(n => n !== channel.name); });
      item.append(button, drop);
      legend.append(item);
      return button;
    });
    details.append(summary, actions, legend, canvas, message);
    details.ontoggle = () => drawReplayChart(chart);
    canvas.onclick = event => {
      if (!chart.range) return;
      const rect = canvas.getBoundingClientRect(), [t0, t1] = chart.range;
      pauseReplay();
      seek(t0 + (event.clientX - rect.left - PLOT_LEFT) / (rect.width - PLOT_LEFT - PLOT_RIGHT) * (t1 - t0));
    };
    grid.append(details);
    replay.charts.push(chart);
  });
  $('replayEmpty').hidden = replay.charts.length > 0;
}

// ---- Charts: numbers as lines, booleans and text as bands under them ------------------------------------

const PLOT_LEFT = 64, PLOT_RIGHT = 12, BAND = 18, AXIS = 18;
const num = v => typeof v === 'bigint' ? Number(v) : v;
const colorOf = (chart, channel) => colors[chart.channels.indexOf(channel) % colors.length];

function timeRange() {
  const t0 = replay.run.t0, end = replay.run.log.end > t0 ? replay.run.log.end : t0 + 1, span = $('replayWindow').value;
  if (span === 'all') return [t0, end];
  const s = Number(span);
  const t1 = Math.max(replay.t, Math.min(t0 + s, end));
  return [t1 - s, t1];
}

function drawReplayChart(chart) {
  const {details, canvas, message, channels, entries, hidden} = chart;
  const t = replay.t;
  channels.forEach((channel, i) => {
    const v = channel.valueAt(t);
    const text = shortName(channel.name, chart.spec.title) + '  ' + RM.formatReading(v, channel.unit, channel.meta.decimals);
    if (entries[i].textContent !== text) {
      entries[i].textContent = text;
      // The readout is trimmed to 6 significant digits; the tooltip keeps the value as logged.
      entries[i].title = entries[i].dataset.about + (v === undefined ? '' : '\nValue: ' + RM.exactValue(v) + (channel.unit ? ' ' + channel.unit : ''));
    }
  });
  if (!details.open || !details.isConnected || !channels.length) return;
  const lines = channels.filter(c => !hidden.has(c.name) && RM.graphKind(c.type) === 'line');
  const bands = channels.filter(c => !hidden.has(c.name) && RM.graphKind(c.type) === 'band');
  if (!lines.length && !bands.length) {
    message.hidden = false;
    message.textContent = 'All curves hidden';
    canvas.hidden = true;
    return;
  }
  message.hidden = true;
  canvas.hidden = false;
  const plotH = lines.length ? (details.classList.contains('tall-chart') ? 320 : 180) : 0;
  const h = plotH + bands.length * BAND + AXIS + 6;
  canvas.style.height = h + 'px';
  const w = canvas.clientWidth;
  if (!w) return;
  const ratio = devicePixelRatio || 1;
  const range = chart.range = timeRange();
  const key = [range[0], range[1], w, h, ratio, lines.map(c => c.name), bands.map(c => c.name)].join('|');
  if (!chart.base || chart.base.key !== key) chart.base = {key, ...renderBase(chart, lines, bands, range, w, h, plotH, ratio)};
  if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(chart.base.image, 0, 0);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  if (t < range[0] || t > range[1]) return;
  const x = PLOT_LEFT + (t - range[0]) / (range[1] - range[0]) * (w - PLOT_LEFT - PLOT_RIGHT);
  ctx.strokeStyle = '#142d31';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, 4);
  ctx.lineTo(x, h - AXIS);
  ctx.stroke();
  const y = chart.base.y;
  if (y) for (const c of lines) {
    const v = num(c.valueAt(t));
    if (!Number.isFinite(v)) continue;
    ctx.fillStyle = colorOf(chart, c);
    ctx.beginPath();
    ctx.arc(x, y(v), 3.5, 0, 2 * Math.PI);
    ctx.fill();
  }
}

// The chart without the cursor, drawn once per window/size/visibility change.
function renderBase(chart, lines, bands, [t0, t1], w, h, plotH, ratio) {
  const image = document.createElement('canvas');
  image.width = Math.round(w * ratio);
  image.height = Math.round(h * ratio);
  const ctx = image.getContext('2d');
  ctx.scale(ratio, ratio);
  const end = replay.run.log.end;
  const span = t1 - t0 || 1, plotW = w - PLOT_LEFT - PLOT_RIGHT;
  const x = t => PLOT_LEFT + (t - t0) / span * plotW;
  let y = null;
  ctx.font = '12px system-ui';

  // Enabled time shaded behind everything (AdvantageScope style), Auto in its own tint.
  for (const e of replay.run.enabled) {
    if (e.to <= t0 || e.from >= t1) continue;
    const from = x(Math.max(t0, e.from)), to = x(Math.min(t1, e.to));
    ctx.fillStyle = e.auto ? AUTO_SHADE : ENABLED_SHADE;
    ctx.fillRect(from, 0, Math.max(1, to - from), h - AXIS);
  }

  // Phase changes as faint dashed lines.
  ctx.strokeStyle = '#b9c7c0';
  ctx.setLineDash([3, 4]);
  for (const p of replay.run.phases) {
    if (p.from <= t0 || p.from >= t1) continue;
    ctx.beginPath();
    ctx.moveTo(x(p.from), 4);
    ctx.lineTo(x(p.from), h - AXIS);
    ctx.stroke();
    ctx.fillStyle = '#7a8d90';
    if (x(p.from) < w - PLOT_RIGHT - 36) ctx.fillText(p.name, x(p.from) + 3, 14);
  }
  ctx.setLineDash([]);

  if (lines.length) {
    let lo = Infinity, hi = -Infinity;
    const spans = lines.map(c => {
      const i0 = Math.max(0, c.indexAt(t0)), i1 = Math.min(c.times.length - 1, c.indexAt(t1) + 1);
      for (let i = i0; i <= i1; i++) {
        const v = num(c.values[i]);
        if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
      }
      return [i0, i1];
    });
    if (Number.isFinite(lo)) {
      if (lo === hi) { lo -= 0.5; hi += 0.5; }
      const pad = (hi - lo) * 0.04;
      lo -= pad;
      hi += pad;
      y = v => 8 + (hi - v) / (hi - lo) * (plotH - 16);
      // Round ticks about every 40 px; labels precise enough to differ (RM.axisTicks).
      const axis = RM.axisTicks(lo, hi, Math.max(2, Math.floor(plotH / 40)), RM.axisDecimals(lines));
      ctx.fillStyle = '#516569';
      ctx.textAlign = 'right';
      for (const tick of axis.ticks) {
        ctx.fillText(tick.label, PLOT_LEFT - 6, y(tick.v) + 4);
        ctx.strokeStyle = '#dde5df';
        ctx.beginPath();
        ctx.moveTo(PLOT_LEFT - 2, y(tick.v));
        ctx.lineTo(w - PLOT_RIGHT, y(tick.v));
        ctx.stroke();
      }
      ctx.textAlign = 'left';
      ctx.save();
      ctx.beginPath();
      ctx.rect(PLOT_LEFT, 0, plotW, plotH);
      ctx.clip();
      lines.forEach((c, k) => {
        ctx.strokeStyle = colorOf(chart, c);
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        plotLine(ctx, c, spans[k], x, y, c.meta.policy === 'on change', Math.min(t1, c.finish ?? end));
        ctx.stroke();
      });
      ctx.restore();
      if (axis.base) {
        // Offset axis: the ticks are "+n" from this base, written once in the corner of the plot.
        const note = 'axis: ' + axis.base.label + ' + tick';
        ctx.font = '11px system-ui';
        const nw = ctx.measureText(note).width;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
        ctx.fillRect(PLOT_LEFT + 2, plotH - 19, nw + 8, 15);
        ctx.fillStyle = '#4b6465';
        ctx.fillText(note, PLOT_LEFT + 6, plotH - 8);
        ctx.font = '12px system-ui';
      }
    } else {
      ctx.fillStyle = '#7a8d90';
      ctx.fillText(lines.every(c => !c.values.length) ? 'No values recorded'
        : 'No numbers in this window (NaN or none)', PLOT_LEFT + 8, plotH / 2);
    }
  }

  bands.forEach((c, k) => {
    const top = plotH + k * BAND + 2;
    ctx.fillStyle = '#4b6465';
    ctx.font = '11px system-ui';
    const label = shortName(c.name, chart.spec.title);
    ctx.fillText(label.length > 10 ? label.slice(0, 9) + '…' : label, 1, top + 12);
    ctx.fillStyle = 'rgba(20, 45, 49, 0.06)';         // see-through, so the enabled shade shows under it
    ctx.fillRect(PLOT_LEFT, top, plotW, BAND - 3);
    const tints = new Map();
    for (let i = Math.max(0, c.indexAt(t0)); i < c.values.length; i++) {
      if (c.times[i] > t1) break;
      let j = i;
      while (j + 1 < c.values.length && c.values[j + 1] === c.values[i]) j++;
      const from = Math.max(t0, c.times[i]), to = Math.min(t1, c.times[j + 1] ?? (c.finish ?? end));
      if (to > from) {
        const v = c.values[i];
        let fill = null;
        if (c.type === 'boolean') fill = v ? colorOf(chart, c) : null;
        else {
          if (!tints.has(v)) tints.set(v, BAND_TINTS[hash(v) % BAND_TINTS.length]);
          fill = tints.get(v);
        }
        if (fill) {
          ctx.fillStyle = fill;
          ctx.fillRect(x(from), top, Math.max(1, x(to) - x(from)), BAND - 3);
        }
        if (c.type === 'string' && x(to) - x(from) > 30) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x(from), top, x(to) - x(from), BAND - 3);
          ctx.clip();
          ctx.fillStyle = '#142d31';
          ctx.fillText(v, x(from) + 3, top + 11);
          ctx.restore();
        }
      }
      i = j;
    }
  });

  ctx.fillStyle = '#516569';
  ctx.font = '12px system-ui';
  // Round times about every 90 px, kept inside the canvas.
  for (const tick of RM.timeTicks(t0, t1, Math.max(2, Math.floor(plotW / 90)))) {
    const width = ctx.measureText(tick.label).width;
    ctx.fillText(tick.label, Math.min(w - width - 1, Math.max(1, x(tick.v) - width / 2)), h - 4);
  }
  return {image, y};
}

function hash(s) {
  let v = 0;
  for (let i = 0; i < s.length; i++) v = (v * 31 + s.charCodeAt(i)) >>> 0;
  return v;
}

// One channel from index i0 to i1, at most a few points per pixel column (min and max per column).
// NaN breaks the line. `step` holds each value until the next one (channels logged on change).
function plotLine(ctx, c, [i0, i1], x, y, step, holdUntil) {
  let pen = false, column = NaN, cMin = 0, cMax = 0, lastX = 0, lastY = 0;
  const flush = () => {
    if (pen && cMax !== cMin) { ctx.lineTo(column, y(cMin)); ctx.lineTo(column, y(cMax)); ctx.lineTo(column, lastY); }
  };
  for (let i = i0; i <= i1; i++) {
    const v = num(c.values[i]);
    if (!Number.isFinite(v)) { flush(); pen = false; continue; }
    const px = x(c.times[i]), py = y(v), col = Math.round(px);
    if (pen && col === column) {
      if (v < cMin) cMin = v;
      if (v > cMax) cMax = v;
      lastY = py;
      continue;
    }
    flush();
    if (!pen) ctx.moveTo(px, py);
    else {
      if (step) ctx.lineTo(px, lastY);
      ctx.lineTo(px, py);
    }
    pen = true;
    column = col;
    cMin = cMax = v;
    lastX = px;
    lastY = py;
  }
  flush();
  if (pen && step && i1 === c.values.length - 1 && x(holdUntil) > lastX) ctx.lineTo(x(holdUntil), lastY);
}

// ---- All channels -------------------------------------------------------------------------------------

function channelText(channel, t) {
  const v = channel.valueAt(t);
  if (channel.type === 'struct:Pose2d' && v)
    return Number.isFinite(v.x) ? 'x ' + (v.x / RM.METERS_PER_INCH).toFixed(1) + ' in, y ' + (v.y / RM.METERS_PER_INCH).toFixed(1) +
      ' in, ' + (v.heading * 180 / Math.PI).toFixed(1) + '°' : 'NaN';
  return RM.readingNumber(v, channel.unit, channel.meta.decimals);
}

function showChannels() {
  const run = replay.run, q = $('replaySearch').value.toLowerCase(), t = replay.t;
  const rows = [];
  for (const channel of run.log.channels.values()) {
    if (channel.name.startsWith('/.schema/') || !channel.name.toLowerCase().includes(q)) continue;
    const tr = element('tr', '');
    tr.append(...[channel.name, channel.type, channelText(channel, t), channel.type === 'struct:Pose2d' ? '' : channel.unit,
      channel.values.length.toLocaleString()].map(v => element('td', v)));
    const v = channel.valueAt(t);
    if (typeof v === 'number' || typeof v === 'bigint') tr.children[2].title = RM.exactValue(v);
    rows.push(tr);
  }
  $('replayValues').replaceChildren(...rows);
}
$('replaySearch').oninput = showChannels;
$('replaySignals').ontoggle = () => { if ($('replaySignals').open) showChannels(); };

window.addEventListener('resize', () => drawReplay());
