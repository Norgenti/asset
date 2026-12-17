'use strict';
// Reads the Matroska header + Cues with a few range requests:
// tracks (codec, language), duration and keyframe times (from Cues).

const ID = {
  EBML: 0x1A45DFA3, SEGMENT: 0x18538067, SEEKHEAD: 0x114D9B74, SEEK: 0x4DBB, SEEKID: 0x53AB, SEEKPOS: 0x53AC,
  INFO: 0x1549A966, TIMESCALE: 0x2AD7B1, DURATION: 0x4489, TRACKS: 0x1654AE6B, TRACKENTRY: 0xAE,
  TRACKNUMBER: 0xD7, TRACKTYPE: 0x83, CODECID: 0x86, LANGUAGE: 0x22B59C, LANGUAGEIETF: 0x22B59D, NAME: 0x536E,
  FLAGDEFAULT: 0x88, FLAGFORCED: 0x55AA, FLAGENABLED: 0xB9, AUDIO: 0xE1, CHANNELS: 0x9F, VIDEO: 0xE0,
  PIXELW: 0xB0, PIXELH: 0xBA, CUES: 0x1C53BB6B, CUEPOINT: 0xBB, CUETIME: 0xB3, CUETRACKPOS: 0xB7, CUETRACK: 0xF7,
  CLUSTER: 0x1F43B675,
};

function leesId(b, p) {
  if (p >= b.length) return null;
  const x = b[p];
  let len = x & 0x80 ? 1 : x & 0x40 ? 2 : x & 0x20 ? 3 : x & 0x10 ? 4 : 0;
  if (!len || p + len > b.length) return null;
  let id = 0; for (let i = 0; i < len; i++) id = id * 256 + b[p + i];
  return { id, len };
}
function leesGrootte(b, p) {
  if (p >= b.length) return null;
  const x = b[p];
  let len = 1, mask = 0x80;
  while (len <= 8 && !(x & mask)) { len++; mask >>= 1; }
  if (len > 8 || p + len > b.length) return null;
  let v = x & (mask - 1), alleEen = v === mask - 1;
  for (let i = 1; i < len; i++) { v = v * 256 + b[p + i]; if (b[p + i] !== 0xff) alleEen = false; }
  return { size: alleEen ? -1 : v, len };
}
// Iterate children in [start,end); yields {id, data, size, end, kop}
function* kinderen(b, start, end) {
  let p = start;
  while (p < end) {
    const i = leesId(b, p); if (!i) return;
    const s = leesGrootte(b, p + i.len); if (!s) return;
    const data = p + i.len + s.len;
    const size = s.size < 0 ? end - data : s.size;
    yield { id: i.id, data, size, end: data + size, kop: i.len + s.len, onbekend: s.size < 0 };
    if (s.size < 0) return;
    p = data + size;
  }
}
const uint = (b, p, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + b[p + i]; return v; };
const flt = (b, p, n) => n === 4 ? b.readFloatBE(p) : n === 8 ? b.readDoubleBE(p) : 0;
const str = (b, p, n) => b.toString('utf8', p, p + n).replace(/\0+$/, '');

function leesTracks(b, start, end) {
  const sporen = [];
  for (const e of kinderen(b, start, Math.min(end, b.length))) {
    if (e.id !== ID.TRACKENTRY || e.end > b.length) continue;
    const t = { nummer: 0, type: 0, codec: '', taal: 'eng', naam: '', standaard: true, geforceerd: false, kanalen: 0 };
    for (const c of kinderen(b, e.data, e.end)) {
      if (c.id === ID.TRACKNUMBER) t.nummer = uint(b, c.data, c.size);
      else if (c.id === ID.TRACKTYPE) t.type = uint(b, c.data, c.size);
      else if (c.id === ID.CODECID) t.codec = str(b, c.data, c.size);
      else if (c.id === ID.LANGUAGE) t.taal = str(b, c.data, c.size);
      else if (c.id === ID.LANGUAGEIETF) t.ietf = str(b, c.data, c.size);
      else if (c.id === ID.NAME) t.naam = str(b, c.data, c.size);
      else if (c.id === ID.FLAGDEFAULT) t.standaard = !!uint(b, c.data, c.size);
      else if (c.id === ID.FLAGFORCED) t.geforceerd = !!uint(b, c.data, c.size);
      else if (c.id === ID.AUDIO) { for (const a of kinderen(b, c.data, c.end)) if (a.id === ID.CHANNELS) t.kanalen = uint(b, a.data, a.size); }
      else if (c.id === ID.VIDEO) { for (const a of kinderen(b, c.data, c.end)) { if (a.id === ID.PIXELW) t.breed = uint(b, a.data, a.size); if (a.id === ID.PIXELH) t.hoog = uint(b, a.data, a.size); } }
    }
    sporen.push(t);
  }
  return sporen;
}

// lees(offset, length) -> Promise<Buffer>, totaal = file size (or 0)
async function leesMkv(lees, totaal) {
  const KOP = 256 * 1024;
  let b = await lees(0, KOP);
  let p = 0;
  const eb = leesId(b, 0);
  if (!eb || eb.id !== ID.EBML) throw new Error('geen matroska');
  const ebs = leesGrootte(b, eb.len);
  p = eb.len + ebs.len + ebs.size;
  const sg = leesId(b, p);
  if (!sg || sg.id !== ID.SEGMENT) throw new Error('geen segment');
  const sgs = leesGrootte(b, p + sg.len);
  const segStart = p + sg.len + sgs.len;
  const segEind = sgs.size < 0 ? (totaal || Infinity) : segStart + sgs.size;

  const plek = {}; // element id -> absolute position
  let info = null, sporen = null;
  const verwerkSeekHead = (buf, start, end, basis) => {
    for (const s of kinderen(buf, start, end)) {
      if (s.id !== ID.SEEK) continue;
      let sid = 0, pos = -1;
      for (const c of kinderen(buf, s.data, s.end)) {
        if (c.id === ID.SEEKID) sid = uint(buf, c.data, c.size);
        else if (c.id === ID.SEEKPOS) pos = uint(buf, c.data, c.size);
      }
      if (pos >= 0 && !(sid in plek)) plek[sid] = segStart + pos;
    }
  };
  // walk top-level children present in the first buffer
  for (const e of kinderen(b, segStart, Math.min(segEind, b.length))) {
    if (e.id === ID.CLUSTER) break;
    if (e.end > b.length) { plek[e.id] = plek[e.id] || (e.data - e.kop); continue; }
    if (e.id === ID.SEEKHEAD) verwerkSeekHead(b, e.data, e.end);
    else if (e.id === ID.INFO) info = { data: e.data, end: e.end, buf: b };
    else if (e.id === ID.TRACKS) sporen = leesTracks(b, e.data, e.end);
    else if (e.id === ID.CUES) plek[ID.CUES] = e.data - e.kop;
  }
  // a second SeekHead may be referenced
  if (plek[ID.SEEKHEAD] && plek[ID.SEEKHEAD] >= b.length) {
    const x = await leesElement(lees, plek[ID.SEEKHEAD]);
    if (x) verwerkSeekHead(x.buf, x.data, x.end);
  }
  if (!info && plek[ID.INFO] != null) { const x = await leesElement(lees, plek[ID.INFO]); if (x) info = x; }
  if (!sporen && plek[ID.TRACKS] != null) { const x = await leesElement(lees, plek[ID.TRACKS]); if (x) sporen = leesTracks(x.buf, x.data, x.end); }
  if (!sporen) throw new Error('geen sporen');

  let schaal = 1000000, duurEenheden = 0;
  if (info) for (const c of kinderen(info.buf, info.data, info.end)) {
    if (c.id === ID.TIMESCALE) schaal = uint(info.buf, c.data, c.size);
    else if (c.id === ID.DURATION) duurEenheden = flt(info.buf, c.data, c.size);
  }
  const duur = duurEenheden * schaal / 1e9;
  const video = sporen.find(s => s.type === 1);
  let sleutels = [];
  if (plek[ID.CUES] != null && video) {
    const x = plek[ID.CUES] + 64 <= b.length && false ? null : await leesElement(lees, plek[ID.CUES], 8 * 1024 * 1024);
    if (x) {
      const set = new Set();
      for (const cp of kinderen(x.buf, x.data, x.end)) {
        if (cp.id !== ID.CUEPOINT) continue;
        let tijd = -1, sporenHier = [];
        for (const c of kinderen(x.buf, cp.data, cp.end)) {
          if (c.id === ID.CUETIME) tijd = uint(x.buf, c.data, c.size);
          else if (c.id === ID.CUETRACKPOS) for (const t of kinderen(x.buf, c.data, c.end)) if (t.id === ID.CUETRACK) sporenHier.push(uint(x.buf, t.data, t.size));
        }
        if (tijd >= 0 && (sporenHier.includes(video.nummer) || !sporenHier.length)) set.add(tijd);
      }
      sleutels = [...set].sort((a, c) => a - c).map(t => t * schaal / 1e9);
    }
  }
  return { duur, sporen, sleutels };
}

async function leesElement(lees, pos, max = 16 * 1024 * 1024) {
  const kop = await lees(pos, 16);
  const i = leesId(kop, 0); if (!i) return null;
  const s = leesGrootte(kop, i.len); if (!s || s.size < 0 || s.size > max) return null;
  const buf = await lees(pos, i.len + s.len + s.size);
  return { buf, data: i.len + s.len, end: Math.min(buf.length, i.len + s.len + s.size) };
}

module.exports = { leesMkv };
