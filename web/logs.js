'use strict';
// The robot logs panel (live view): the robot's match logs (LOGS), downloaded byte for byte (GETLOG) into
// a folder on this computer, opened in the replay, deleted on the robot (DELLOG). The backend does each on a
// connection of its own, so live data keeps flowing. Names, sizes and replies: logs-model.js.
const LG = window.LogsModel;
const robotLogs = {entries: [], folder: '', downloading: null, confirm: null, message: '', kind: '', loaded: false};

function logsMessage(text, kind = '') {
  $('logsMessage').textContent = text;
  $('logsMessage').dataset.kind = kind;
}

async function logFolder() {
  if (robotLogs.folder) return robotLogs.folder;
  robotLogs.folder = saved('logFolder') || (await Backend.defaultLogFolder?.().catch(() => '')) || '';
  $('logFolder').value = robotLogs.folder;
  return robotLogs.folder;
}

const joinPath = (folder, name) => folder.replace(/[\\/]+$/, '') + (folder.includes('\\') && !folder.includes('/') ? '\\' : '/') + name;

/** Lists the robot's logs (and which are already in the folder). */
async function refreshRobotLogs() {
  if (!Backend?.listLogs || !window.liveConnected()) return;
  const folder = await logFolder();
  $('logsRefresh').disabled = true;
  try {
    const list = await Backend.listLogs(folder || null);
    const local = new Map(list.map(e => [e.name, e]));
    robotLogs.entries = LG.parseLogList(list).map(e => ({...e, local: local.get(e.name)?.local ?? null,
      partial: local.get(e.name)?.partial ?? null}));
    robotLogs.loaded = true;
    if (!robotLogs.downloading && !robotLogs.kind) logsMessage(robotLogs.entries.length ? '' : 'No logs on the robot yet.');
  } catch (e) {
    logsMessage(String(e?.message ?? e), 'bad');
  } finally {
    $('logsRefresh').disabled = false;
  }
  showRobotLogs();
}
window.refreshRobotLogs = refreshRobotLogs;

function button(text, onclick, title = '') {
  const b = element('button', text);
  b.type = 'button';
  b.onclick = onclick;
  if (title) b.title = title;
  return b;
}

function showRobotLogs() {
  const rows = robotLogs.entries.map(e => {
    const tr = element('tr', '');
    const name = element('td', e.name);
    name.className = 'log-name';
    const started = element('td', LG.startedText(e.started));
    started.title = e.started;
    if (e.recording) {
      const badge = element('span', 'recording');
      badge.className = 'recording-badge';
      started.append(' ', badge);
    }
    const actions = element('td', '');
    actions.className = 'log-actions';
    const d = robotLogs.downloading;
    const have = e.local !== null && e.local === e.size && !e.recording;
    if (d && d.name === e.name) {
      const pct = d.size ? Math.floor(d.received / d.size * 100) : 0;
      const progress = document.createElement('progress');
      progress.max = d.size || 1;
      progress.value = d.received;
      actions.append(progress, element('span', ' ' + pct + '% '), button('Cancel', () => Backend.cancelDownload()));
    } else if (robotLogs.confirm === e.name) {
      const ask = element('span', 'Delete from the robot? ');
      ask.className = 'confirm';
      actions.append(ask, button('Delete', () => deleteRobotLog(e.name)), button('Keep', () => { robotLogs.confirm = null; showRobotLogs(); }));
    } else {
      if (e.recording)
        actions.append(button('Download partial', () => downloadRobotLog(e.name, true), 'Still recording: saves what the robot has ' +
          'written so far (its last record may be cut short), as ' + LG.partialName(e.name)));
      else actions.append(button(have ? 'Download again' : 'Download', () => downloadRobotLog(e.name, false), 'Save to the folder above'));
      if (e.local !== null) actions.append(button('Open', () => openRobotLog(e.name), 'Open the downloaded copy in the replay'));
      if (e.partial !== null) actions.append(button('Open partial', () => openRobotLog(LG.partialName(e.name)),
        'Open the partial copy (downloaded while the robot was still recording) in the replay'));
      const del = button('Delete…', () => { robotLogs.confirm = e.name; showRobotLogs(); },
        e.recording ? 'Still recording: the robot refuses to delete it until the OpMode stops' : 'Delete it on the robot');
      del.disabled = e.recording || !!robotLogs.downloading;
      actions.append(del);
    }
    const size = element('td', LG.sizeText(e.size) + (have ? ' ✓' : ''));
    if (have) size.title = 'Downloaded to the folder above';
    if (e.partial !== null) {
      const badge = element('span', 'partial copy');
      badge.className = 'partial-badge';
      badge.title = LG.partialName(e.name) + ' (' + LG.sizeText(e.partial) + '), downloaded while the robot was still recording';
      size.append(' ', badge);
    }
    tr.append(name, size, element('td', e.opMode), started, actions);
    return tr;
  });
  $('logsList').replaceChildren(...rows);
  $('logsTable').hidden = !rows.length;
  const recording = robotLogs.entries.filter(e => e.recording).length;
  $('logsCount').textContent = !robotLogs.loaded ? '' : (rows.length === 1 ? '1 log' : rows.length + ' logs') +
    (recording ? ', ' + recording + ' recording' : '') + (robotLogs.downloading ? ', downloading…' : '');
}

async function downloadRobotLog(name, partial) {
  const folder = (await logFolder()).trim();
  if (!folder) return logsMessage('Choose a folder for the logs first.', 'bad');
  robotLogs.confirm = null;
  try {
    await Backend.downloadLog(name, folder, partial);
  } catch (e) {
    return logsMessage(String(e?.message ?? e), 'bad');
  }
  robotLogs.downloading = {name, received: 0, size: 0};
  logsMessage('Downloading ' + name + (partial ? ' (partial: still recording)' : '') + '…');
  showRobotLogs();
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 150));
    const p = await Backend.downloadProgress().catch(e => ({state: 'failed', error: String(e?.message ?? e), name}));
    if (!p || p.name !== name) continue;
    robotLogs.downloading = p;
    if (p.state === 'running') { showRobotLogs(); continue; }
    robotLogs.downloading = null;
    if (p.state === 'done' && p.partial)
      logsMessage('Saved ' + p.path + ': partial (still recording), the ' + LG.sizeText(p.size) + ' written so far.', 'ok');
    else if (p.state === 'done') logsMessage('Saved ' + p.path + ' (' + LG.sizeText(p.size) + ', every byte).', 'ok');
    else logsMessage(name + ': ' + p.error, 'bad');
    robotLogs.kind = 'kept';
    await refreshRobotLogs();
    robotLogs.kind = '';
    return;
  }
}

async function openRobotLog(name) {
  const path = joinPath(await logFolder(), name);
  try {
    const bytes = await Backend.readLog(path);
    window.openRecordings([{name, bytes}]);
  } catch (e) {
    logsMessage('Could not open ' + path + ': ' + (e?.message ?? e), 'bad');
  }
}

async function deleteRobotLog(name) {
  robotLogs.confirm = null;
  try {
    await Backend.deleteLog(name);
    logsMessage('Deleted ' + name + ' on the robot.', 'ok');
  } catch (e) {
    logsMessage(name + ': ' + (e?.message ?? e), 'bad');
  }
  robotLogs.kind = 'kept';
  await refreshRobotLogs();
  robotLogs.kind = '';
}

// Closed by default, below the graphs; remembers whether you left it open.
$('logsCard').open = saved('logsOpen') === '1';
$('logsCard').ontoggle = () => save('logsOpen', $('logsCard').open ? '1' : '0');
$('logsRefresh').onclick = () => { logsMessage(''); refreshRobotLogs(); };
$('logFolder').onchange = () => {
  robotLogs.folder = $('logFolder').value.trim();
  save('logFolder', robotLogs.folder);
  refreshRobotLogs();
};
$('logFolderPick').onclick = async () => {
  try {
    const folder = await Backend.pickFolder();
    if (!folder) return;
    robotLogs.folder = folder.replace(/[\\/]+$/, '');
    $('logFolder').value = robotLogs.folder;
    save('logFolder', robotLogs.folder);
    refreshRobotLogs();
  } catch (e) {
    logsMessage(String(e?.message ?? e), 'bad');
  }
};
$('logFolderOpen').onclick = async () => {
  try { await Backend.openFolder(await logFolder()); } catch (e) { logsMessage(String(e?.message ?? e), 'bad'); }
};
