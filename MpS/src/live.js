'use strict';
// Live TV: one ffmpeg reads the provider's .ts stream (through the local proxy)
// and writes a short rolling HLS playlist. Stops 40 s after the last request.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { config } = require('./config');
const { lokaleUrl } = require('./bron');

const sessies = new Map();
const STIL_MS = 40000;

class LiveSessie {
  constructor(sleutel, url) {
    this.sleutel = sleutel;
    this.url = url;
    this.dir = path.join(config.map, 'live-' + sleutel.replace(/[^a-z0-9]/gi, '').slice(0, 40));
    this.aangeraakt = Date.now();
    this.proc = null;
    this.fout = null;
  }
  aanraak() { this.aangeraakt = Date.now(); }
  start() {
    if (this.proc) return;
    // a new live stream replaces anything else that is playing
    for (const s of sessies.values()) if (s !== this) s.stop();
    require('./vod').alleSessies.forEach(s => s.stopRun());
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.dir, { recursive: true });
    this.lok = lokaleUrl(this.url, { live: true });
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error',
      '-fflags', '+genpts+discardcorrupt', '-i', this.lok.url,
      '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
      '-f', 'hls', '-hls_time', '2', '-hls_list_size', '8',
      '-hls_flags', 'delete_segments+independent_segments+omit_endlist+temp_file',
      '-hls_segment_filename', path.join(this.dir, 's%d.ts'), path.join(this.dir, 'live.m3u8')];
    this.fout = null; this.fouttekst = '';
    this.proc = spawn(config.ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc.stderr.on('data', d => { this.fouttekst = (this.fouttekst + d).slice(-1500); });
    const p = this.proc;
    p.on('close', code => {
      if (this.proc === p) { this.proc = null; if (code) this.fout = new Error('ffmpeg stopte: ' + this.fouttekst.trim().slice(-200)); }
      if (this.lok) this.lok.vergeet();
    });
  }
  stop() {
    if (this.proc) { try { this.proc.kill('SIGKILL'); } catch (_) {} this.proc = null; }
    if (this.lok) this.lok.vergeet();
  }
  async playlist() {
    this.aanraak();
    this.start();
    const pad = path.join(this.dir, 'live.m3u8');
    const t0 = Date.now();
    while (Date.now() - t0 < 25000) {
      try {
        const tekst = fs.readFileSync(pad, 'utf8');
        if ((tekst.match(/#EXTINF/g) || []).length >= 2) return tekst;
      } catch (_) {}
      if (!this.proc && this.fout) throw this.fout;
      if (!this.proc) this.start();
      await new Promise(r => setTimeout(r, 300));
    }
    throw new Error('live stream start niet');
  }
  segmentPad(naam) {
    this.aanraak();
    if (!/^s\d{1,9}\.ts$/.test(naam)) return null;
    const pad = path.join(this.dir, naam);
    return fs.existsSync(pad) ? pad : null;
  }
  sluit() { this.stop(); fs.rm(this.dir, { recursive: true, force: true }, () => {}); sessies.delete(this.sleutel); }
}

function liveSessie(sleutel, url) {
  let s = sessies.get(sleutel);
  if (!s) { s = new LiveSessie(sleutel, url); sessies.set(sleutel, s); }
  return s;
}

setInterval(() => {
  for (const s of [...sessies.values()]) if (Date.now() - s.aangeraakt > STIL_MS) s.sluit();
}, 5000).unref();

module.exports = { liveSessie, liveSessies: sessies };
