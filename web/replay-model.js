'use strict';
// What the replay shows, without the DOM: chart layout, events, phases, poses and run information from a
// parsed WPILOG (web/wpilog.js). Tested with Node (test/replay-model.test.js).
(function (root) {
  const groupOf = name => name.split('/').filter(Boolean)[0] ?? name;
  const METERS_PER_INCH = 0.0254;
  const FIELD_INCHES = 141.5;
  const LAYOUT_FORMAT = 'eclipse-dashboard-layout';

  /** Channels shown as info, not graphed: run information, the logger's STOP summary, struct schemas, events. */
  function isInfoChannel(name) {
    return name.startsWith('/Metadata/') || name.startsWith('/Logger/') || name.startsWith('/.schema/') || name === '/Events';
  }

  /** 'line' for numbers, 'band' for booleans and text, null for what a chart cannot show (poses, arrays, raw). */
  function graphKind(type) {
    if (type === 'double' || type === 'float' || type === 'int64') return 'line';
    if (type === 'boolean' || type === 'string') return 'band';
    return null;
  }

  /** Channel names a chart can show, in file order. */
  function graphable(log) {
    return [...log.channels.values()].filter(c => !isInfoChannel(c.name) && graphKind(c.type)).map(c => c.name);
  }

  /**
   * The default layout: one chart per channel group ("/Shot/RpmTarget" → "Shot"), in file order.
   * A layout is keyed by channel name only, so the same layout works live and on any recording:
   *   {format, version: 1, charts: [{title, channels: [name, ...], size}], known: [every channel name placed]}
   */
  function defaultLayout(names) {
    const charts = new Map();
    for (const name of names) {
      const group = groupOf(name);
      if (!charts.has(group)) charts.set(group, {title: group, channels: [], size: 'standard'});
      charts.get(group).channels.push(name);
    }
    return {format: LAYOUT_FORMAT, version: 1, charts: [...charts.values()], known: [...names]};
  }

  /** Checks a saved layout; returns a clean copy or null. */
  function validLayout(value) {
    if (!value || typeof value !== 'object' || value.format !== LAYOUT_FORMAT || !Array.isArray(value.charts)) return null;
    const sizes = ['standard', 'wide', 'tall', 'large'];
    const charts = [];
    for (const c of value.charts) {
      if (!c || typeof c.title !== 'string' || !Array.isArray(c.channels) || !c.channels.every(n => typeof n === 'string')) return null;
      charts.push({title: c.title, channels: [...new Set(c.channels)], size: sizes.includes(c.size) ? c.size : 'standard'});
    }
    const known = Array.isArray(value.known) ? value.known.filter(n => typeof n === 'string') : [];
    return {format: LAYOUT_FORMAT, version: 1, charts, known};
  }

  /**
   * A saved layout applied to the channels of a log: charts keep the user's order and contents; channels the
   * layout has never seen go to the chart named after their group (a new chart if there is none). Channels the
   * user removed stay removed, because they are in `known`.
   */
  function mergeLayout(saved, names) {
    const layout = validLayout(saved);
    if (!layout) return defaultLayout(names);
    const known = new Set(layout.known);
    layout.charts.forEach(c => c.channels.forEach(n => known.add(n)));
    for (const name of names) {
      if (known.has(name)) continue;
      const group = groupOf(name);
      let chart = layout.charts.find(c => c.title === group);
      if (!chart) layout.charts.push(chart = {title: group, channels: [], size: 'standard'});
      chart.channels.push(name);
      known.add(name);
    }
    layout.known = [...known];
    return layout;
  }

  /** localStorage key for a layout: one per OpMode (the robot is not in the log header yet). */
  function layoutKey(info) {
    return 'eclipse.layout.v1:' + (info?.opMode || 'default');
  }

  /** /Events as [{t, text, tag, kind}]; kind is 'fault', 'shot', 'phase' or ''. Tags are "tag: message". */
  function eventsOf(log) {
    const channel = log.channel('/Events');
    if (!channel) return [];
    return channel.values.map((text, i) => {
      const colon = text.indexOf(':');
      const tag = colon > 0 ? text.slice(0, colon) : text;
      const kind = /fault|error|fail|reject|warn/i.test(text) ? 'fault'
        : /^(START|STOP)$/.test(tag) ? 'phase'
        : /^shot\b|fired|\bfeed/i.test(text) ? 'shot' : '';
      return {t: channel.times[i], text, tag, kind};
    });
  }

  /** /Robot/Phase as [{name, from, to}] (the last phase runs to the end of the log). */
  function phasesOf(log) {
    const channel = log.channel('/Robot/Phase');
    if (!channel) return [];
    return channel.values.map((name, i) => ({name, from: channel.times[i], to: channel.times[i + 1] ?? log.end}));
  }

  /** Seconds since START (the RUN phase) or null before it / without one. */
  function sinceRun(t, phases) {
    const run = phases.find(p => p.name === 'RUN');
    return run && t >= run.from ? t - run.from : null;
  }

  /** Index of the last time at or before t in a sorted array, or -1. */
  function indexAt(times, t) {
    let lo = 0, hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= t) lo = mid + 1; else hi = mid;
    }
    return lo - 1;
  }

  /**
   * A pose channel (meters, radians, Pedro frame) as {times, x, y, heading, valid} in inches and degrees,
   * the units of the field drawing. NaN poses are kept as invalid samples (gaps).
   */
  function poseTrack(channel) {
    const n = channel ? channel.values.length : 0;
    const track = {times: new Float64Array(n), x: new Float64Array(n), y: new Float64Array(n),
      heading: new Float64Array(n), valid: new Uint8Array(n), validCount: 0};
    for (let i = 0; i < n; i++) {
      const p = channel.values[i];
      track.times[i] = channel.times[i];
      track.x[i] = p.x / METERS_PER_INCH;
      track.y[i] = p.y / METERS_PER_INCH;
      track.heading[i] = p.heading * 180 / Math.PI;
      const ok = Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.heading);
      track.valid[i] = ok ? 1 : 0;
      if (ok) track.validCount++;
    }
    return track;
  }

  /** The last valid sample at or before t: {i, t, x, y, heading} or null. */
  function lastValid(track, t) {
    for (let i = indexAt(track.times, t); i >= 0; i--)
      if (track.valid[i]) return {i, t: track.times[i], x: track.x[i], y: track.y[i], heading: track.heading[i]};
    return null;
  }

  const INFO_ORDER = [['opMode', 'OpMode'], ['alliance', 'Alliance'], ['build', 'Build'], ['git', 'Git'], ['tree', 'Tree'],
    ['started', 'Started'], ['program', 'Program'], ['diaglib', 'diaglib']];

  /** [label, value] rows for the run: the header first (falling back to /Metadata/*), then the logger summary. */
  function runInfoRows(log) {
    const info = {...log.metadata, ...(log.info && typeof log.info === 'object' ? log.info : {})};
    const rows = [];
    for (const [key, label] of INFO_ORDER) if (info[key] !== undefined && info[key] !== '') rows.push([label, String(info[key])]);
    for (const [key, value] of Object.entries(info))
      if (!INFO_ORDER.some(([k]) => k === key)) rows.push([key, typeof value === 'string' ? value : JSON.stringify(value)]);
    if (!log.info && log.header) rows.push(['Header', log.header]);
    return rows;
  }

  /** [label, value] rows from /Logger/* (written at STOP; missing when the log was cut off). */
  function loggerRows(log) {
    const rows = [];
    for (const [name, c] of log.channels) {
      if (!name.startsWith('/Logger/') || !c.values.length) continue;
      rows.push([name.slice(8), formatValue(c.last, c.unit)]);
    }
    return rows;
  }

  function formatValue(v, unit = '') {
    if (v === undefined || v === null) return '—';
    let s;
    if (typeof v === 'number') s = Number.isNaN(v) ? 'NaN' : Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(6)));
    else if (typeof v === 'bigint') s = v.toString();
    else if (typeof v === 'boolean') s = v ? 'true' : 'false';
    else if (typeof v === 'string') s = v;
    else if (Array.isArray(v)) s = '[' + v.map(x => formatValue(x)).join(', ') + ']';
    else if (v instanceof Uint8Array) s = v.length + ' bytes';
    else if (typeof v === 'object' && 'heading' in v && 'x' in v)
      s = 'x ' + formatValue(v.x) + ', y ' + formatValue(v.y) + ', heading ' + formatValue(v.heading);
    else s = JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x);
    return unit && s !== '—' ? s + ' ' + unit : s;
  }

  const api = {groupOf, isInfoChannel, graphKind, graphable, defaultLayout, validLayout, mergeLayout, layoutKey,
    eventsOf, phasesOf, sinceRun, indexAt, poseTrack, lastValid, runInfoRows, loggerRows, formatValue,
    METERS_PER_INCH, FIELD_INCHES, LAYOUT_FORMAT};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ReplayModel = api;
})(typeof self !== 'undefined' ? self : this);
