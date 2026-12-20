'use strict';
// Test-only WPILOG writer (wpiutil datalog.adoc 1.0), the inverse of web/wpilog.js. Minimal-length
// integers like diaglib's WpiLogWriter, so its output can be compared byte for byte where useful.
const encoder = new TextEncoder();

function uintBytes(value) {
  const out = [];
  let v = BigInt(value);
  do { out.push(Number(v & 0xffn)); v >>= 8n; } while (v > 0n);
  return out;
}

class WpiLogWriter {
  constructor(extraHeader = '') {
    const extra = encoder.encode(extraHeader);
    this.chunks = [];
    const head = new Uint8Array(12 + extra.length);
    head.set(encoder.encode('WPILOG'), 0);
    new DataView(head.buffer).setUint16(6, 0x0100, true);
    new DataView(head.buffer).setUint32(8, extra.length, true);
    head.set(extra, 12);
    this.chunks.push(head);
    this.nextId = 1;
  }

  record(id, timeUs, payload) {
    const idB = uintBytes(id), sizeB = uintBytes(payload.length), timeB = uintBytes(Math.round(timeUs));
    if (idB.length > 4 || sizeB.length > 4 || timeB.length > 8) throw Error('field too long');
    const bits = (idB.length - 1) | ((sizeB.length - 1) << 2) | ((timeB.length - 1) << 4);
    this.chunks.push(Uint8Array.of(bits, ...idB, ...sizeB, ...timeB), payload);
  }

  static strings(...parts) {
    const encoded = parts.map(p => encoder.encode(p));
    const out = new Uint8Array(encoded.reduce((n, e) => n + 4 + e.length, 0));
    const view = new DataView(out.buffer);
    let at = 0;
    for (const e of encoded) { view.setUint32(at, e.length, true); out.set(e, at + 4); at += 4 + e.length; }
    return out;
  }

  start(name, type, metadata = '', timeUs = 0) {
    const id = this.nextId++;
    const body = WpiLogWriter.strings(name, type, metadata);
    const payload = new Uint8Array(5 + body.length);
    payload[0] = 0;
    new DataView(payload.buffer).setUint32(1, id, true);
    payload.set(body, 5);
    this.record(0, timeUs, payload);
    return id;
  }

  finish(id, timeUs) {
    const payload = new Uint8Array(5);
    payload[0] = 1;
    new DataView(payload.buffer).setUint32(1, id, true);
    this.record(0, timeUs, payload);
  }

  setMetadata(id, metadata, timeUs) {
    const body = WpiLogWriter.strings(metadata);
    const payload = new Uint8Array(5 + body.length);
    payload[0] = 2;
    new DataView(payload.buffer).setUint32(1, id, true);
    payload.set(body, 5);
    this.record(0, timeUs, payload);
  }

  boolean(id, v, t) { this.record(id, t, Uint8Array.of(v ? 1 : 0)); }
  int64(id, v, t) { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(v), true); this.record(id, t, b); }
  float(id, v, t) { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); this.record(id, t, b); }
  double(id, v, t) { this.doubles(id, [v], t); }
  doubles(id, values, t) {
    const b = new Uint8Array(8 * values.length), view = new DataView(b.buffer);
    values.forEach((v, i) => view.setFloat64(8 * i, v, true));
    this.record(id, t, b);
  }
  string(id, s, t) { this.record(id, t, encoder.encode(s)); }
  pose(id, x, y, heading, t) { this.doubles(id, [x, y, heading], t); }

  /** Declares a struct schema ("/.schema/struct:Name", type structschema) and writes its text. */
  schema(name, text, t) {
    const id = this.start('/.schema/struct:' + name, 'structschema', '', t);
    this.string(id, text, t);
    return id;
  }

  poseSchemas(t) {
    this.schema('Translation2d', 'double x;double y', t);
    this.schema('Rotation2d', 'double value', t);
    this.schema('Pose2d', 'Translation2d translation;Rotation2d rotation', t);
  }

  bytes() {
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of this.chunks) { out.set(c, at); at += c.length; }
    return out;
  }
}

module.exports = {WpiLogWriter};
