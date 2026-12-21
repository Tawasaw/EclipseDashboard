'use strict';
// Shared page helpers and the connection screen. The live view is live.js (protocol 3 through backend.js);
// the viewer both live and recorded data use is replay.js.
const $ = id => document.getElementById(id);
const colors = ['#007b63', '#bd5124', '#426aca', '#9d4287', '#987513', '#377a8a'];
let session = 0;              // bumped whenever the page changes what it shows: stale async work checks it

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
function saved(key) { try { return localStorage.getItem(key); } catch { return null; } }
function save(key, value) { try { localStorage.setItem(key, value); } catch {} }
function notify(e) { $('notice').textContent = e ? String(e?.message ?? e) : ''; }

$('host').value = saved('robotIP') || '192.168.43.1';
$('port').value = saved('port') || '5599';

/** Back to the connection screen, with an optional message. */
function setup(message = '') {
  session++;
  $('replay').hidden = true;
  $('setup').hidden = false;
  $('failure').textContent = message;
  notify('');
}

$('connection').onsubmit = event => {
  event.preventDefault();
  $('failure').textContent = '';
  window.connectLive($('host').value.trim(), Number($('port').value));
};
