'use strict';
// The robot's match logs over the link (DiagServer protocol 3, "Logs over the link"): LOGS → LOGLIST,
// GETLOG → LOGDATA name size + exactly size bytes, DELLOG → OK. No transport here: the desktop app does
// these in Rust (src-tauri/src/main.rs, on a connection of their own so live data keeps flowing); this file
// has the same rules for the page (the list, names, sizes, replies) and a byte-exact download used by the
// tests and the in-page stand-in (test/support/fake-backend.js).
(function (root) {
  /** The names GETLOG and DELLOG accept: a plain *.wpilog file name (no path, no control characters). */
  function validName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 255 && name.endsWith('.wpilog') &&
      !name.startsWith('.') && !/[\/\\:\u0000-\u001f\u007f]/.test(name);
  }

  /**
   * Where a copy of a log still recording is saved: "<stem>.partial.wpilog", so it is never taken for the
   * whole log; the replay recognises the name (isPartialName) and says the copy is partial.
   */
  function partialName(name) {
    return name.replace(/\.wpilog$/, '') + '.partial.wpilog';
  }
  function isPartialName(name) {
    return /\.partial\.wpilog$/.test(String(name));
  }

  /** LOGLIST's JSON as [{name, size, opMode, started, recording}], newest first; entries with bad names left out. */
  function parseLogList(json) {
    let list;
    try { list = typeof json === 'string' ? JSON.parse(json) : json; } catch { throw Error('The robot sent a log list that does not read'); }
    if (!Array.isArray(list)) throw Error('The robot sent a log list that does not read');
    return list.filter(e => e && validName(e.name)).map(e => ({
      name: e.name, size: Number.isFinite(Number(e.size)) ? Number(e.size) : 0,
      opMode: typeof e.opMode === 'string' ? e.opMode : '', started: typeof e.started === 'string' ? e.started : '',
      recording: e.recording === true,
    })).sort((a, b) => b.name.localeCompare(a.name));
  }

  /** "1.2 MB", "640 KB", "512 B". */
  function sizeText(bytes) {
    if (!(bytes >= 0)) return '';
    if (bytes < 1000) return bytes + ' B';
    if (bytes < 1e6) return (bytes / 1e3).toFixed(bytes < 1e4 ? 1 : 0) + ' KB';
    return (bytes / 1e6).toFixed(1) + ' MB';
  }

  /** "2026-12-20T14:03:11.250-0800" → "Dec 20 14:03" (the robot's local time as written). */
  function startedText(started) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(started || '');
    if (!m) return started || '';
    const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1] ?? m[2];
    return month + ' ' + Number(m[3]) + ' ' + m[4] + ':' + m[5];
  }

  const ERRORS = {
    getlog: {unknown: 'The robot has no log of that name (deleted?)', invalid: 'Not a log file name the robot accepts',
      io: 'The robot could not read the file'},
    dellog: {unknown: 'The robot has no log of that name (deleted already?)', invalid: 'Not a log file name the robot accepts',
      busy: 'Still recording: stop the OpMode first', io: 'The robot could not delete the file'},
  };

  /** An ERR reply as a sentence for `op` ('getlog', 'dellog', 'logs'). */
  function errorText(line, op) {
    const m = /^ERR (\S+)(?: (.*))?$/.exec(line || '');
    if (!m) return 'Unexpected reply from the robot: ' + String(line).slice(0, 80);
    if (m[1] === 'unknown' && op === 'logs') return 'This robot’s diaglib does not list logs (it needs diaglib 1.0)';
    if (m[1] === 'busy' && /too many clients/.test(m[2] ?? '')) return 'The robot already has 8 connections: close one and retry';
    return ERRORS[op]?.[m[1]] ?? ('The robot refused: ' + (m[2] || m[1]));
  }

  /**
   * One GETLOG download, fed the bytes of its connection as they come: the LOGDATA line, then exactly `size`
   * bytes. state: 'header' → 'body' → 'done', or 'failed' (error). `chunks` are the file's bytes; a download
   * that ends early (end()) fails, so a partial file is never saved.
   */
  class LogDownload {
    constructor(name) {
      this.name = name;
      this.state = 'header';
      this.size = null;
      this.received = 0;
      this.chunks = [];
      this.error = '';
      this.line = [];
    }
    feed(bytes) {
      let at = 0;
      while (at < bytes.length && this.state === 'header') {
        const b = bytes[at++];
        if (b !== 10) { this.line.push(b); continue; }
        const text = new TextDecoder().decode(Uint8Array.from(this.line)).replace(/\r$/, '');
        this.line = [];
        if (text.startsWith('ERR ')) return this.fail(errorText(text, 'getlog'));
        const m = /^LOGDATA (.+) (\d+)$/.exec(text);
        if (!m) continue;                                 // a push (DROPPED...) before the reply: skip it
        if (m[1] !== this.name) return this.fail('The robot sent another log (' + m[1] + ')');
        this.size = Number(m[2]);
        this.state = this.size === 0 ? 'done' : 'body';
      }
      if (this.state === 'body' && at < bytes.length) {
        const take = Math.min(bytes.length - at, this.size - this.received);
        this.chunks.push(bytes.slice(at, at + take));
        this.received += take;
        if (this.received === this.size) this.state = 'done';
      }
      return this.state;
    }
    /** The connection ended: anything short of `size` bytes fails. */
    end() {
      if (this.state === 'header') this.fail('The robot closed the connection before sending the log');
      else if (this.state === 'body') this.fail('Only ' + this.received + ' of ' + this.size + ' bytes arrived: not saved');
      return this.state;
    }
    fail(error) {
      this.state = 'failed';
      this.error = error;
      this.chunks = [];
      return this.state;
    }
    /** The whole file once done; nothing otherwise (a partial download is never handed out). */
    bytes() {
      if (this.state !== 'done') return new Uint8Array(0);
      const out = new Uint8Array(this.received);
      let at = 0;
      for (const c of this.chunks) { out.set(c, at); at += c.length; }
      return out;
    }
  }

  const api = {validName, partialName, isPartialName, parseLogList, sizeText, startedText, errorText, LogDownload};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LogsModel = api;
})(typeof self !== 'undefined' ? self : this);
