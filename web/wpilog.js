'use strict';
// WPILOG reader (WPILib wpiutil datalog.adoc, version 1.0), the format diaglib's MatchLog and
// AdvantageScope use. No dependencies: works in the app (window.WpiLog) and in Node (require).
//
//   const log = WpiLog.parse(arrayBuffer);
//   log.info                       // run information (the header JSON), or null
//   log.channel('/Shot/RpmTarget') // {name, type, unit, times: [s], values: [...]}
//
// Times are seconds from the log's zero (diaglib: when the log was opened at INIT).
(function (root) {
  const MAGIC = 'WPILOG';
  const decoder = new TextDecoder('utf-8');
  const text = bytes => decoder.decode(bytes);
  const SCHEMA_PREFIX = '/.schema/struct:';

  function json(s) {
    if (!s) return null;
    try { return JSON.parse(s); } catch { return null; }
  }

  // Unsigned little-endian integer of 1..8 bytes (exact up to 2^53).
  function uint(view, at, length) {
    let value = 0, scale = 1;
    for (let i = 0; i < length; i++, scale *= 256) value += view.getUint8(at + i) * scale;
    return value;
  }

  // int64: a Number when it is exact, else a BigInt (Long.MAX_VALUE does not fit a double).
  function int64(view, at) {
    const big = view.getBigInt64(at, true);
    return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
  }

  // ---- Structs (WPILib struct serialization: "type name;type name[N];...") ----
  const PRIMITIVES = {
    bool: [1, (v, a) => v.getUint8(a) !== 0], char: [1, (v, a) => String.fromCharCode(v.getUint8(a))],
    int8: [1, (v, a) => v.getInt8(a)], uint8: [1, (v, a) => v.getUint8(a)],
    int16: [2, (v, a) => v.getInt16(a, true)], uint16: [2, (v, a) => v.getUint16(a, true)],
    int32: [4, (v, a) => v.getInt32(a, true)], uint32: [4, (v, a) => v.getUint32(a, true)],
    int64: [8, (v, a) => int64(v, a)], uint64: [8, (v, a) => uint(v, a, 8)],
    float: [4, (v, a) => v.getFloat32(a, true)], float32: [4, (v, a) => v.getFloat32(a, true)],
    double: [8, (v, a) => v.getFloat64(a, true)], float64: [8, (v, a) => v.getFloat64(a, true)],
  };

  function parseSchema(schema) {
    const members = [];
    for (let decl of schema.split(';')) {
      decl = decl.trim();
      if (!decl) continue;
      const m = decl.match(/^(?:enum\s*\{[^}]*\}\s*)?(\w+)\s+(\w+)\s*(?::\s*\d+)?\s*(?:\[\s*(\d+)\s*\])?$/);
      if (!m) return null;
      members.push({type: m[1], name: m[2], count: m[3] === undefined ? null : Number(m[3])});
    }
    return members;
  }

  // Returns {size, read(view, at)} for struct `name`, or null when a schema is missing or unsupported.
  function structCodec(name, schemas, cache, seen = new Set()) {
    if (cache.has(name)) return cache.get(name);
    if (!schemas.has(name) || seen.has(name)) return null;
    seen.add(name);
    const members = parseSchema(schemas.get(name));
    if (!members) return null;
    let size = 0;
    const parts = [];
    for (const m of members) {
      const p = PRIMITIVES[m.type];
      const inner = p ? {size: p[0], read: p[1]} : structCodec(m.type, schemas, cache, seen);
      if (!inner) return null;
      parts.push({name: m.name, count: m.count, inner, offset: size});
      size += inner.size * (m.count ?? 1);
    }
    const codec = {
      size,
      read(view, at) {
        const out = {};
        for (const {name, count, inner, offset} of parts) {
          if (count === null) out[name] = inner.read(view, at + offset);
          else out[name] = Array.from({length: count}, (_, i) => inner.read(view, at + offset + i * inner.size));
        }
        return out;
      },
    };
    cache.set(name, codec);
    return codec;
  }

  // Pose2d is read straight into {x, y, heading} (meters, meters, radians).
  const POSE = {size: 24, read: (v, a) => ({x: v.getFloat64(a, true), y: v.getFloat64(a + 8, true), heading: v.getFloat64(a + 16, true)})};

  function decoderFor(type, schemas, cache) {
    switch (type) {
      case 'boolean': return (v, a, n) => n >= 1 ? v.getUint8(a) !== 0 : undefined;
      case 'int64': return (v, a, n) => n >= 8 ? int64(v, a) : undefined;
      case 'float': return (v, a, n) => n >= 4 ? v.getFloat32(a, true) : undefined;
      case 'double': return (v, a, n) => n >= 8 ? v.getFloat64(a, true) : undefined;
      case 'string': case 'json': case 'structschema':
        return (v, a, n) => text(new Uint8Array(v.buffer, v.byteOffset + a, n));
      case 'boolean[]': return (v, a, n) => Array.from({length: n}, (_, i) => v.getUint8(a + i) !== 0);
      case 'int64[]': return (v, a, n) => Array.from({length: Math.floor(n / 8)}, (_, i) => int64(v, a + 8 * i));
      case 'float[]': return (v, a, n) => Array.from({length: Math.floor(n / 4)}, (_, i) => v.getFloat32(a + 4 * i, true));
      case 'double[]': return (v, a, n) => Array.from({length: Math.floor(n / 8)}, (_, i) => v.getFloat64(a + 8 * i, true));
      case 'string[]': return (v, a, n) => {
        if (n < 4) return undefined;
        const count = v.getUint32(a, true), out = [];
        let at = a + 4;
        for (let i = 0; i < count; i++) {
          if (at + 4 > a + n) return undefined;
          const len = v.getUint32(at, true);
          if (at + 4 + len > a + n) return undefined;
          out.push(text(new Uint8Array(v.buffer, v.byteOffset + at + 4, len)));
          at += 4 + len;
        }
        return out;
      };
    }
    const struct = type.match(/^struct:(\w+)(\[\])?$/);
    if (struct) {
      const codec = struct[1] === 'Pose2d' ? POSE : structCodec(struct[1], schemas, cache);
      if (codec && !struct[2]) return (v, a, n) => n >= codec.size ? codec.read(v, a) : undefined;
      if (codec) return (v, a, n) => Array.from({length: Math.floor(n / codec.size)}, (_, i) => codec.read(v, a + i * codec.size));
    }
    return (v, a, n) => new Uint8Array(v.buffer.slice(v.byteOffset + a, v.byteOffset + a + n));   // raw, or unknown
  }

  class Channel {
    constructor(id, name, type, metadata, start) {
      this.id = id;
      this.name = name;
      this.type = type;
      this.metadata = metadata;               // metadata text as written
      this.meta = json(metadata) ?? {};       // parsed (diaglib: {"unit":"deg","policy":"every loop"})
      this.unit = typeof this.meta.unit === 'string' ? this.meta.unit : '';
      this.start = start;                     // seconds
      this.finish = null;                     // seconds, when the entry was finished
      this.times = [];                        // seconds, one per value
      this.values = [];
    }
    get group() { return groupOf(this.name); }
    /** Index of the last value at or before `t` (seconds), or -1. */
    indexAt(t) {
      let lo = 0, hi = this.times.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.times[mid] <= t) lo = mid + 1; else hi = mid;
      }
      return lo - 1;
    }
    /** The latest value at or before `t`, or undefined. */
    valueAt(t) {
      const i = this.indexAt(t);
      return i < 0 ? undefined : this.values[i];
    }
    get last() { return this.values.at(-1); }
  }

  /** "/Shot/RpmTarget" → "Shot"; "/Events" → "Events"; "NoSlash" → "NoSlash". */
  function groupOf(name) {
    const parts = name.split('/').filter(Boolean);
    return parts[0] ?? name;
  }

  /**
   * Reads a WPILOG. Accepts an ArrayBuffer, a typed array or a DataView. Throws on a file that is not a
   * WPILOG; a file cut off part-way (power cut) reads up to its last whole record and sets `truncated`.
   */
  function parse(input) {
    const view = input instanceof DataView ? input
      : ArrayBuffer.isView(input) ? new DataView(input.buffer, input.byteOffset, input.byteLength)
      : new DataView(input);
    const size = view.byteLength;
    if (size < 12 || text(new Uint8Array(view.buffer, view.byteOffset, 6)) !== MAGIC)
      throw Error('Not a WPILOG file (expected the "WPILOG" header)');
    const version = view.getUint16(6, true);
    if (version >> 8 !== 1) throw Error('Unsupported WPILOG version ' + (version >> 8) + '.' + (version & 255));
    const extraLength = view.getUint32(8, true);
    if (12 + extraLength > size) throw Error('WPILOG header is cut off');
    const header = text(new Uint8Array(view.buffer, view.byteOffset + 12, extraLength));

    const byId = new Map(), channels = new Map(), schemas = new Map(), structs = new Map();
    const decoders = new Map();
    let at = 12 + extraLength, truncated = false, records = 0, skipped = 0;
    let first = Infinity, last = -Infinity;

    while (at < size) {
      const bits = view.getUint8(at);
      const idLength = (bits & 3) + 1, sizeLength = ((bits >> 2) & 3) + 1, timeLength = ((bits >> 4) & 7) + 1;
      const headerLength = 1 + idLength + sizeLength + timeLength;
      if (at + headerLength > size) { truncated = true; break; }
      const id = uint(view, at + 1, idLength);
      const length = uint(view, at + 1 + idLength, sizeLength);
      const time = uint(view, at + 1 + idLength + sizeLength, timeLength) / 1e6;
      const payload = at + headerLength;
      if (payload + length > size) { truncated = true; break; }
      at = payload + length;
      records++;

      if (id === 0) {
        if (length < 5) { skipped++; continue; }
        const kind = view.getUint8(payload), target = view.getUint32(payload + 1, true);
        if (kind === 0) {
          let p = payload + 5;
          const strings = [];
          for (let k = 0; k < 3; k++) {
            if (p + 4 > at) break;
            const n = view.getUint32(p, true);
            if (p + 4 + n > at) break;
            strings.push(text(new Uint8Array(view.buffer, view.byteOffset + p + 4, n)));
            p += 4 + n;
          }
          if (strings.length !== 3) { skipped++; continue; }
          const [name, type, metadata] = strings;
          // A name started twice keeps one channel (WPILib allows re-starting a name after a finish).
          let channel = channels.get(name);
          if (!channel || channel.type !== type) {
            channel = new Channel(target, name, type, metadata, time);
            channels.set(name, channel);
          } else {
            channel.id = target;
            channel.finish = null;
          }
          byId.set(target, channel);
          decoders.delete(target);
        } else if (kind === 1) {
          const channel = byId.get(target);
          if (channel) channel.finish = time;
          byId.delete(target);
        } else if (kind === 2) {
          const channel = byId.get(target);
          if (channel && length >= 9) {
            const n = view.getUint32(payload + 5, true);
            if (payload + 9 + n <= at) {
              channel.metadata = text(new Uint8Array(view.buffer, view.byteOffset + payload + 9, n));
              channel.meta = json(channel.metadata) ?? {};
              channel.unit = typeof channel.meta.unit === 'string' ? channel.meta.unit : '';
            }
          }
        } else skipped++;
        continue;
      }

      const channel = byId.get(id);
      if (!channel) { skipped++; continue; }
      let read = decoders.get(id);
      if (!read) {
        read = decoderFor(channel.type, schemas, structs);
        decoders.set(id, read);     // cleared when a new struct schema arrives
      }
      const value = read(view, payload, length);
      if (value === undefined) { skipped++; continue; }
      channel.times.push(time);
      channel.values.push(value);
      if (time < first) first = time;
      if (time > last) last = time;
      if (channel.type === 'structschema' && channel.name.startsWith(SCHEMA_PREFIX)) {
        schemas.set(channel.name.slice(SCHEMA_PREFIX.length), value);
        structs.clear();
        decoders.clear();
      }
    }

    const metadata = {};
    for (const [name, channel] of channels)
      if (name.startsWith('/Metadata/') && channel.values.length) metadata[name.slice(10)] = channel.last;
    return {
      version, header, info: json(header), truncated, records, skipped,
      bytes: size, bytesRead: at,     // with `truncated`, where the cut-off record starts
      start: Number.isFinite(first) ? first : 0, end: Number.isFinite(last) ? last : 0,
      channels, schemas, metadata,
      channel: name => channels.get(name),
    };
  }

  const api = {parse, groupOf, parseSchema};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WpiLog = api;
})(typeof self !== 'undefined' ? self : this);
