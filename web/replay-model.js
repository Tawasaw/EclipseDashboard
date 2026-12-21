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

  /** localStorage key for a layout: one per OpMode. */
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

  // ---- Robot outline --------------------------------------------------------------------------------
  // An outline is inches from the pose point to the robot's edge ahead of, behind, left of and right of the
  // logged heading: {name, ahead, behind, left, right}. The robot code writes it into the run information
  // ("robot.aheadIn" ...); older logs and other teams' logs fall back to a size the user picks.

  /** Helios (QUAL2 RobotGeometry, CAD): the heading points toward the shooter; the pose is the turret axis. */
  const HELIOS = {name: 'Helios', ahead: 6.61, behind: 9.39, left: 7.52, right: 6.69};
  const FTC_MAX_INCHES = 18;
  const ROBOT_SIZE_CHOICES = {
    log: 'From log',
    helios: 'Helios (QUAL2 CAD)',
    ftc: 'FTC maximum 18 × 18 in',
    custom: 'Custom',
  };
  const ROBOT_SIZE_FORMAT = 'eclipse.robotSize.v1:';

  /** The run information: the header JSON over /Metadata/* (the same merge as the Run panel). */
  function runInfo(log) {
    return {...(log?.metadata ?? {}), ...(log?.info && typeof log.info === 'object' ? log.info : {})};
  }

  /** The robot's name from the run information, or ''. */
  function robotName(info) {
    const name = info?.['robot.name'];
    return typeof name === 'string' ? name.trim() : '';
  }

  /** The outline the log carries (all four robot.*In keys, numbers ≥ 0, a non-empty box), or null. */
  function outlineFromInfo(info) {
    if (!info) return null;
    const read = key => {
      const v = info['robot.' + key + 'In'];
      if (typeof v === 'string' && v.trim() === '') return NaN;
      return typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
    };
    const o = {name: robotName(info), ahead: read('ahead'), behind: read('behind'), left: read('left'), right: read('right')};
    const sides = [o.ahead, o.behind, o.left, o.right];
    if (!sides.every(v => Number.isFinite(v) && v >= 0) || o.ahead + o.behind <= 0 || o.left + o.right <= 0) return null;
    return o;
  }

  /** A box of the given length (along the heading) and width, centred on the pose point. */
  function centredOutline(name, length, width) {
    return {name, ahead: length / 2, behind: length / 2, left: width / 2, right: width / 2};
  }

  /** A custom size in inches, or null when it is not a sensible robot (0.5 to 100 in). */
  function customSize(length, width) {
    const ok = v => Number.isFinite(v) && v >= 0.5 && v <= 100;
    return ok(length) && ok(width) ? {length, width} : null;
  }

  /** [value, label] for the Robot size select; "From log" only when the log has an outline. */
  function robotSizeOptions(fromLog) {
    return Object.entries(ROBOT_SIZE_CHOICES).filter(([value]) => value !== 'log' || fromLog);
  }

  /** localStorage key for the robot size choice: one per robot.name, "default" without one. */
  function robotSizeKey(info) {
    return ROBOT_SIZE_FORMAT + (robotName(info) || 'default');
  }

  /** A saved choice ({choice, length, width}) checked; null when it is not one. */
  function validRobotSize(value) {
    if (!value || typeof value !== 'object' || !(value.choice in ROBOT_SIZE_CHOICES)) return null;
    const size = customSize(Number(value.length), Number(value.width));
    return {choice: value.choice, length: size ? size.length : FTC_MAX_INCHES, width: size ? size.width : FTC_MAX_INCHES};
  }

  /**
   * The outline to draw: {choice, outline, source, length, width, caption}. The log's own outline is the default
   * when there is one; a saved "From log" on a log without one, or nothing saved, falls back to Helios
   * (what the replay always drew before logs carried the size).
   */
  function robotOutline(info, saved) {
    const fromLog = outlineFromInfo(info);
    const pick = validRobotSize(saved) ?? {choice: fromLog ? 'log' : 'helios', length: FTC_MAX_INCHES, width: FTC_MAX_INCHES};
    let {choice} = pick;
    if (choice === 'log' && !fromLog) choice = 'helios';
    let outline, source;
    if (choice === 'log') { outline = fromLog; source = 'from log'; }
    else if (choice === 'helios') { outline = {...HELIOS}; source = 'QUAL2 CAD'; }
    else if (choice === 'ftc') { outline = centredOutline('FTC maximum', FTC_MAX_INCHES, FTC_MAX_INCHES); source = 'FTC maximum'; }
    else { outline = centredOutline('Custom', pick.length, pick.width); source = 'custom'; }
    return {choice, outline, source, length: pick.length, width: pick.width, caption: outlineCaption(outline, source)};
  }

  /** "Robot: Helios, 16.0 × 14.2 in (from log)". */
  function outlineCaption(outline, source) {
    const length = outline.ahead + outline.behind, width = outline.left + outline.right;
    const name = outline.name && outline.name !== 'Custom' && outline.name !== 'FTC maximum' ? outline.name + ', ' : '';
    return 'Robot: ' + name + length.toFixed(1) + ' × ' + width.toFixed(1) + ' in (' + source + ')';
  }

  /**
   * The outline as a rectangle [x, y, w, h] in inches in the robot's heading frame: +x along the heading,
   * +y to the right of it (the canvas frame after rotating by the heading, where +y is down).
   */
  function outlineRect(outline) {
    return [-outline.behind, -outline.left, outline.ahead + outline.behind, outline.left + outline.right];
  }

  /** The farthest corner of the outline from the pose point, in inches. */
  function outlineRadius(outline) {
    return Math.hypot(Math.max(outline.ahead, outline.behind), Math.max(outline.left, outline.right));
  }

  // ---- Local path: the Pinpoint's own reading when there is no field pose ---------------------------
  // /Pinpoint/RawXIn, RawYIn (inches) and RawHeadingDeg: the goBILDA Pinpoint's frame, zeroed at INIT:
  // +x forward (the direction the robot faced at INIT, the logged heading), +y left, heading CCW positive.
  // That is the same handedness as the Pedro field frame, so it draws with +x right and +y up.
  const RAW_CHANNELS = ['/Pinpoint/RawXIn', '/Pinpoint/RawYIn', '/Pinpoint/RawHeadingDeg'];
  const LOCAL_MIN_SPAN = 48;           // inches across the local view at the least (two tiles)
  const LOCAL_MARGIN = 6;              // inches around the path and the robot outline

  /**
   * The raw Pinpoint path as a pose track (inches, degrees) on the times of /Pinpoint/RawXIn, each sample
   * paired with the latest Y and heading logged before the next X; null without the three channels or values.
   */
  function rawTrack(log) {
    const [cx, cy, ch] = RAW_CHANNELS.map(name => log.channel(name));
    if (!cx || !cy || !ch || !cx.values.length || !cy.values.length || !ch.values.length) return null;
    const n = cx.values.length, num = v => typeof v === 'bigint' ? Number(v) : v;
    const track = {times: new Float64Array(n), x: new Float64Array(n), y: new Float64Array(n),
      heading: new Float64Array(n), valid: new Uint8Array(n), validCount: 0};
    for (let i = 0; i < n; i++) {
      const before = i + 1 < n ? cx.times[i + 1] - 1e-9 : Infinity;
      const iy = indexAt(cy.times, before), ih = indexAt(ch.times, before);
      const x = num(cx.values[i]), y = iy >= 0 ? num(cy.values[iy]) : NaN, h = ih >= 0 ? num(ch.values[ih]) : NaN;
      track.times[i] = cx.times[i];
      track.x[i] = x;
      track.y[i] = y;
      track.heading[i] = h;
      const ok = Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(h);
      track.valid[i] = ok ? 1 : 0;
      if (ok) track.validCount++;
    }
    return track.validCount ? track : null;
  }

  /** 'field' when the run has a valid field pose, 'local' when it only has the raw Pinpoint path, else 'field'. */
  function defaultFieldView(pose, raw) {
    return pose?.validCount ? 'field' : raw?.validCount ? 'local' : 'field';
  }

  /**
   * The local view of a track: a square of `span` inches centred on the first valid sample (the start), wide
   * enough for the whole path plus the outline and a margin, and grid lines every `step` inches through the
   * start. {cx, cy, span, step} or null without a valid sample.
   */
  function localView(track, radius = 0) {
    let first = -1;
    for (let i = 0; i < track.times.length && first < 0; i++) if (track.valid[i]) first = i;
    if (first < 0) return null;
    const cx = track.x[first], cy = track.y[first];
    let reach = 0;
    for (let i = first; i < track.times.length; i++)
      if (track.valid[i]) reach = Math.max(reach, Math.abs(track.x[i] - cx), Math.abs(track.y[i] - cy));
    const half = Math.max(LOCAL_MIN_SPAN / 2, reach + radius + LOCAL_MARGIN);
    // The finest step that needs at most 7 lines each side, so the path fills the square.
    const step = [6, 12, 24, 48, 96, 192, 384].find(s => Math.ceil(half / s) <= 7) ?? Math.ceil(half / 7 / 384) * 384;
    return {cx, cy, span: 2 * step * Math.ceil(half / step), step};
  }

  /**
   * Inches to canvas pixels for a local view drawn in the square box {left, top, size} (pixels):
   * {x: in → px, y: in → px, scale: px per inch}. +x is right and +y up, like the field.
   */
  function localTransform(view, box) {
    const scale = box.size / view.span, x0 = view.cx - view.span / 2, y1 = view.cy + view.span / 2;
    return {scale, x: x => box.left + (x - x0) * scale, y: y => box.top + (y1 - y) * scale};
  }

  const INFO_ORDER = [['opMode', 'OpMode'], ['alliance', 'Alliance'], ['robot.name', 'Robot'], ['build', 'Build'], ['git', 'Git'], ['tree', 'Tree'],
    ['started', 'Started'], ['program', 'Program'], ['diaglib', 'diaglib']];

  /** [label, value] rows for the run: the header first (falling back to /Metadata/*), then the logger summary. */
  function runInfoRows(log) {
    const info = runInfo(log);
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
    runInfo, robotName, outlineFromInfo, centredOutline, customSize, robotSizeOptions, robotSizeKey, validRobotSize,
    robotOutline, outlineCaption, outlineRect, outlineRadius, rawTrack, defaultFieldView, localView, localTransform,
    METERS_PER_INCH, FIELD_INCHES, LAYOUT_FORMAT, HELIOS, FTC_MAX_INCHES, ROBOT_SIZE_CHOICES, RAW_CHANNELS,
    LOCAL_MIN_SPAN, LOCAL_MARGIN};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ReplayModel = api;
})(typeof self !== 'undefined' ? self : this);
