'use strict';
// Layouts as AdvantageScope layout files (File → Export Layout… / Import Layout… in AdvantageScope), the
// one layout format of EclipseDashboard, live and on recordings. Checked against AdvantageScope's source
// (26.x): the file is {hubs: [{x, y, width, height, state: HubState}], satellites: [], version}, HubState
// {sidebar, tabs: {selected, tabs: [{type, title, controller, controllerUUID, renderer, controlsHeight}]}}
// (src/shared/HubState.ts; type numbers in src/shared/TabType.ts). What maps:
//
//   Line Graph (type 1) ↔ a chart: controller.leftSources / rightSources / discreteSources[].logKey are the
//     chart's channels (numbers on the left axis, booleans and text as stripes); visible: false ↔ a hidden
//     curve (LineGraphController.saveState, SourceListItemState).
//   2D Field (type 2) ↔ the field view: the first "robot" source is the pose, the first "trajectory" source
//     the planned path (Field2dController.saveState, Field2dController_Config).
//   Everything else (3D Field, Video, Mechanism, Table...) and every key we don't use is kept as imported,
//     so an imported layout exports again without loss.
//   Our extras (chart sizes, the channels already placed, the robot size) go in "eclipseDashboard", a key
//     AdvantageScope ignores (it reads only hubs, satellites and version).
//
// The internal layout is replay-model.js's {format, version, charts: [{title, channels, size, hidden, uuid}],
// known, field: {pose, path}, fixed, base, robotSize}: `base` is the imported file, `fixed` a layout that came
// from AdvantageScope without our extras (new channels don't get charts added to it).
(function (root) {
  const RM = typeof module === 'object' && module.exports ? require('./replay-model.js') : root.ReplayModel;
  const TAB = {documentation: 0, lineGraph: 1, field2d: 2};
  const EXTRA = 'eclipseDashboard';
  const AS_VERSION = '26.0.2';             // what QUAL2's layouts were made with (doc/advantagescope/)
  const GRAPH_COLORS = ['#2b66a2', '#e5b31b', '#af2437', '#80588e', '#e48b32', '#c0b487', '#858584', '#3b875a', '#d993aa', '#5f4528'];
  const SIZES = ['standard', 'wide', 'tall', 'large'];

  const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));

  /** A controllerUUID like AdvantageScope's (32 lower-case letters and digits). */
  function uuid() {
    let s = '';
    for (let i = 0; i < 32; i++) s += '0123456789abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 36)];
    return s;
  }

  /** True when `json` has what AdvantageScope's Import Layout checks: version, hubs[] and satellites[]. */
  function isAdvantageScope(json) {
    return !!json && typeof json === 'object' && 'version' in json && Array.isArray(json.hubs) && Array.isArray(json.satellites);
  }

  const sourcesOf = controller => ['leftSources', 'rightSources', 'discreteSources']
    .flatMap(k => Array.isArray(controller?.[k]) ? controller[k] : []).filter(s => s && typeof s.logKey === 'string');

  /**
   * An AdvantageScope layout file as the internal layout. Throws with a readable message for anything else
   * (including AdvantageScope's old pre-2023 format, {layout: [...]}).
   */
  function fromAdvantageScope(json) {
    if (!isAdvantageScope(json)) {
      if (json && Array.isArray(json.layout)) throw Error('This is an old AdvantageScope layout (before 2023): open it in a current AdvantageScope and export it again.');
      throw Error('This file is not an AdvantageScope layout (it needs "hubs", "satellites" and "version").');
    }
    const extra = json[EXTRA] && typeof json[EXTRA] === 'object' ? json[EXTRA] : null;
    const base = clone(json);
    delete base[EXTRA];
    const tabs = Array.isArray(json.hubs[0]?.state?.tabs?.tabs) ? json.hubs[0].state.tabs.tabs : [];
    const charts = [];
    let field = {pose: null, path: null};
    let fieldSeen = false;
    for (const tab of tabs) {
      if (!tab || typeof tab !== 'object') continue;
      if (tab.type === TAB.lineGraph) {
        const sources = sourcesOf(tab.controller);
        let channels = [...new Set(sources.map(s => s.logKey))];
        // Our legend order, when it differs from AdvantageScope's (numbers, then stripes).
        const order = extra?.charts?.[tab.controllerUUID]?.order;
        if (Array.isArray(order) && order.length === channels.length && channels.every(n => order.includes(n))) channels = [...order];
        const hidden = channels.filter(key => sources.filter(s => s.logKey === key).every(s => s.visible === false));
        const size = extra?.charts?.[tab.controllerUUID]?.size;
        charts.push({title: typeof tab.title === 'string' && tab.title ? tab.title : 'Line Graph', channels,
          size: SIZES.includes(size) ? size : 'standard', hidden, uuid: String(tab.controllerUUID ?? '')});
      } else if (tab.type === TAB.field2d && !fieldSeen) {
        fieldSeen = true;
        const sources = Array.isArray(tab.controller?.sources) ? tab.controller.sources : [];
        field = {pose: sources.find(s => s?.type === 'robot')?.logKey ?? null,
          path: sources.find(s => s?.type === 'trajectory')?.logKey ?? null};
      }
    }
    const known = Array.isArray(extra?.known) ? extra.known.filter(n => typeof n === 'string') : null;
    const robotSize = extra?.robotSize && typeof extra.robotSize === 'object' ? clone(extra.robotSize) : null;
    return {format: RM.LAYOUT_FORMAT, version: 1, charts, known: known ?? [], field, fixed: known === null, base, robotSize};
  }

  /** AdvantageScope's logType for a WPILOG type (the source list's type check). */
  function logTypeOf(type) {
    if (type === 'boolean') return 'Boolean';
    if (type === 'string') return 'String';
    if (type === 'struct:Pose2d') return 'Pose2d';
    if (type === 'struct:Pose2d[]') return 'Pose2d[]';
    return 'Number';
  }

  /** The Line Graph tab of a chart: the imported tab's sources kept, new channels added, removed ones gone. */
  function lineGraphTab(chart, old, typeOf) {
    const tab = old ? clone(old) : {type: TAB.lineGraph, title: chart.title, controller: {leftSources: [], rightSources: [],
      discreteSources: [], leftLockedRange: null, rightLockedRange: null, leftUnitConversion: {autoTarget: null, preset: null},
      rightUnitConversion: {autoTarget: null, preset: null}, leftFilter: 0, rightFilter: 0}, controllerUUID: chart.uuid,
      renderer: null, controlsHeight: 200};
    if (!old || (tab.title || 'Line Graph') !== chart.title) tab.title = chart.title;
    const c = tab.controller && typeof tab.controller === 'object' ? tab.controller : (tab.controller = {});
    for (const k of ['leftSources', 'rightSources', 'discreteSources']) if (!Array.isArray(c[k])) c[k] = [];
    const wanted = new Set(chart.channels), hidden = new Set(chart.hidden ?? []);
    const before = sourcesOf(old?.controller);
    let colors = sourcesOf(c).length;
    for (const k of ['leftSources', 'rightSources', 'discreteSources']) {
      c[k] = c[k].filter(s => !s || typeof s.logKey !== 'string' || wanted.has(s.logKey));
      for (const s of c[k]) {
        if (!s || typeof s.logKey !== 'string') continue;
        if (hidden.has(s.logKey)) s.visible = false;
        else if (before.filter(b => b.logKey === s.logKey).every(b => b.visible === false)) s.visible = true;
      }
    }
    const present = new Set(sourcesOf(c).map(s => s.logKey));
    for (const name of chart.channels) {
      if (present.has(name)) continue;
      const type = typeOf(name), color = GRAPH_COLORS[colors++ % GRAPH_COLORS.length];
      if (type === 'boolean' || type === 'string')
        c.discreteSources.push({type: 'stripes', logKey: name, logType: logTypeOf(type), visible: !hidden.has(name), options: {color}});
      else
        c.leftSources.push({type: 'stepped', logKey: name, logType: 'Number', visible: !hidden.has(name), options: {color, size: 'normal'}});
    }
    return tab;
  }

  /** The 2D Field tab: the pose and path sources set when the layout chose them, everything else kept. */
  function fieldTab(old, field, defaults) {
    const tab = old ? clone(old) : {type: TAB.field2d, title: '2D Field', controller: {sources: [], orientation: 0, size: 'large'},
      controllerUUID: uuid(), renderer: null, controlsHeight: 200};
    const c = tab.controller && typeof tab.controller === 'object' ? tab.controller : (tab.controller = {});
    if (!Array.isArray(c.sources)) c.sources = [];
    const put = (kind, key, logType, options) => {
      if (!key) return;
      const s = c.sources.find(x => x?.type === kind);
      if (s) { if (s.logKey !== key) { s.logKey = key; s.logType = logType; } }
      else c.sources.splice(kind === 'robot' ? 0 : c.sources.length, 0, {type: kind, logKey: key, logType, visible: true, options});
    };
    put('robot', field?.pose ?? (old ? null : defaults.pose), 'Pose2d', {bumpers: ''});
    put('trajectory', field?.path ?? (old ? null : defaults.path), 'Pose2d[]', {color: '#ff8c00', size: 'normal'});
    return tab;
  }

  function newFile() {
    return {hubs: [{x: 0, y: 0, width: 1400, height: 900, state: {sidebar: {width: 300, expanded: []},
      tabs: {selected: 1, tabs: [{type: TAB.documentation, title: '', controller: null, controllerUUID: uuid(),
        renderer: '#/', controlsHeight: 0}]}}}], satellites: [], version: AS_VERSION};
  }

  /**
   * The internal layout as an AdvantageScope layout file. `types`: name → WPILOG type of the channels on
   * screen (a Map or an object), for new sources; `defaults`: {pose, path} for a 2D Field tab the layout
   * does not have yet. Charts get a controllerUUID here if they have none (kept on the layout).
   */
  function toAdvantageScope(layout, types = {}, defaults = {}) {
    const typeOf = name => types instanceof Map ? types.get(name) : types[name];
    const file = layout.base && isAdvantageScope(layout.base) ? clone(layout.base) : newFile();
    if (!file.hubs.length) file.hubs.push(newFile().hubs[0]);
    const hub = file.hubs[0];
    hub.state = hub.state && typeof hub.state === 'object' ? hub.state : {sidebar: {width: 300, expanded: []}};
    hub.state.tabs = hub.state.tabs && typeof hub.state.tabs === 'object' ? hub.state.tabs : {selected: 0, tabs: []};
    const tabs = Array.isArray(hub.state.tabs.tabs) ? hub.state.tabs.tabs : [];
    const oldGraphs = new Map(tabs.filter(t => t?.type === TAB.lineGraph).map(t => [String(t.controllerUUID ?? ''), t]));
    for (const chart of layout.charts) if (!chart.uuid) chart.uuid = uuid();
    const graphTabs = layout.charts.map(chart => lineGraphTab(chart, oldGraphs.get(chart.uuid), typeOf));
    const extras = layout.charts.map((chart, i) => {
      const natural = [...new Set(sourcesOf(graphTabs[i].controller).map(s => s.logKey))];
      return [chart.uuid, natural.join('\n') === chart.channels.join('\n') ? {size: chart.size} : {size: chart.size, order: [...chart.channels]}];
    });
    const out = [];
    let next = 0, field = false;
    for (const tab of tabs) {
      if (tab?.type === TAB.lineGraph) {
        if (next < graphTabs.length) out.push(graphTabs[next++]);        // the charts fill the Line Graph places in order
      } else if (tab?.type === TAB.field2d && !field) {
        field = true;
        out.push(fieldTab(tab, layout.field, defaults));
      } else out.push(tab);
    }
    out.push(...graphTabs.slice(next));
    if (!field && (layout.field?.pose || defaults.pose)) out.push(fieldTab(null, layout.field, defaults));
    hub.state.tabs.tabs = out;
    const selected = Number(hub.state.tabs.selected);
    hub.state.tabs.selected = Number.isInteger(selected) && selected >= 0 && selected < out.length ? selected : Math.min(1, out.length - 1);
    if (!('version' in file)) file.version = AS_VERSION;
    file[EXTRA] = {version: 1, known: layout.fixed ? null : [...(layout.known ?? [])],
      charts: Object.fromEntries(extras),
      ...(layout.robotSize ? {robotSize: layout.robotSize} : {})};
    return file;
  }

  /** A file for the user to save: the file as 2-space JSON, like AdvantageScope writes it. */
  function layoutText(file) {
    return JSON.stringify(file, null, 2) + '\n';
  }

  const api = {fromAdvantageScope, toAdvantageScope, isAdvantageScope, layoutText, logTypeOf, uuid, TAB, EXTRA, AS_VERSION, GRAPH_COLORS};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AsLayout = api;
})(typeof self !== 'undefined' ? self : this);
