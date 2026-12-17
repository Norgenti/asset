'use strict';
// Everything that talks to the IPTV provider goes through here.
// - At most `maxVerbindingen` open connections (provider allows 1); a new one
//   closes the oldest (newest wins).
// - A local proxy on 127.0.0.1 so ffmpeg never sees the credentials and
//   broken connections are resumed with a Range request.
const http = require('http');
const crypto = require('crypto');
const { Readable } = require('stream');
const { config } = require('./config');
const { telIn } = require('./teller');

const SOORT = { film: 'movie', serie: 'series', live: 'live' };

function bronUrl(soort, id, ext) {
  const s = SOORT[soort];
  if (!s) throw new Error('onbekende soort');
  if (!/^\d{1,12}$/.test(String(id))) throw new Error('ongeldige id');
  if (!/^[a-z0-9]{1,5}$/i.test(String(ext))) throw new Error('ongeldige extensie');
  return `${config.bron}/${s}/${encodeURIComponent(config.gebruiker)}/${encodeURIComponent(config.wachtwoord)}/${id}.${ext}`;
}

// ---- connection gate ----
const actief = []; // {controller, label}
function verkrijg(label) {
  const controller = new AbortController();
  const plek = { controller, label };
  while (actief.length >= config.maxVerbindingen) {
    const oud = actief.shift();
    oud.controller.abort(new Error('verdrongen'));
  }
  actief.push(plek);
  const vrij = () => { const i = actief.indexOf(plek); if (i >= 0) actief.splice(i, 1); };
  controller.signal.addEventListener('abort', vrij, { once: true });
  return { signal: controller.signal, vrij, stop: () => controller.abort(new Error('gestopt')) };
}

const wacht = ms => new Promise(r => setTimeout(r, ms));

async function haal(url, { range, signal, label } = {}) {
  const headers = { 'User-Agent': 'VLC/3.0.21 LibVLC/3.0.21', 'Accept': '*/*' };
  if (range) headers.Range = range;
  const res = await fetch(url, { headers, signal, redirect: 'follow' });
  return res;
}

// Read a byte range into a Buffer (for header parsing). Retries twice.
async function leesBereik(url, start, lengte) {
  let fout;
  for (let poging = 0; poging < 3; poging++) {
    const g = verkrijg('lees');
    try {
      const res = await haal(url, { range: `bytes=${start}-${start + lengte - 1}`, signal: g.signal });
      if (res.status === 416) { g.vrij(); return { buf: Buffer.alloc(0), totaal: 0 }; }
      if (res.status !== 206 && res.status !== 200) throw Object.assign(new Error('bron gaf ' + res.status), { status: res.status });
      const totaal = totaalUit(res) || 0;
      // read only what we need (a 200 response would be the whole file)
      const delen = []; let n = 0;
      const reader = res.body.getReader();
      while (n < lengte) {
        const { done, value } = await reader.read();
        if (done) break;
        delen.push(Buffer.from(value)); n += value.length;
      }
      try { await reader.cancel(); } catch (_) {}
      g.stop();
      telIn(n);
      let buf = Buffer.concat(delen);
      if (res.status === 200 && start > 0) buf = buf.subarray(start); // server ignored Range
      return { buf: buf.subarray(0, lengte), totaal };
    } catch (e) {
      g.vrij(); fout = e;
      if (e.status && e.status < 500 && e.status !== 429) break;
      await wacht(400 * (poging + 1));
    }
  }
  throw fout;
}

function totaalUit(res) {
  const cr = res.headers.get('content-range');
  if (cr) { const m = /\/(\d+)\s*$/.exec(cr); if (m) return Number(m[1]); }
  if (res.status === 200) { const cl = Number(res.headers.get('content-length')); if (cl > 0) return cl; }
  return 0;
}

// ---- local proxy for ffmpeg/ffprobe ----
const lokaal = new Map(); // key -> {url, live}
let lokaleServer = null;

function lokaleUrl(url, { live = false } = {}) {
  const key = crypto.randomBytes(9).toString('hex');
  lokaal.set(key, { url, live, gemaakt: Date.now() });
  // forget keys after 12h
  for (const [k, v] of lokaal) if (Date.now() - v.gemaakt > 12 * 3600e3) lokaal.delete(k);
  return { url: `http://127.0.0.1:${config.lokalePoort}/b/${key}`, key, vergeet: () => lokaal.delete(key) };
}

function parseRange(h) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(h || '');
  if (!m) return null;
  return { start: m[1] === '' ? null : Number(m[1]), eind: m[2] === '' ? null : Number(m[2]) };
}

// Pipe the provider response to `res`, resuming after a broken connection.
async function stuurDoor(req, res, url, { live = false, label = 'lokaal', telUit = null, type = null } = {}) {
  const r = parseRange(req.headers.range);
  let start = r && r.start != null ? r.start : 0;
  let eind = r && r.eind != null ? r.eind : null;
  let verstuurd = 0, kopGestuurd = false, verwacht = null, gestopt = false, pogingen = 0;
  const g0 = { huidig: null };
  const opruimen = () => { gestopt = true; if (g0.huidig) g0.huidig.stop(); };
  req.on('close', () => { if (!res.writableFinished) opruimen(); });
  res.on('close', opruimen);

  while (!gestopt) {
    const g = verkrijg(label); g0.huidig = g;
    const van = start + verstuurd;
    const range = live ? null : (r || verstuurd ? `bytes=${van}-${eind != null ? eind : ''}` : null);
    let upstream;
    try {
      upstream = await haal(url, { range, signal: g.signal });
    } catch (e) {
      g.vrij();
      if (gestopt || (e && e.message === 'verdrongen') || (g.signal.reason && g.signal.reason.message === 'verdrongen')) break;
      if (++pogingen > 5) break;
      await wacht(500 * pogingen); continue;
    }
    if (!kopGestuurd) {
      if (upstream.status >= 400) {
        g.stop();
        res.writeHead(upstream.status === 404 ? 404 : 502, { 'Content-Type': 'text/plain' });
        res.end('bron ' + upstream.status);
        return;
      }
      const head = { 'Accept-Ranges': live ? 'none' : 'bytes' };
      const ct = upstream.headers.get('content-type');
      head['Content-Type'] = type || (ct && !/text\/html/.test(ct) ? ct : 'application/octet-stream');
      if (type) Object.assign(head, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges' });
      const totaal = totaalUit(upstream);
      if (!live && upstream.status === 206) {
        const cr = upstream.headers.get('content-range');
        if (cr) head['Content-Range'] = cr;
        const cl = upstream.headers.get('content-length');
        if (cl) { head['Content-Length'] = cl; verwacht = Number(cl); }
        res.writeHead(206, head);
      } else if (!live && upstream.status === 200 && van > 0 && totaal) {
        // provider ignored Range: we skip bytes ourselves
        head['Content-Range'] = `bytes ${van}-${(eind != null ? eind : totaal - 1)}/${totaal}`;
        verwacht = (eind != null ? eind : totaal - 1) - van + 1;
        head['Content-Length'] = String(verwacht);
        res.writeHead(206, head);
        upstream._overslaan = van;
      } else {
        const cl = upstream.headers.get('content-length');
        if (!live && cl) { head['Content-Length'] = cl; verwacht = Number(cl); }
        res.writeHead(200, head);
      }
      kopGestuurd = true;
    } else if (!live && upstream.status === 200 && van > 0) {
      upstream._overslaan = van;
    } else if (upstream.status >= 400) {
      g.stop(); if (++pogingen > 5) break; await wacht(500 * pogingen); continue;
    }
    let overslaan = upstream._overslaan || 0;
    try {
      const stroom = Readable.fromWeb(upstream.body);
      for await (const deel0 of stroom) {
        let deel = deel0;
        if (overslaan) { if (deel.length <= overslaan) { overslaan -= deel.length; continue; } deel = deel.subarray(overslaan); overslaan = 0; }
        if (verwacht != null && verstuurd + deel.length > verwacht) deel = deel.subarray(0, verwacht - verstuurd);
        telIn(deel.length);
        if (telUit) telUit(deel.length);
        verstuurd += deel.length;
        if (!res.write(deel)) await new Promise(ok => { const k = () => { res.off('drain', k); res.off('close', k); ok(); }; res.on('drain', k); res.on('close', k); });
        if (gestopt) break;
        if (verwacht != null && verstuurd >= verwacht) break;
      }
    } catch (e) {
      if (g.signal.reason && g.signal.reason.message === 'verdrongen') { g.vrij(); break; }
    }
    g.stop();
    if (gestopt) break;
    if (verwacht != null && verstuurd >= verwacht) break;
    if (!live && verwacht == null) break; // unknown length and stream ended: done
    if (++pogingen > 8) break;
    await wacht(live ? 300 : 300 * pogingen);
  }
  if (!res.writableEnded) {
    if (verwacht != null && verstuurd < verwacht) res.destroy(); else res.end();
  }
}

function startLokaal() {
  if (lokaleServer) return lokaleServer;
  lokaleServer = http.createServer((req, res) => {
    const m = /^\/b\/([0-9a-f]{18})$/.exec(req.url.split('?')[0]);
    const doel = m && lokaal.get(m[1]);
    if (!doel || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404); return res.end(); }
    stuurDoor(req, res, doel.url, { live: doel.live, label: 'ffmpeg' }).catch(() => { try { res.destroy(); } catch (_) {} });
  });
  lokaleServer.keepAliveTimeout = 1000;
  lokaleServer.listen(config.lokalePoort, '127.0.0.1');
  return lokaleServer;
}

module.exports = { bronUrl, leesBereik, lokaleUrl, startLokaal, stuurDoor, verkrijg };
