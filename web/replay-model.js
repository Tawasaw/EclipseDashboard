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
   * Groups left out of the default layout: AdvantageKit-compatible keys the robot logs for other tools
   * (/SystemStats/EpochTimeMicros, /DriverStation/Enabled, Autonomous, AllianceStation). They stay in
   * All channels and Add channel…; the enabled and Auto time shades every chart instead.
   */
  const DEFAULT_HIDDEN_GROUPS = ['SystemStats', 'DriverStation'];
  const hiddenByDefault = name => DEFAULT_HIDDEN_GROUPS.includes(groupOf(name));

  /**
   * The default layout: one chart per channel group ("/Shot/RpmTarget" → "Shot"), in file order, without the
   * DEFAULT_HIDDEN_GROUPS (they count as placed, so they stay out until added by hand).
   * A layout is keyed by channel name only, so the same layout works live and on any recording:
   *   {format, version: 1, charts: [{title, channels: [name, ...], size}], known: [every channel name placed]}
   */
  function defaultLayout(names) {
    const charts = new Map(), titles = chartTitles(names);
    for (const name of names) {
      if (hiddenByDefault(name)) continue;
      const title = titles.get(name);
      if (!charts.has(title)) charts.set(title, {title, channels: [], size: 'standard'});
      charts.get(title).channels.push(name);
    }
    return {format: LAYOUT_FORMAT, version: 1, charts: [...charts.values()], known: [...names]};
  }

  /** A group with more channels than this is split one level deeper when its channels have one. */
  const SPLIT_OVER = 8;

  /**
   * The default chart of each channel: its group ("/Shot/RpmTarget" → "Shot"), or for a big group whose
   * channels share a second level, that level too ("/Init/Pinpoint/Status" → "Init/Pinpoint"; "/Init/Done"
   * stays in "Init"). Numbers are lines and text and booleans bands, so each sub-chart keeps its own bands.
   */
  function chartTitles(names) {
    const groups = new Map();
    for (const name of names) {
      const g = groupOf(name);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(name);
    }
    const titles = new Map();
    for (const [group, members] of groups) {
      const deep = members.filter(n => n.split('/').filter(Boolean).length >= 3);
      const split = members.length > SPLIT_OVER && deep.length >= 2;
      for (const n of members) {
        const parts = n.split('/').filter(Boolean);
        titles.set(n, split && parts.length >= 3 ? parts[0] + '/' + parts[1] : group);
      }
    }
    return titles;
  }

  /**
   * Checks a layout; returns a clean copy or null. Besides the charts it keeps what an AdvantageScope layout
   * brings (as-layout.js): each chart's hidden curves and tab id, the field's pose and path sources, `fixed`
   * (imported without our extras: new channels get no charts), the imported file (`base`) and the robot size.
   */
  function validLayout(value) {
    if (!value || typeof value !== 'object' || value.format !== LAYOUT_FORMAT || !Array.isArray(value.charts)) return null;
    const sizes = ['standard', 'wide', 'tall', 'large'];
    const strings = a => Array.isArray(a) ? a.filter(n => typeof n === 'string') : [];
    const charts = [];
    for (const c of value.charts) {
      if (!c || typeof c.title !== 'string' || !Array.isArray(c.channels) || !c.channels.every(n => typeof n === 'string')) return null;
      const chart = {title: c.title, channels: [...new Set(c.channels)], size: sizes.includes(c.size) ? c.size : 'standard'};
      if (Array.isArray(c.hidden) && c.hidden.length) chart.hidden = [...new Set(strings(c.hidden))];
      if (typeof c.uuid === 'string' && c.uuid) chart.uuid = c.uuid;
      charts.push(chart);
    }
    const layout = {format: LAYOUT_FORMAT, version: 1, charts, known: strings(value.known)};
    const f = value.field;
    if (f && typeof f === 'object') layout.field = {pose: typeof f.pose === 'string' ? f.pose : null, path: typeof f.path === 'string' ? f.path : null};
    if (value.fixed === true) layout.fixed = true;
    if (value.base && typeof value.base === 'object') layout.base = value.base;
    if (value.robotSize && typeof value.robotSize === 'object') layout.robotSize = value.robotSize;
    return layout;
  }

  /**
   * A saved layout applied to the channels of a log: charts keep the user's order and contents; channels the
   * layout has never seen go to the chart named after their group (a new chart if there is none; none for the
   * DEFAULT_HIDDEN_GROUPS, as in the default). Channels the user removed stay removed, because they are in `known`.
   */
  function mergeLayout(saved, names) {
    const layout = validLayout(saved);
    if (!layout) return defaultLayout(names);
    if (layout.fixed) return layout;            // an AdvantageScope layout as it was made: nothing added
    const known = new Set(layout.known), titles = chartTitles(names);
    layout.charts.forEach(c => c.channels.forEach(n => known.add(n)));
    for (const name of names) {
      if (known.has(name)) continue;
      // Its default chart ("Init/Pinpoint"), else its group's chart (a layout saved before the split), else a new one.
      const group = groupOf(name), title = titles.get(name) ?? group;
      let chart = layout.charts.find(c => c.title === title) ?? layout.charts.find(c => c.title === group);
      if (!chart && !hiddenByDefault(name)) layout.charts.push(chart = {title, channels: [], size: 'standard'});
      chart?.channels.push(name);
      known.add(name);
    }
    layout.known = [...known];
    return layout;
  }

  /** localStorage key for a layout (an AdvantageScope layout file since E2): one per OpMode. */
  function layoutKey(info) {
    return 'eclipse.layout.v2:' + (info?.opMode || 'default');
  }

  /** The key layouts were saved under before they were AdvantageScope files (read once, then saved as v2). */
  function oldLayoutKey(info) {
    return 'eclipse.layout.v1:' + (info?.opMode || 'default');
  }

  /**
   * The field's sources in a log or live run: {pose, path} channel names. The layout's choice when that
   * channel is there with the right type, else /Odometry/Robot and /Auto/Path, else the first channel of
   * the type (struct:Pose2d, struct:Pose2d[]); null when there is none.
   */
  function fieldSources(log, field) {
    const ofType = (choice, preferred, type) => {
      const ok = name => name && log.channel(name)?.type === type;
      if (ok(choice)) return choice;
      if (ok(preferred)) return preferred;
      for (const c of log.channels.values()) if (c.type === type && !c.name.startsWith('/.schema/')) return c.name;
      return null;
    };
    return {pose: ofType(field?.pose, '/Odometry/Robot', 'struct:Pose2d'), path: ofType(field?.path, '/Auto/Path', 'struct:Pose2d[]')};
  }

  /** The planned path at t: the latest pose array at or before t, in inches and degrees ([] before one). */
  function pathAt(channel, t) {
    const poses = channel?.valueAt(t);
    if (!Array.isArray(poses)) return [];
    return poses.filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y))
      .map(p => ({x: p.x / METERS_PER_INCH, y: p.y / METERS_PER_INCH, heading: p.heading * 180 / Math.PI}));
  }

  /**
   * One event {t, text, tag, kind}; kind is 'fault', 'shot', 'phase' or ''. Tags are "tag: message". diaglib's
   * SDK warnings and errors ("SDK warning: …", "SDK error: …") are faults.
   */
  function eventOf(t, text) {
    const colon = text.indexOf(':');
    const tag = colon > 0 ? text.slice(0, colon) : text;
    const kind = /fault|error|fail|reject|warn|crash/i.test(text) ? 'fault'
      : /^(START|STOP)$/.test(tag) ? 'phase'
      : /^shot\b|fired|\bfeed/i.test(text) ? 'shot' : '';
    return {t, text, tag, kind};
  }

  /** /Events as [{t, text, tag, kind}] (see eventOf). */
  function eventsOf(log) {
    const channel = log.channel('/Events');
    if (!channel) return [];
    return channel.values.map((text, i) => eventOf(channel.times[i], text));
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

  /**
   * When the robot was enabled, from /DriverStation/Enabled, split by /DriverStation/Autonomous:
   * [{from, to, auto}] in time order (the last interval runs to the end of the log). [] without Enabled.
   */
  function enabledIntervals(log) {
    const enabled = log.channel('/DriverStation/Enabled'), auto = log.channel('/DriverStation/Autonomous');
    if (!enabled || enabled.type !== 'boolean' || !enabled.values.length) return [];
    const end = enabled.finish ?? log.end;
    const autoAt = t => {
      const i = auto && auto.type === 'boolean' ? indexAt(auto.times, t) : -1;
      return i >= 0 && auto.values[i] === true;
    };
    const out = [];
    const add = (from, to, isAuto) => {
      if (!(to > from)) return;
      const last = out[out.length - 1];
      if (last && last.to === from && last.auto === isAuto) last.to = to;
      else out.push({from, to, auto: isAuto});
    };
    for (let i = 0; i < enabled.values.length; i++) {
      if (enabled.values[i] !== true) continue;
      const from = enabled.times[i], to = Math.min(enabled.times[i + 1] ?? end, end);
      // Split at every Autonomous change inside the enabled time.
      let start = from;
      if (auto) for (let k = 0; k < auto.times.length; k++) {
        const t = auto.times[k];
        if (t <= start || t >= to) continue;
        add(start, t, autoAt(start));
        start = t;
      }
      add(start, to, autoAt(start));
    }
    return out;
  }

  /**
   * Enabled time from the phases, as diaglib's MatchLog writes /DriverStation/Enabled: true from RUN until
   * INIT or STOP (a phase the code sets in between keeps it). For live data, where the DriverStation keys are
   * not channels. `auto`: true for an Autonomous (the whole enabled time is tinted), false or null otherwise.
   */
  function enabledFromPhases(phases, end, auto = null) {
    const out = [];
    let from = null;
    for (const p of phases) {
      if (p.name === 'RUN' && from === null) from = p.from;
      else if ((p.name === 'STOP' || p.name === 'INIT') && from !== null) {
        if (p.from > from) out.push({from, to: p.from, auto: auto === true});
        from = null;
      }
    }
    if (from !== null && end > from) out.push({from, to: end, auto: auto === true});
    return out;
  }

  /** true for an Autonomous, false for a TeleOp, null when the run information does not say (its "mode"). */
  function autonomousOf(info) {
    const mode = String(info?.mode ?? '').toUpperCase();
    return mode.startsWith('AUTO') ? true : mode.startsWith('TELE') ? false : null;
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

  const INFO_ORDER = [['opMode', 'OpMode'], ['alliance', 'Alliance'], ['mode', 'Mode'], ['robot.name', 'Robot'], ['build', 'Build'],
    ['git', 'Git'], ['tree', 'Tree'], ['started', 'Started'], ['program', 'Program'], ['diaglib', 'diaglib']];
  const OUTLINE_KEYS = ['robot.aheadIn', 'robot.behindIn', 'robot.leftIn', 'robot.rightIn'];

  /**
   * The Robot row: "Helios, 16.0 × 14.2 in (ahead 6.61, behind 9.39, left 7.52, right 6.69)" from robot.name
   * and the outline keys; just the name without a usable outline; '' with neither.
   */
  function robotRowText(info) {
    const name = robotName(info), o = outlineFromInfo(info);
    if (!o) return name;
    const size = (o.ahead + o.behind).toFixed(1) + ' × ' + (o.left + o.right).toFixed(1) + ' in';
    const sides = ['ahead', 'behind', 'left', 'right'].map(k => k + ' ' + formatNumber(o[k])).join(', ');
    return (name ? name + ', ' : '') + size + ' (' + sides + ')';
  }

  /**
   * [label, value] rows for the run: the header first (falling back to /Metadata/*), then the logger summary.
   * robot.name and the robot.*In outline keys fold into one Robot row (the raw keys stay when they do not make
   * an outline, so a broken size is still visible).
   */
  function runInfoRows(log) {
    const info = runInfo(log);
    const robot = robotRowText(info), folded = new Set(['robot.name', ...(outlineFromInfo(info) ? OUTLINE_KEYS : [])]);
    const rows = [];
    for (const [key, label] of INFO_ORDER) {
      const value = key === 'robot.name' ? robot : info[key];
      if (value !== undefined && value !== '') rows.push([label, String(value)]);
    }
    for (const [key, value] of Object.entries(info))
      if (!INFO_ORDER.some(([k]) => k === key) && !folded.has(key))
        rows.push([key, typeof value === 'string' ? value : JSON.stringify(value)]);
    if (!log.info && log.header) rows.push(['Header', log.header]);
    return rows;
  }

  /** [label, value] rows from /Logger/* (written at STOP; missing when the log was cut off). */
  function loggerRows(log) {
    const rows = [];
    for (const [name, c] of log.channels) {
      if (!name.startsWith('/Logger/') || !c.values.length) continue;
      rows.push([name.slice(8), formatReading(c.last, c.unit, c.meta?.decimals)]);
    }
    return rows;
  }

  // ---- Numbers for display ------------------------------------------------------------------------
  // Readouts: at most 6 significant digits, fewer when the rest is only noise: double rounding (0.30000000000000004),
  // float32 rounding (0.1f = 0.10000000149011612), or the REV Hub's 16.16 fixed point, which is how the PIDF
  // gains come back (/Shooter/AppliedI 0.0500030517578125 = 3277/65536 → 0.05, F 12.199996948242188 → 12.2).
  // The exact value goes in a tooltip (exactValue). Integers are shown whole: their digits are real.
  const FIXED_POINT_STEP = 1 / 65536;
  const MAX_DIGITS = 6;

  /** How far from v a shorter decimal may be and still be the same logged value. */
  function noiseOf(v) {
    const size = Math.abs(v);
    let noise = size * 1e-12;                                                    // double rounding
    if (Math.fround(v) === v) noise = Math.max(noise, size * 2 ** -24);          // a float32
    if (Number.isInteger(v * 65536)) noise = Math.max(noise, Math.min(FIXED_POINT_STEP / 2, size * 1e-4));   // 16.16
    return noise;
  }

  /** A number trimmed of float noise, as a string. */
  function formatNumber(v) {
    if (typeof v === 'bigint') return v.toString();
    if (Number.isNaN(v)) return 'NaN';
    if (!Number.isFinite(v)) return v > 0 ? 'Infinity' : '-Infinity';
    if (Number.isInteger(v)) return Math.abs(v) <= Number.MAX_SAFE_INTEGER ? String(v) : v.toPrecision(MAX_DIGITS);
    if (Math.abs(v) >= 10 ** MAX_DIGITS) return String(Math.round(v));                   // whole units are enough
    const noise = noiseOf(v);
    for (let p = 1; p < MAX_DIGITS; p++) {
      const r = Number(v.toPrecision(p));
      if (Math.abs(r - v) <= noise) return String(r);
    }
    return String(Number(v.toPrecision(MAX_DIGITS)));
  }

  /** The value exactly as logged (for a tooltip): every digit of a number, the text of anything else. */
  function exactValue(v) {
    if (typeof v === 'number') return String(v);
    if (typeof v === 'bigint') return v.toString();
    return formatValue(v);
  }

  function formatValue(v, unit = '') {
    if (v === undefined || v === null) return '—';
    let s;
    if (typeof v === 'number' || typeof v === 'bigint') s = formatNumber(v);
    else if (typeof v === 'boolean') s = v ? 'true' : 'false';
    else if (typeof v === 'string') s = v;
    else if (Array.isArray(v) && v.length && v.every(p => p && typeof p === 'object' && 'heading' in p && 'x' in p))
      s = v.length + (v.length === 1 ? ' pose' : ' poses');
    else if (Array.isArray(v)) s = '[' + v.map(x => formatValue(x)).join(', ') + ']';
    else if (v instanceof Uint8Array) s = v.length + ' bytes';
    else if (typeof v === 'object' && 'heading' in v && 'x' in v)
      s = 'x ' + formatValue(v.x) + ', y ' + formatValue(v.y) + ', heading ' + formatValue(v.heading);
    else s = JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x);
    return unit && s !== '—' ? s + ' ' + unit : s;
  }

  // ---- Readouts by unit ------------------------------------------------------------------------------
  // A readout shows only the digits the measurement means (legend chips, the status bar, the Run card, the
  // tunables' values, All channels): a resolution per unit, or exactly `decimals` when the channel's
  // metadata (WPILOG) or DESCRIBE entry gives it (diaglib's optional hint). Unknown units: 3 significant
  // digits after trimming float noise. The exact value stays in the tooltip (exactValue); graphs draw the data.
  const UNIT_DECIMALS = {in: 1, mm: 0, ticks: 0, 'ticks/s': 0, rpm: 0, hz: 0, deg: 1, 'deg/s': 1, 'deg/min': 2,
    'in/s': 1, v: 2, a: 2, ms: 1, ns: 0};

  /** Decimals for a reading: the channel's own hint, else the unit's, else null (3 significant digits). */
  function decimalsFor(unit, decimals) {
    const d = typeof decimals === 'string' && decimals.trim() !== '' ? Number(decimals) : decimals;
    if (Number.isInteger(d) && d >= 0 && d <= 15) return d;
    const known = UNIT_DECIMALS[String(unit ?? '').trim().toLowerCase()];
    return known === undefined ? null : known;
  }

  /** v with d decimals, never "-0.0" (a tiny negative value is 0 at this resolution). */
  function fixedText(v, d) {
    const s = v.toFixed(d);
    return /^-0(\.0*)?$/.test(s) ? s.slice(1) : s;
  }

  /** A number at 3 significant digits (whole numbers and values of 1000 or more as whole numbers). */
  function significantText(v) {
    if (Number.isInteger(v) || Math.abs(v) >= 1000) return fixedText(Math.round(v), 0);
    const trimmed = Number(formatNumber(v));
    const s = String(Number(trimmed.toPrecision(3)));
    return s === '-0' ? '0' : s;
  }

  /** A readout without its unit: a number at the unit's resolution (see above), anything else as formatValue. */
  function readingNumber(v, unit = '', decimals = null) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return formatValue(v);
    const d = decimalsFor(unit, decimals);
    return d === null ? significantText(v) : fixedText(v, d);
  }

  /** A readout with its unit ("12.84 V", "0.0 in"). */
  function formatReading(v, unit = '', decimals = null) {
    const s = readingNumber(v, unit, decimals);
    return unit && s !== '—' ? s + ' ' + unit : s;
  }

  /** The decimals an axis may show for a chart's channels: the largest of theirs, null if any has no rule. */
  function axisDecimals(channels) {
    let most = -1;
    for (const c of channels) {
      const d = decimalsFor(c.unit, c.meta?.decimals);
      if (d === null) return null;
      most = Math.max(most, d);
    }
    return most < 0 ? null : most;
  }

  // Axis ticks: round steps (1, 2, 5 × 10^k), labels with the decimals the step needs, so neighbours always
  // differ. When a label would not fit the axis (more than AXIS_CHARS characters) the whole axis uses exponent
  // form ("1.05e-5"), and when even that is too long (a huge value over a small span, like
  // /SystemStats/EpochTimeMicros) the axis shows "+n" from a base written once on the chart.
  const AXIS_CHARS = 8;

  /** The round step nearest span / count (1, 2 or 5 × 10^k, nearest on a log scale). */
  function niceStep(span, count = 4) {
    if (!(span > 0) || !Number.isFinite(span)) return 1;
    const raw = span / Math.max(1, count), power = 10 ** Math.floor(Math.log10(raw)), f = raw / power;
    return (f < Math.SQRT2 ? 1 : f < Math.sqrt(10) ? 2 : f < Math.sqrt(50) ? 5 : 10) * power;
  }

  const exponentOf = x => Math.floor(Math.log10(Math.abs(x)) + 1e-9);

  /** Multiples of step as labels: all fixed ("0.050005"), or all exponent ("1.05e-5") when fixed is too long. */
  function stepLabels(values, step, maxChars) {
    const fixed = values.map(x => Math.abs(x) < step / 2 ? '0' : x.toFixed(Math.min(20, Math.max(0, -exponentOf(step)))));
    if (fixed.every(l => l.length <= maxChars)) return fixed;
    return values.map(x => {
      if (Math.abs(x) < step / 2) return '0';
      const digits = Math.max(0, Math.min(20, exponentOf(x) - exponentOf(step)));
      return Number(x.toExponential(digits)).toExponential().replace('e+', 'e');
    });
  }

  /** Multiples of step from lo to hi. */
  function multiples(lo, hi, step) {
    const values = [];
    for (let k = Math.ceil(lo / step - 1e-6); k * step <= hi + step * 1e-6; k++) values.push(k * step);
    return values;
  }

  /** {step, values}: the round step for about `count` intervals, finer when that leaves fewer than two ticks. */
  function roundTicks(lo, hi, count) {
    let step = niceStep(hi - lo, count), values = multiples(lo, hi, step);
    for (let more = 2; values.length < 2 && more <= 16; more *= 2) values = multiples(lo, hi, step = niceStep(hi - lo, count * more));
    return {step, values};
  }

  /**
   * Ticks for a value axis from lo to hi, about `count` intervals: {ticks: [{v, label}], base}. `base` is null,
   * or {v, label} when the labels are offsets from it ("+5e6" means base + 5e6).
   */
  function axisTicks(lo, hi, count = 4, maxDecimals = null) {
    if (!(hi > lo)) return {ticks: [{v: lo, label: maxDecimals === null ? formatNumber(lo) : fixedText(lo, maxDecimals)}], base: null};
    const {step, values} = roundTicks(lo, hi, count);
    if (!values.length) values.push(lo);
    let plain = stepLabels(values, step, AXIS_CHARS);
    // No more decimals than the channels' unit means, unless the ticks need them to differ.
    if (maxDecimals !== null && plain.some(l => /^-?\d+\.\d+$/.test(l) && l.split('.')[1].length > maxDecimals)) {
      const capped = values.map(v => fixedText(v, maxDecimals));
      if (new Set(capped).size === capped.length) plain = capped;
    }
    if (plain.every(l => l.length <= AXIS_CHARS) && new Set(plain).size === plain.length)
      return {ticks: values.map((v, i) => ({v, label: plain[i]})), base: null};
    const base = values[0];
    const offsets = stepLabels(values.map(v => v - base), step, AXIS_CHARS - 1);
    return {ticks: values.map((v, i) => ({v, label: '+' + offsets[i]})), base: {v: base, label: baseLabel(base, step)}};
  }

  /** The base of an offset axis: every digit down to the step (integers whole while they are exact). */
  function baseLabel(base, step) {
    if (Number.isInteger(base) && Math.abs(base) <= Number.MAX_SAFE_INTEGER && step >= 1) return String(base);
    const digits = Math.max(1, Math.min(21, exponentOf(base) - exponentOf(step) + 1));
    return String(Number(base.toPrecision(digits)));
  }

  /** Ticks for the time axis (seconds, never offset): [{v, label}] with labels like "12.5 s". */
  function timeTicks(t0, t1, count = 4) {
    const {step, values} = roundTicks(t0, t1, count);
    return stepLabels(values, step, 12).map((label, i) => ({v: values[i], label: label + ' s'}));
  }

  const api = {groupOf, isInfoChannel, graphKind, graphable, defaultLayout, chartTitles, SPLIT_OVER, validLayout, mergeLayout, layoutKey, oldLayoutKey, fieldSources, pathAt,
    DEFAULT_HIDDEN_GROUPS, hiddenByDefault, enabledIntervals, robotRowText,
    formatNumber, exactValue, formatReading, readingNumber, decimalsFor, axisDecimals, UNIT_DECIMALS, niceStep, axisTicks, timeTicks, AXIS_CHARS,
    eventOf, eventsOf, phasesOf, sinceRun, enabledFromPhases, autonomousOf, indexAt, poseTrack, lastValid, runInfoRows, loggerRows, formatValue,
    runInfo, robotName, outlineFromInfo, centredOutline, customSize, robotSizeOptions, robotSizeKey, validRobotSize,
    robotOutline, outlineCaption, outlineRect, outlineRadius, rawTrack, defaultFieldView, localView, localTransform,
    METERS_PER_INCH, FIELD_INCHES, LAYOUT_FORMAT, HELIOS, FTC_MAX_INCHES, ROBOT_SIZE_CHOICES, RAW_CHANNELS,
    LOCAL_MIN_SPAN, LOCAL_MARGIN};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ReplayModel = api;
})(typeof self !== 'undefined' ? self : this);
