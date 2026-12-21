'use strict';
// The live view: the robot's DiagServer (protocol 3, diaglib 1.0) through backend.js, the protocol in
// live-model.js, the data in the same viewer as recordings (replay.js). This file adds what only live has:
// the status bar, the tunable editors, the camera, pause / go live and the freeze at STOP.
const LM = window.LiveModel;
const POLL_MS = 100, PING_MS = 1000, STALE_MS = 2000;
const live = {
  generation: 0, client: null, store: new LM.LiveStore(), host: '', port: 0,
  connected: false,          // the backend's connection is open (the robot may still be describing)
  ended: '',                 // why the connection ended ('' while it is up)
  views: new Map(),          // LiveRun → the viewer's run object
  shown: null,               // the LiveRun on screen
  frozen: false,             // stopped at STOP: the shown run stays until the next OpMode's log attaches (INIT)
  lastPing: 0, recording: '', recordOn: false,
  tuneKey: '', rows: new Map(), cameraPort: 0, recordPort: 0, everLive: false,
};

window.liveConnected = () => live.connected || (!!live.client && live.everLive);

// ---- Connecting -------------------------------------------------------------------------------------

window.connectLive = async (host, port) => {
  if (!window.Backend) {
    $('failure').textContent = 'Connecting needs the EclipseDashboard desktop app (this page has no backend).';
    return;
  }
  const id = ++live.generation;
  const reconnect = live.everLive && host === live.host && port === live.port;
  if (!reconnect) {
    live.store = new LM.LiveStore();
    live.views = new Map();
    live.shown = null;
    live.everLive = false;
  }
  live.host = host;
  live.port = port;
  live.ended = '';
  live.frozen = false;
  live.connected = false;
  live.client?.close('Reconnecting');
  $('liveReconnect').hidden = true;
  if (reconnect) showStatus('Reconnecting…');
  try {
    await Backend.connect(host, port);
  } catch (e) {
    if (id !== live.generation) return;
    return connectionEnded(String(e?.message ?? e));
  }
  if (id !== live.generation) return;
  live.connected = true;
  const client = live.client = new LM.LiveClient({
    store: live.store,
    send: line => { Backend.send(line).catch(e => { if (id === live.generation) client.close(String(e?.message ?? e)); }); },
  });
  client.on('state', state => {
    if (id !== live.generation) return;
    if (state === 'live') becameLive(host, port);
    else if (state === 'old' || state === 'failed') robotRefused(client.problem);
  });
  client.on('run', change => { if (id === live.generation) phaseChanged(change); });
  client.on('tunables', () => showTunables(true));
  client.on('tune', t => updateTunable(t));
  client.on('notice', message => notifyReplay(message));
  client.on('describe', ({newRun, run}) => {
    if (id !== live.generation || !newRun) return;
    window.refreshRobotLogs?.();
    if (run && live.frozen) resumeAtInit(run);
  });
  client.start();
  pollLoop(id, client);
};

function becameLive(host, port) {
  save('robotIP', host);
  save('port', String(port));
  live.everLive = true;
  if (replay.mode !== 'live' || $('replay').hidden) {
    setViewerMode('live');
    replay.follow = true;
  }
  live.tuneKey = '';
  showCameraPorts();
  update(true);
  window.refreshRobotLogs?.();
}

function robotRefused(problem) {
  const id = ++live.generation;
  Backend.disconnect().catch(() => {});
  live.connected = false;
  if (!live.everLive) {
    setup(problem);
    return;
  }
  live.ended = problem;
  if (id === live.generation) update();
}

window.disconnectLive = async () => {
  live.generation++;
  live.connected = false;
  live.everLive = false;
  live.client?.close('Disconnected');
  live.client = null;
  capturePreview();
  $('video').removeAttribute('src');
  replay.run = null;
  setup();
  await Backend?.disconnect().catch(notify);
};

window.backToLive = () => {
  setViewerMode('live');
  replay.follow = !live.frozen;
  update(true);
};

/** Follow the robot again: the attached run (or the last one), at its newest sample. */
window.goLive = () => {
  live.frozen = false;
  replay.follow = true;
  if (live.client?.run) live.shown = live.client.run;
  showTransport();
  update();
};

function connectionEnded(reason) {
  live.connected = false;
  live.client?.close(reason);
  if (!live.everLive) {
    setup(reason + '. Check the robot’s Wi-Fi and that its DiagServer is on (the Enable DiagServer OpMode), then connect again.');
    return;
  }
  live.ended = reason;
  capturePreview();
  $('video').hidden = true;
  $('video').removeAttribute('src');
  $('lastPreview').hidden = !$('lastPreview').width;
  $('cameraMsg').hidden = !$('lastPreview').hidden;
  $('cameraMsg').textContent = 'No camera frame available';
  $('liveReconnect').hidden = false;
  update();
}
$('liveReconnect').onclick = () => window.connectLive(live.host, live.port);

async function pollLoop(id, client) {
  while (id === live.generation) {
    let f;
    try {
      f = await Backend.poll();
    } catch (e) {
      f = {lines: [], ended: String(e?.message ?? e)};
    }
    if (id !== live.generation) return;
    for (const [at, line] of f.lines ?? []) client.receive(line, at);
    if (id !== live.generation) return;          // the lines ended the session (an old robot)
    live.recording = f.recording ?? '';
    if (f.ended) return connectionEnded(f.ended);
    const now = Date.now();
    if (client.state === 'live' && now - live.lastPing >= PING_MS) {
      live.lastPing = now;
      client.ping();
    }
    update();
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}

// ---- What is shown: follow, pause, freeze at STOP --------------------------------------------------

function phaseChanged({phase}) {
  if (phase !== 'STOP') return;
  // Freeze: the run that just stopped stays on screen until the next OpMode's log attaches (or Go live).
  live.frozen = true;
  live.shown = live.client.run ?? live.shown;
  replay.follow = false;
  if (live.shown) replay.t = live.shown.end;
  showTransport();
}

/** The next OpMode's log attached (INIT): live again, so its INIT checks show as they happen. */
function resumeAtInit(run) {
  live.frozen = false;
  replay.follow = true;
  live.shown = run;
  showTransport();
}

function viewOf(run) {
  let v = live.views.get(run);
  if (!v) {
    v = {live: true, log: run, name: '', info: run.info, events: run.events, phases: [], enabled: [], pose: null, raw: null,
      target: null, path: null, view: 'field', viewChosen: false, t0: 0, graphable: [], tracks: {}};
    live.views.set(run, v);
  }
  return v;
}

/** A pose channel's track (inches, degrees), recomputed only when the channel has new samples. */
function trackOf(v, key, channel) {
  if (!channel || channel.type !== 'struct:Pose2d') return null;
  const cached = v.tracks[key];
  if (cached && cached.n === channel.values.length && cached.first === channel.times[0]) return cached.track;
  const track = RM.poseTrack(channel);
  v.tracks[key] = {n: channel.values.length, first: channel.times[0], track};
  return track;
}

function refreshView(v) {
  const run = v.log;
  v.name = (run.opMode || 'Live') + (run.closed ? ' (ended)' : '');
  v.info = run.info;
  v.events = run.events;
  v.t0 = Number.isFinite(run.start) ? run.start : 0;
  v.phases = run.phases();
  v.enabled = run.enabled();
  const src = window.fieldSourcesOf(v);
  v.pose = src.pose ? trackOf(v, 'pose:' + src.pose, run.channel(src.pose)) : null;
  v.target = trackOf(v, 'target', run.channel('/Auto/Target'));
  v.raw = RM.rawTrack(run);
  if (!v.viewChosen) v.view = RM.defaultFieldView(v.pose, v.raw);
  v.local = v.raw && replay.robot ? RM.localView(v.raw, RM.outlineRadius(replay.robot.outline)) : null;
  v.graphable = RM.graphable(run);
  return v;
}

/** Everything live on screen, after each poll. `fresh`: rebuild the panels (back from a recording). */
function update(fresh = false) {
  const client = live.client;
  if (!client) return;
  if (!live.frozen && replay.follow && client.run) live.shown = client.run;
  if (!live.shown && client.run) live.shown = client.run;
  showStatus();
  showTunables();
  showCamera();
  if (replay.mode !== 'live' || $('replay').hidden) return;
  if (live.shown) {
    const v = refreshView(viewOf(live.shown));
    showLiveRun(v, fresh);
  } else {
    $('replayName').textContent = 'Live';
    $('replayStatus').textContent = 'Waiting for an OpMode: select one on the Driver Station and press INIT';
  }
  window.showLiveState();
  $('recording').textContent = live.recording;
  if (live.recording.includes('ended')) live.recordOn = false;
  $('record').textContent = live.recordOn ? 'Stop recording' : 'Record raw video';
}

window.showLiveState = () => {
  if (replay.mode !== 'live') return;
  const state = $('liveState');
  const run = replay.run;
  let text = '', kind = '';
  if (live.ended) { text = 'Disconnected: showing the data received'; kind = 'off'; }
  else if (live.frozen) { text = 'Frozen at STOP: the next OpMode’s INIT resumes (or Go live)'; kind = 'frozen'; }
  else if (!replay.follow && run) { text = 'Paused, ' + Math.max(0, run.log.end - replay.t).toFixed(1) + ' s behind live'; kind = 'paused'; }
  else if (run) { text = run.log.closed ? 'Run ended' : 'Live'; kind = run.log.closed ? '' : 'live'; }
  state.textContent = text;
  state.dataset.kind = kind;
};

// ---- Status bar -------------------------------------------------------------------------------------

function setItem(id, text, kind = '', title = '') {
  const node = $(id);
  if (node.textContent !== text) node.textContent = text;
  node.dataset.kind = kind;
  node.title = title || node.getAttribute('data-title') || '';
}

/** Mean of a channel's numbers over the last `seconds` (the latest sample alone is jittery). */
function recentMean(channel, seconds) {
  if (!channel || !channel.values.length) return undefined;
  const end = channel.times.at(-1);
  let sum = 0, n = 0;
  for (let i = channel.values.length - 1; i >= 0 && channel.times[i] >= end - seconds; i--) {
    const v = Number(channel.values[i]);
    if (Number.isFinite(v)) { sum += v; n++; }
  }
  return n ? sum / n : undefined;
}

function showStatus(override) {
  const client = live.client, run = client?.run;
  const server = override ?? (live.ended ? 'Disconnected · ' + live.ended
    : client?.state === 'live' ? 'Connected · ' + live.host : 'Connecting to ' + live.host + '…');
  setItem('sbServer', server, live.ended ? 'bad' : client?.state === 'live' ? 'good' : '', live.ended);
  if (!client) return;
  setItem('sbRun', run ? (run.opMode || 'OpMode') + ' · ' + (run.phase || '…') : 'No OpMode (server idle)', run ? 'phase-' + run.phase : '');
  const {value: battery, name: batteryName} = LM.batteryOf(run);
  setItem('sbBattery', Number.isFinite(battery) ? 'Battery ' + RM.formatReading(battery, 'V') : 'Battery —',
    Number.isFinite(battery) && battery < 12 ? 'warn' : '', batteryName || LM.BATTERY_CHANNELS.join(', then '));
  const loop = recentMean(run?.channel(LM.LOOP), 1);
  setItem('sbLoop', loop !== undefined ? 'Loop ' + RM.formatReading(loop, 'ms') : 'Loop —', loop > 40 ? 'warn' : '',
    '/Robot/LoopMs, mean of the last second');
  setItem('sbLink', client.rtt !== null ? 'Link ' + Math.round(client.rtt) + ' ms' : 'Link —', client.rtt > 250 ? 'warn' : '');
  const age = client.lastData ? Date.now() - client.lastData : 0;
  setItem('sbData', !run ? (client.requestedRate ? client.requestedRate + ' Hz' : '')
    : !client.lastData ? 'Waiting for data' : age > STALE_MS ? 'Last sample ' + Math.floor(age / 1000) + ' s ago'
    : client.requestedRate + ' Hz', age > STALE_MS && run ? 'warn' : '', 'DATA lines per second asked for (the robot allows up to ' + client.maxRate + ')');
  setItem('sbDropped', 'Dropped ' + client.dropped.toLocaleString(), client.dropped ? 'warn' : '');
  const sdk = client.sdk();
  $('sbSdk').hidden = !sdk.error && !sdk.warning;
  if (sdk.error) setItem('sbSdk', 'SDK error: ' + sdk.error, 'bad', sdk.error + (sdk.warning ? '\nSDK warning: ' + sdk.warning : ''));
  else if (sdk.warning) setItem('sbSdk', 'SDK warning: ' + sdk.warning, 'warn', sdk.warning);
}

// ---- Run panel --------------------------------------------------------------------------------------

window.showLiveRunInfo = view => {
  const run = view.log, client = live.client;
  const rows = [];
  const add = (label, value) => { if (value !== undefined && value !== null && value !== '') rows.push([label, String(value)]); };
  // DESCRIBE's run carries the log header's run information (diaglib a922ea6): the same rows as a recording,
  // with the phase and the file name added.
  const {phase: _phase, file: _file, ...header} = run.info;
  rows.push(...RM.runInfoRows({info: header, metadata: {}, header: ''}));
  add('Phase', run.phase);
  add('File', run.file);
  if (client) {
    add('diaglib', client.description?.diaglib);
    add('Revision', client.revision);
    add('Rate', client.requestedRate ? client.requestedRate + ' Hz (robot allows ' + client.maxRate + ')' : '');
  }
  add('Buffered', run.records.toLocaleString() + ' samples' + (run.trimmed ? ' (the last ' + run.bufferSeconds / 60 + ' min)' : ''));
  $('runInfoList').replaceChildren(...rows.flatMap(([k, v]) => [element('dt', k), element('dd', v)]));
  $('loggerInfo').hidden = true;
  $('runWarning').hidden = !run.skipped;
  $('runWarning').textContent = run.skipped ? run.skipped + ' DATA lines did not match the channel list and were skipped.' : '';
  $('replayStatus').textContent = [run.info.alliance, run.closed ? 'log closed' : ''].filter(Boolean).join(' · ');
};

// ---- Tunables ---------------------------------------------------------------------------------------

function showTunables(force = false) {
  const client = live.client;
  if (!client) return;
  const list = [...client.tunables.values()];
  const offline = !!live.ended;
  const key = JSON.stringify([offline, list.map(t => [t.name, t.min, t.max, t.kind, t.readonly, t.unit, t.initial])]);
  if (!force && key === live.tuneKey) return;
  live.tuneKey = key;
  live.rows = new Map();
  const numbers = list.filter(t => t.kind !== 'command'), commands = list.filter(t => t.kind === 'command');
  $('settings').replaceChildren(...numbers.map(t => editor(t, offline)));
  if (!numbers.length) $('settings').textContent = client.run ? 'This OpMode has no tunables.' : 'No OpMode running.';
  $('commands').replaceChildren(...commands.map(t => editor(t, offline)));
  $('commandsBox').hidden = !commands.length;
  const readonly = list.length && list.every(t => t.readonly);
  $('tuneState').textContent = offline ? 'Disconnected' : readonly ? 'Read-only: tuning is off on the robot' : '';
}

const valueText = (v, t) => Number.isFinite(v) ? RM.readingNumber(v, t?.unit, t?.decimals) : '—';
const limitText = v => v === -Infinity ? '−∞' : v === Infinity ? '∞' : RM.formatNumber(v);

function editor(t, offline) {
  const locked = t.readonly || offline;
  const row = element('form', '');
  row.className = 'setting' + (locked ? ' readonly' : '');
  const title = element('span', t.name);
  title.className = 'setting-name';
  const now = element('output', '');
  now.className = 'setting-value';
  const input = document.createElement('input');
  input.type = 'number';
  input.step = 'any';
  input.required = true;
  input.setAttribute('aria-label', 'New value for ' + t.name);
  if (Number.isFinite(t.min)) input.min = String(t.min);
  if (Number.isFinite(t.max)) input.max = String(t.max);
  const button = element('button', t.kind === 'command' ? 'Send' : 'Apply');
  const message = element('span', '');
  message.className = 'setting-message';
  const range = element('small', limitText(t.min) + ' to ' + limitText(t.max) + (t.unit ? ' ' + t.unit : ''));
  input.disabled = button.disabled = locked;
  row.title = offline ? 'Not connected' : t.readonly ? 'Tuning is off on the robot (read-only)' : '';
  row.append(title, now, input, button, range, message);
  const r = {t, row, now, input, message, synced: ''};
  live.rows.set(t.name, r);
  updateTunable(t);
  row.onsubmit = async event => {
    event.preventDefault();
    const client = live.client, id = live.generation;
    const value = Number(input.value);
    button.disabled = true;
    message.textContent = 'Sending…';
    message.dataset.kind = '';
    const reply = await client.set(t.name, value);
    if (id !== live.generation) return;
    button.disabled = locked;
    message.textContent = reply.ok ? (t.kind === 'command' ? 'Sent' : 'Applied') : reply.text || reply.code;
    message.dataset.kind = reply.ok ? 'ok' : 'bad';
    if (reply.ok) { r.synced = input.value; updateTunable(t); }
    if (reply.code === 'readonly') showTunables(true);
  };
  return row;
}

function updateTunable(t) {
  const r = live.rows.get(t.name);
  if (!r) return;
  const text = valueText(t.value, t);
  r.now.textContent = t.kind === 'command' ? (Number.isFinite(t.value) ? 'last ' + text : '') : text + (t.unit ? ' ' + t.unit : '');
  const changed = t.kind !== 'command' && t.initial !== null && Number.isFinite(t.value) && t.value !== t.initial;
  r.now.title = (Number.isFinite(t.value) ? 'Exact: ' + RM.exactValue(t.value) : '') +
    (t.initial !== null ? '\nAt declaration: ' + RM.exactValue(t.initial) : '');
  r.row.classList.toggle('changed', changed);
  r.now.dataset.initial = changed ? 'was ' + valueText(t.initial, t) : '';
  // Keep the editor in step with the robot unless the user is typing in it.
  if (document.activeElement !== r.input && (r.input.value === r.synced || r.input.value === '')) {
    // The editor keeps every meaningful digit (only float noise trimmed), so Apply never rounds a gain.
    r.input.value = Number.isFinite(t.value) ? RM.formatNumber(t.value) : '';
    r.synced = r.input.value;
  }
}

// ---- Camera (Limelight through the robot: preview on 5800, web UI 5801, raw stream 5802) -------------

function showCameraPorts() {
  const camera = live.client?.cameras.find(c => c.kind === 'limelight');
  const preview = Number(camera?.preview_port) || 0, record = Number(camera?.record_port) || 0;
  if (preview === live.cameraPort && record === live.recordPort) return;
  live.cameraPort = preview;
  live.recordPort = record;
  $('retry').disabled = !preview;
  $('record').disabled = !record;
  if (preview) $('retry').click();
}

function showCamera() {
  showCameraPorts();
  const port = live.cameraPort;
  document.querySelector('.preview').hidden = !port;
  $('camera').classList.toggle('unavailable', !port);
  $('openLimelight').hidden = !port;
  if (!live.ended) {
    const ready = $('video').naturalWidth > 0;
    $('video').hidden = !ready;
    $('cameraMsg').hidden = ready;
    $('cameraMsg').textContent = 'Waiting for camera stream';
    capturePreview();
  }
}

function capturePreview() {
  const video = $('video'), preview = $('lastPreview');
  if (video.hidden || !video.naturalWidth) return;
  const resized = preview.width !== video.naturalWidth || preview.height !== video.naturalHeight;
  if (resized) {
    preview.width = video.naturalWidth;
    preview.height = video.naturalHeight;
  }
  try { preview.getContext('2d').drawImage(video, 0, 0); }
  catch { if (resized) preview.width = 0; }
}

$('retry').onclick = () => {
  if (!live.cameraPort) return;
  $('video').src = 'http://' + live.host + ':' + live.cameraPort + '/?retry=' + Date.now();
  showCamera();
};
$('openLimelight').onclick = () => Backend.openLimelight().then(() => notify('')).catch(notify);
$('record').onclick = async () => {
  const id = live.generation, enabled = !live.recordOn;
  try {
    // Named after the robot's log, so a clip and the downloaded .wpilog sort together.
    const name = (live.client?.run?.file || '').replace(/\.wpilog$/, '');
    await Backend.record(enabled, live.recordPort, name);
    if (id === live.generation) { live.recordOn = enabled; notify(''); update(); }
  } catch (e) {
    if (id === live.generation) notify(e);
  }
};
$('openVideos').onclick = () => Backend.openVideos().catch(notify);

