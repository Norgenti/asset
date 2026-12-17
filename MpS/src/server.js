'use strict';
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { config, controleer } = require('./config');
const token = require('./token');
const { teller, telUit, vanToken } = require('./teller');
const { bronUrl, startLokaal, stuurDoor } = require('./bron');
const { VodSessie, alleSessies } = require('./vod');
const { liveSessie } = require('./live');

const VERSIE = '1.0.0';
const vodSessies = new Map();

fs.rmSync(config.map, { recursive: true, force: true });
fs.mkdirSync(config.map, { recursive: true });
startLokaal();

function kop(extra = {}) {
  return Object.assign({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    'X-Content-Type-Options': 'nosniff',
  }, extra);
}
function stuur(res, status, body, type = 'text/plain; charset=utf-8', extra = {}, sig = null) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, kop(Object.assign({ 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store' }, extra)));
  res.end(buf);
  if (sig) telUit(buf.length, sig);
}
function json(res, status, obj, sig) { stuur(res, status, JSON.stringify(obj), 'application/json; charset=utf-8', {}, sig); }
function fout(res, status, tekst) { if (!res.headersSent) json(res, status, { fout: tekst }); else res.destroy(); }

function stuurBestand(req, res, pad, type, sig) {
  fs.stat(pad, (e, st) => {
    if (e) return fout(res, 404, 'niet gevonden');
    res.writeHead(200, kop({ 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'private, max-age=3600' }));
    if (req.method === 'HEAD') return res.end();
    const s = fs.createReadStream(pad);
    s.on('data', d => telUit(d.length, sig));
    s.on('error', () => res.destroy());
    s.pipe(res);
  });
}

function vodSessie(d) {
  const sleutel = [d.s, d.i, d.e, d.a || 'orig', d.ai == null ? '' : d.ai].join('-');
  let s = vodSessies.get(sleutel);
  if (!s) {
    s = new VodSessie({ sleutel, url: bronUrl(d.s, d.i, d.e), ext: d.e, audioVoorkeur: d.a, audioIndex: d.ai == null ? null : Number(d.ai) });
    vodSessies.set(sleutel, s);
  }
  return s;
}

async function verwerk(req, res) {
  if (req.method === 'OPTIONS') { res.writeHead(204, kop({ 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Max-Age': '86400' })); return res.end(); }
  if (req.method !== 'GET' && req.method !== 'HEAD') return fout(res, 405, 'alleen GET');
  const u = new URL(req.url, 'http://x');
  const delen = u.pathname.split('/').filter(Boolean);

  if (u.pathname === '/' || u.pathname === '/gezond') return stuur(res, 200, 'ok');

  const mist = controleer();
  if (mist.length) return fout(res, 503, 'Server mist instellingen: ' + mist.join(', '));

  if (delen[0] === 'status' && delen[1]) {
    const d = token.lees(delen[1], config.sleutel);
    if (!d || d.s !== 'status') return fout(res, 403, 'ongeldige sleutel');
    return json(res, 200, { versie: VERSIE, boot: teller.boot, sinds: teller.sinds, uit: teller.uit, in: teller.in, actief: [...alleSessies].filter(s => s.run).length });
  }

  if (delen[0] !== 's' || !delen[1] || !delen[2]) return fout(res, 404, 'niet gevonden');
  const d = token.lees(delen[1], config.sleutel);
  if (!d) return fout(res, 403, 'Link verlopen of ongeldig');
  const sig = crypto.createHash('sha1').update(delen[1]).digest('hex').slice(0, 16);
  if (typeof d.r === 'number' && vanToken(sig) >= d.r) return fout(res, 403, 'tegoed');
  const naam = delen[2];

  // ---- live ----
  if (d.s === 'live') {
    const s = liveSessie('live-' + d.i, bronUrl('live', d.i, d.e || 'ts'));
    if (naam === 'info') return json(res, 200, { soort: 'live' }, sig);
    if (naam === 'live.m3u8') {
      const tekst = await s.playlist();
      return stuur(res, 200, tekst, 'application/vnd.apple.mpegurl', {}, sig);
    }
    const pad = s.segmentPad(naam);
    if (!pad) return fout(res, 404, 'segment weg');
    return stuurBestand(req, res, pad, 'video/mp2t', sig);
  }

  // ---- films / series ----
  if (d.s !== 'film' && d.s !== 'serie') return fout(res, 400, 'onbekende soort');
  const s = vodSessie(d);
  await s.bereid();
  if (naam === 'info') return json(res, 200, s.info(), sig);
  if (s.soort === 'extern') return fout(res, 415, s.reden || 'alleen extern');

  if (s.soort === 'mp4') {
    if (naam !== 'bestand.mp4') return fout(res, 404, 'niet gevonden');
    s.aanraak();
    return stuurDoor(req, res, s.url, { label: 'mp4', type: 'video/mp4', telUit: n => telUit(n, sig) });
  }

  let m;
  if (naam === 'master.m3u8') {
    const t = Math.max(0, Number(u.searchParams.get('t')) || 0);
    const tekst = await s.master(t, u.searchParams.get('o') || d.o || 'uit');
    return stuur(res, 200, tekst, 'application/vnd.apple.mpegurl', {}, sig);
  }
  if (naam === 'video.m3u8') return stuur(res, 200, s.mediaPlaylist(), 'application/vnd.apple.mpegurl', {}, sig);
  if (naam === 'init.mp4') { const b = await s.init(); return stuur(res, 200, b, 'video/mp4', { 'Cache-Control': 'private, max-age=3600' }, sig); }
  if ((m = /^(\d{1,6})\.m4s$/.exec(naam))) {
    const seg = await s.segment(Number(m[1]));
    return stuurBestand(req, res, seg.pad, 'video/iso.segment', sig);
  }
  if ((m = /^ond(\d)\.m3u8$/.exec(naam))) {
    if (!s.ondertitels[Number(m[1])]) return fout(res, 404, 'niet gevonden');
    return stuur(res, 200, s.ondPlaylist(Number(m[1])), 'application/vnd.apple.mpegurl', {}, sig);
  }
  if ((m = /^ond(\d)_(\d{1,6})\.vtt$/.exec(naam))) {
    const tekst = await s.ondSegment(Number(m[1]), Number(m[2]));
    return stuur(res, 200, tekst, 'text/vtt; charset=utf-8', {}, sig);
  }
  return fout(res, 404, 'niet gevonden');
}

const server = http.createServer((req, res) => {
  verwerk(req, res).catch(e => {
    const status = e.status || (/bron gaf 404/.test(e.message) ? 404 : 502);
    if (!/verdrongen|gestopt/.test(e.message)) console.error(new Date().toISOString(), req.url.split('/').slice(0, 2).join('/'), e.message);
    fout(res, status, status === 404 ? 'Niet gevonden bij je provider' : 'Afspelen lukte niet: ' + e.message.slice(0, 200));
  });
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;
server.listen(config.poort, () => {
  const mist = controleer();
  console.log(`IPTV-server ${VERSIE} op poort ${config.poort}` + (mist.length ? ` — mist: ${mist.join(', ')}` : ''));
});

// close idle sessions
setInterval(() => {
  for (const [k, s] of vodSessies) {
    const stil = Date.now() - s.aangeraakt;
    if (stil > 15 * 60e3) { s.sluit(); vodSessies.delete(k); }
    else if (stil > 3 * 60e3 && s.run) s.stopRun();
  }
}, 30000).unref();

process.on('SIGTERM', () => { for (const s of vodSessies.values()) s.sluit(); process.exit(0); });
