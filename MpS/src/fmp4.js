'use strict';
// Minimal fragmented-MP4 reader: splits a byte stream into init (ftyp+moov)
// and fragments (moof+mdat), and reads per-track timing from moof.

function boxes(buf, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let hdr = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(p + 8)); hdr = 16; }
    else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) break;
    out.push({ type, start: p, end: p + size, data: p + hdr });
    p += size;
  }
  return out;
}
function kind(buf, b, type) { return boxes(buf, b.data, b.end).find(x => x.type === type); }
function kinder(buf, b, type) { return boxes(buf, b.data, b.end).filter(x => x.type === type); }

// Track info from moov: id -> {timescale, handler, codec, codecString}
function leesMoov(buf) {
  const top = boxes(buf, 0, buf.length);
  const moov = top.find(b => b.type === 'moov');
  if (!moov) return null;
  const sporen = {};
  for (const trak of kinder(buf, moov, 'trak')) {
    const tkhd = kind(buf, trak, 'tkhd');
    const v = buf[tkhd.data];
    const id = buf.readUInt32BE(tkhd.data + (v === 1 ? 20 : 12));
    const mdia = kind(buf, trak, 'mdia');
    const mdhd = kind(buf, mdia, 'mdhd');
    const mv = buf[mdhd.data];
    const timescale = buf.readUInt32BE(mdhd.data + (mv === 1 ? 20 : 12));
    const hdlr = kind(buf, mdia, 'hdlr');
    const handler = buf.toString('latin1', hdlr.data + 8, hdlr.data + 12);
    const stbl = kind(buf, kind(buf, mdia, 'minf'), 'stbl');
    const stsd = kind(buf, stbl, 'stsd');
    const entry = boxes(buf, stsd.data + 8, stsd.end)[0];
    sporen[id] = { id, timescale, handler, codec: entry ? entry.type : '', codecString: entry ? codecString(buf, entry) : '' };
  }
  return sporen;
}

function hex2(n) { return n.toString(16).padStart(2, '0').toUpperCase(); }
function codecString(buf, e) {
  try {
    if (e.type === 'avc1' || e.type === 'avc3') {
      const kids = boxes(buf, e.data + 78, e.end);
      const c = kids.find(k => k.type === 'avcC');
      if (!c) return e.type;
      return e.type + '.' + hex2(buf[c.data + 1]) + hex2(buf[c.data + 2]) + hex2(buf[c.data + 3]);
    }
    if (e.type === 'hvc1' || e.type === 'hev1') {
      const kids = boxes(buf, e.data + 78, e.end);
      const c = kids.find(k => k.type === 'hvcC');
      if (!c) return e.type;
      const d = c.data;
      const b1 = buf[d + 1];
      const space = ['', 'A', 'B', 'C'][b1 >> 6];
      const tier = (b1 >> 5) & 1 ? 'H' : 'L';
      const prof = b1 & 0x1f;
      let compat = buf.readUInt32BE(d + 2);
      let rev = 0; for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; }
      const cons = [];
      for (let i = 0; i < 6; i++) cons.push(buf[d + 6 + i]);
      while (cons.length && cons[cons.length - 1] === 0) cons.pop();
      const level = buf[d + 12];
      let s = e.type + '.' + space + prof + '.' + (rev >>> 0).toString(16).toUpperCase() + '.' + tier + level;
      for (const c2 of cons) s += '.' + c2.toString(16).toUpperCase();
      return s;
    }
    if (e.type === 'mp4a') {
      // esds -> DecoderConfigDescriptor objectTypeIndication + AudioSpecificConfig
      const kids = boxes(buf, e.data + 28, e.end);
      const es = kids.find(k => k.type === 'esds');
      if (!es) return 'mp4a.40.2';
      let p = es.data + 4;
      const lees = () => { let len = 0, b; do { b = buf[p++]; len = (len << 7) | (b & 0x7f); } while (b & 0x80); return len; };
      if (buf[p++] !== 3) return 'mp4a.40.2';
      lees(); p += 2; const fl = buf[p++];
      if (fl & 0x80) p += 2; if (fl & 0x40) p += 1 + buf[p]; if (fl & 0x20) p += 2;
      if (buf[p++] !== 4) return 'mp4a.40.2';
      lees(); const oti = buf[p]; p += 13;
      if (oti !== 0x40) return 'mp4a.' + oti.toString(16);
      if (buf[p++] !== 5) return 'mp4a.40.2';
      lees(); let aot = buf[p] >> 3;
      if (aot === 31) aot = 32 + (((buf[p] & 7) << 3) | (buf[p + 1] >> 5));
      return 'mp4a.40.' + aot;
    }
    if (e.type === 'ac-3' || e.type === 'ec-3' || e.type === 'Opus' || e.type === 'fLaC') return e.type === 'Opus' ? 'opus' : e.type === 'fLaC' ? 'flac' : e.type;
    if (e.type === 'av01') return 'av01';
  } catch (_) {}
  return e.type;
}

// Read timing of one moof: per track {tfdt, cts0, samples, duur}
function leesMoof(buf, moof, standaardDuur) {
  const res = {};
  for (const traf of kinder(buf, moof, 'traf')) {
    const tfhd = kind(buf, traf, 'tfhd');
    const tf = buf.readUInt32BE(tfhd.data) & 0xffffff;
    const id = buf.readUInt32BE(tfhd.data + 4);
    let q = tfhd.data + 8;
    if (tf & 1) q += 8; if (tf & 2) q += 4;
    let defDuur = (standaardDuur && standaardDuur[id]) || 0;
    if (tf & 8) defDuur = buf.readUInt32BE(q);
    const tfdt = kind(buf, traf, 'tfdt');
    let base = 0;
    if (tfdt) base = buf[tfdt.data] === 1 ? Number(buf.readBigInt64BE(tfdt.data + 4)) : buf.readUInt32BE(tfdt.data + 4);
    let cts0 = 0, samples = 0, duur = 0;
    for (const trun of kinder(buf, traf, 'trun')) {
      const v = buf[trun.data];
      const f = buf.readUInt32BE(trun.data) & 0xffffff;
      const n = buf.readUInt32BE(trun.data + 4);
      let p = trun.data + 8;
      if (f & 1) p += 4; if (f & 4) p += 4;
      for (let i = 0; i < n; i++) {
        let d = defDuur;
        if (f & 0x100) { d = buf.readUInt32BE(p); p += 4; }
        if (f & 0x200) p += 4;
        if (f & 0x400) p += 4;
        if (f & 0x800) { const c = v === 1 ? buf.readInt32BE(p) : buf.readUInt32BE(p); p += 4; if (samples === 0) cts0 = c; }
        duur += d; samples++;
      }
    }
    res[id] = { tfdt: base, cts0, samples, duur };
  }
  return res;
}

// Default sample durations from moov/mvex/trex
function trexDuur(buf) {
  const moov = boxes(buf, 0, buf.length).find(b => b.type === 'moov');
  const uit = {};
  if (!moov) return uit;
  const mvex = kind(buf, moov, 'mvex');
  if (!mvex) return uit;
  for (const t of kinder(buf, mvex, 'trex')) uit[buf.readUInt32BE(t.data + 4)] = buf.readUInt32BE(t.data + 12);
  return uit;
}

// Streaming splitter: push chunks, receives callbacks onInit(buf), onFragment(buf, timing)
class Splitser {
  constructor(onInit, onFragment) {
    this.onInit = onInit; this.onFragment = onFragment;
    this.rest = Buffer.alloc(0); this.init = []; this.initKlaar = false; this.moof = null; this.trex = {};
  }
  push(chunk) {
    this.rest = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    let p = 0;
    while (this.rest.length - p >= 8) {
      let size = this.rest.readUInt32BE(p);
      let hdr = 8;
      if (size === 1) { if (this.rest.length - p < 16) break; size = Number(this.rest.readBigUInt64BE(p + 8)); hdr = 16; }
      if (size < hdr) throw new Error('ongeldige mp4-box');
      if (this.rest.length - p < size) break;
      const type = this.rest.toString('latin1', p + 4, p + 8);
      const box = this.rest.subarray(p, p + size);
      p += size;
      if (!this.initKlaar) {
        if (type === 'moof') {
          this.initKlaar = true;
          const init = Buffer.concat(this.init);
          this.trex = trexDuur(init);
          this.onInit(init);
        } else { this.init.push(Buffer.from(box)); continue; }
      }
      if (type === 'moof') this.moof = Buffer.from(box);
      else if (type === 'mdat' && this.moof) {
        const timing = leesMoof(this.moof, { type: 'moof', start: 0, end: this.moof.length, data: 8 }, this.trex);
        this.onFragment(Buffer.concat([this.moof, box]), timing);
        this.moof = null;
      }
    }
    this.rest = p ? Buffer.from(this.rest.subarray(p)) : this.rest;
  }
}

module.exports = { boxes, leesMoov, leesMoof, Splitser, codecString };

// Add `delta[trackId]` (in track timescale units) to every tfdt in a moof+mdat buffer (in place).
function verschuif(buf, delta) {
  const top = boxes(buf, 0, buf.length);
  for (const moof of top.filter(b => b.type === 'moof')) {
    for (const traf of kinder(buf, moof, 'traf')) {
      const tfhd = kind(buf, traf, 'tfhd');
      const id = buf.readUInt32BE(tfhd.data + 4);
      const d = delta[id] || 0;
      const tfdt = kind(buf, traf, 'tfdt');
      if (!tfdt) continue;
      if (buf[tfdt.data] === 1) {
        let v = Number(buf.readBigInt64BE(tfdt.data + 4)) + d;
        if (v < 0) v = 0;
        buf.writeBigUInt64BE(BigInt(v), tfdt.data + 4);
      } else {
        const v = buf.readUInt32BE(tfdt.data + 4) + d;
        if (v > 0xffffffff) throw new Error('tfdt te groot');
        buf.writeUInt32BE(v, tfdt.data + 4);
      }
    }
  }
}
module.exports.verschuif = verschuif;
