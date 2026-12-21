'use strict';
// The robot's logs over the link (web/logs-model.js) end to end against the fake robot over TCP: LOGS,
// GETLOG with exactly `size` bytes, a cut connection refused, DELLOG refused while recording. Each on a
// connection of its own while a live client keeps receiving DATA, as the app does.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const crypto = require('node:crypto');
const LG = require('../web/logs-model.js');
const LM = require('../web/live-model.js');
const {FakeRobot, serve, demoLog} = require('./support/fake-robot');

function connectRaw(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => resolve(socket));
    socket.once('error', reject);
  });
}

/** One command, one reply line (OK, ERR, LOGLIST), on a fresh connection. */
async function ask(port, line) {
  const socket = await connectRaw(port);
  socket.setEncoding('utf8');
  socket.write(line + '\n');
  let buffer = '';
  const reply = await new Promise(resolve => socket.on('data', chunk => {
    buffer += chunk;
    const nl = buffer.indexOf('\n');
    if (nl >= 0) resolve(buffer.slice(0, nl));
  }));
  socket.destroy();
  return reply;
}

/** GETLOG through LogDownload; `cutAfter` closes the connection after that many body bytes. */
async function download(port, name, {cutAfter = null} = {}) {
  const socket = await connectRaw(port);
  const d = new LG.LogDownload(name);
  socket.write('GETLOG ' + name + '\n');
  await new Promise(resolve => {
    socket.on('data', chunk => {
      let bytes = new Uint8Array(chunk);
      if (cutAfter !== null && d.state === 'body' && d.received + bytes.length > cutAfter) bytes = bytes.slice(0, cutAfter - d.received);
      d.feed(bytes);
      if (cutAfter !== null && d.state === 'body' && d.received >= cutAfter) { socket.destroy(); d.end(); resolve(); }
      if (d.state === 'done' || d.state === 'failed') { socket.destroy(); resolve(); }
    });
    socket.on('close', () => { d.end(); resolve(); });
  });
  return d;
}

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

test('LOGS lists the robot logs newest first; GETLOG gives exactly the bytes; DELLOG deletes', async () => {
  const big = crypto.randomBytes(1_234_567);
  const robot = new FakeRobot({logs: [
    {name: '2026_12_19__18_40_02__Qual2_Auto.wpilog', bytes: new Uint8Array(big), opMode: 'Qual2 Auto', started: '2026-12-19T18:40:02.000-0800'},
    {name: '2026_12_20__09_00_00__Qual2_TeleOp.wpilog', bytes: Uint8Array.of(1, 2, 3), opMode: 'Qual2 TeleOp', started: '2026-12-20T09:00:00.000-0800'},
  ]});
  robot.attach(demoLog());                       // a third log, still recording
  const server = await serve(robot);
  // A live client keeps its DATA flowing meanwhile.
  const liveSocket = await connectRaw(server.port);
  const client = new LM.LiveClient({send: line => liveSocket.write(line + '\n')});
  let buffer = '';
  liveSocket.setEncoding('utf8');
  liveSocket.on('data', chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) { client.receive(buffer.slice(0, nl)); buffer = buffer.slice(nl + 1); }
  });
  try {
    client.start();
    await new Promise(r => setTimeout(r, 30));
    const reply = await ask(server.port, 'LOGS');
    assert.match(reply, /^LOGLIST \[/);
    const list = LG.parseLogList(reply.slice(8));
    assert.deepEqual(list.map(l => [l.name, l.size, l.recording]), [
      ['2026_12_20__14_03_11__Demo_Auto.wpilog', 0, true],
      ['2026_12_20__09_00_00__Qual2_TeleOp.wpilog', 3, false],
      ['2026_12_19__18_40_02__Qual2_Auto.wpilog', 1_234_567, false]]);
    assert.equal(LG.sizeText(list[2].size), '1.2 MB');
    assert.equal(LG.startedText(list[2].started), 'Dec 19 18:40');

    robot.tick(1);
    const d = await download(server.port, '2026_12_19__18_40_02__Qual2_Auto.wpilog');
    assert.equal(d.state, 'done');
    assert.equal(d.size, 1_234_567);
    assert.equal(sha(d.bytes()), sha(big));
    robot.tick(2);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(client.run.records, 2, 'live DATA kept flowing on its own connection');

    // The connection cut part-way: refused, nothing to save.
    const cut = await download(server.port, '2026_12_19__18_40_02__Qual2_Auto.wpilog', {cutAfter: 100_000});
    assert.equal(cut.state, 'failed');
    assert.match(cut.error, /^Only 100000 of 1234567 bytes arrived: not saved$/);
    assert.equal(cut.bytes().length, 0);

    // Errors.
    const unknown = await download(server.port, 'nope.wpilog');
    assert.equal(unknown.error, 'The robot has no log of that name (deleted?)');
    assert.equal(LG.errorText(await ask(server.port, 'GETLOG ../../settings.properties'), 'getlog'), 'Not a log file name the robot accepts');
    assert.equal(LG.errorText(await ask(server.port, 'DELLOG 2026_12_20__14_03_11__Demo_Auto.wpilog'), 'dellog'),
      'Still recording: stop the OpMode first');
    assert.equal(await ask(server.port, 'DELLOG 2026_12_20__09_00_00__Qual2_TeleOp.wpilog'), 'OK');
    assert.equal(LG.errorText(await ask(server.port, 'DELLOG 2026_12_20__09_00_00__Qual2_TeleOp.wpilog'), 'dellog'),
      'The robot has no log of that name (deleted already?)');
    assert.equal(LG.parseLogList((await ask(server.port, 'LOGS')).slice(8)).length, 2);
    // After STOP the log can be deleted.
    robot.detach();
    assert.equal(await ask(server.port, 'DELLOG 2026_12_20__14_03_11__Demo_Auto.wpilog'), 'OK');
  } finally {
    liveSocket.destroy();
    await server.close();
  }
});

test('log names and list entries', () => {
  assert.ok(LG.validName('2026_12_20__14_03_11__Qual2_TeleOp.wpilog'));
  for (const bad of ['', 'x.WPILOG', '.x.wpilog', '../x.wpilog', 'a/b.wpilog', 'a\\b.wpilog', 'c:x.wpilog', 'a\nb.wpilog'])
    assert.ok(!LG.validName(bad), bad);
  assert.deepEqual(LG.parseLogList('[{"name":"../x.wpilog"},{"name":"a.wpilog","size":"12","recording":1}]'),
    [{name: 'a.wpilog', size: 12, opMode: '', started: '', recording: false}]);
  assert.throws(() => LG.parseLogList('{'), /does not read/);
  // A copy of a log still recording gets its own name, which the replay recognises.
  assert.equal(LG.partialName('2026_12_20__14_03_11__Qual2_TeleOp.wpilog'), '2026_12_20__14_03_11__Qual2_TeleOp.partial.wpilog');
  assert.ok(LG.isPartialName(LG.partialName('a.wpilog')) && !LG.isPartialName('a.wpilog'));
  assert.ok(LG.validName(LG.partialName('a.wpilog')));
  const d = new LG.LogDownload('a.wpilog');
  d.feed(new TextEncoder().encode('LOGDATA a.wpilog 4\r\nab'));
  assert.equal(d.state, 'body');
  d.feed(new TextEncoder().encode('cdEXTRA'));
  assert.equal(d.state, 'done');
  assert.deepEqual([...d.bytes()], [97, 98, 99, 100]);
  assert.equal(LG.errorText('ERR busy too many clients', 'logs'), 'The robot already has 8 connections: close one and retry');
});
