'use strict';
// Films and episodes.
// - .mkv/.webm: read header + Cues, cut the video at keyframes into HLS segments
//   (fMP4) with one ffmpeg that copies the video (no re-encoding). Segments are made
//   on demand and kept in a temporary folder; old ones are deleted.
// - .mp4/.m4v/.mov with codecs Safari understands: passed through with Range.
// - Anything else: 'extern' (the page opens VLC/IINA instead).
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { config } = require('./config');
const { leesBereik, lokaleUrl } = require('./bron');
const { leesMkv } = require('./mkv');
const { Splitser, leesMoov, verschuif } = require('./fmp4');
const { taalCode, taalNaam } = require('./taal');

const VOORUIT = 6;          // segments made ahead of the last request
const BEWAAR_ACHTER = 8;    // segments kept behind the last request
const WACHT_MS = 45000;

const VIDEO_OK = { 'V_MPEG4/ISO/AVC': 'h264', 'V_MPEGH/ISO/HEVC': 'hevc', 'V_AV1': 'av1' };
const AUDIO_KOPIE = { 'A_AAC': 'aac', 'A_AAC/MPEG4/LC': 'aac', 'A_AAC/MPEG2/LC': 'aac', 'A_AC3': 'ac3', 'A_EAC3': 'eac3' };
const TEKST_OND = ['S_TEXT/UTF8', 'S_TEXT/ASS', 'S_TEXT/SSA', 'S_TEXT/WEBVTT', 'D_WEBVTT/SUBTITLES', 'S_TEXT/ASCII'];
const MAX_OND = 8;

const alleSessies = new Set();

function stopAndereRuns(behalve) {
  for (const s of alleSessies) if (s !== behalve) s.stopRun();
}

function maakVolg(audioSpoor) {
  const codec = audioSpoor.codec || '';
  const kopie = AUDIO_KOPIE[codec] || (codec.startsWith('A_AAC') ? 'aac' : null);
  return kopie ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2'];
}

function kiesAudio(audio, voorkeur, index) {
  if (index != null && audio[index]) return index;
  const zoek = code => audio.findIndex(a => a.code === code);
  let i = -1;
  if (voorkeur === 'nl') i = zoek('nl');
  else if (voorkeur && voorkeur !== 'orig') i = zoek(voorkeur);
  if (i < 0 && (voorkeur === 'orig' || voorkeur === 'en' || !voorkeur)) i = zoek('en');
  if (i < 0) i = audio.findIndex(a => a.standaard);
  return i < 0 ? 0 : i;
}

class VttLezer {
  constructor(opCue) { this.rest = ''; this.opCue = opCue; }
  push(tekst) {
    this.rest += tekst;
    const blokken = this.rest.split(/\r?\n\r?\n/);
    this.rest = blokken.pop();
    for (const b of blokken) this.blok(b);
  }
  eind() { if (this.rest.trim()) this.blok(this.rest); this.rest = ''; }
  blok(b) {
    const regels = b.split(/\r?\n/);
    const i = regels.findIndex(r => r.includes('-->'));
    if (i < 0) return;
    const m = /^\s*([\d:.]+)\s+-->\s+([\d:.]+)/.exec(regels[i]);
    if (!m) return;
    const tekst = regels.slice(i + 1).join('\n').trim();
    if (!tekst) return;
    this.opCue({ start: tijd(m[1]), eind: tijd(m[2]), tekst });
  }
}
function tijd(s) {
  const d = s.split(':').map(Number);
  return d.length === 3 ? d[0] * 3600 + d[1] * 60 + d[2] : d[0] * 60 + d[1];
}
function vttTijd(t) {
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t - h * 3600 - m * 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s.toFixed(3).padStart(6, '0')}`;
}

class VodSessie {
  constructor({ sleutel, url, ext, audioVoorkeur, audioIndex }) {
    this.sleutel = sleutel;
    this.url = url;
    this.ext = String(ext).toLowerCase();
    this.audioVoorkeur = audioVoorkeur || 'orig';
    this.audioIndex = audioIndex;
    this.dir = path.join(config.map, 'vod-' + sleutel.replace(/[^a-z0-9]/gi, '').slice(0, 40));
    this.segmenten = new Map();   // k -> {pad, grootte}
    this.wachters = new Map();    // k -> [{ok, fout}]
    this.cues = [];               // per subtitle: Map(key -> cue)
    this.ondKlaarTot = [];        // per subtitle: time covered
    this.run = null;
    this.initBuf = null;
    this.initWachters = [];
    this.laatsteGevraagd = 0;
    this.startHint = 0;
    this.aangeraakt = Date.now();
    this._bereid = null;
    alleSessies.add(this);
  }

  aanraak() { this.aangeraakt = Date.now(); }

  bereid() {
    if (!this._bereid) this._bereid = this._bereidNu().catch(e => { this._bereid = null; throw e; });
    return this._bereid;
  }

  async _bereidNu() {
    if (['mkv', 'webm', 'mk3d'].includes(this.ext)) return this._bereidMkv();
    if (['mp4', 'm4v', 'mov'].includes(this.ext)) return this._bereidMp4();
    this.soort = 'extern'; this.reden = 'Dit bestandstype (.' + this.ext + ') kan alleen in VLC/IINA.';
  }

  async _bereidMkv() {
    let totaal = 0;
    const lees = async (start, lengte) => {
      const r = await leesBereik(this.url, start, lengte);
      if (r.totaal) totaal = r.totaal;
      return r.buf;
    };
    const kop = await leesMkv(lees, 0);
    this.totaal = totaal;
    const video = kop.sporen.find(s => s.type === 1);
    if (!video || !VIDEO_OK[video.codec]) {
      this.soort = 'extern'; this.reden = 'Dit videoformaat kan alleen in VLC/IINA.'; return;
    }
    if (!kop.sleutels.length || !kop.duur) {
      this.soort = 'extern'; this.reden = 'Dit bestand heeft geen index om in te spoelen; open het in VLC/IINA.'; return;
    }
    this.videoCodec = VIDEO_OK[video.codec];
    this.breedte = video.breed; this.hoogte = video.hoog;
    this.duur = kop.duur;
    const audioSporen = kop.sporen.filter(s => s.type === 2);
    this.audio = audioSporen.map((s, i) => ({
      i, code: taalCode(s), naam: taalNaam(taalCode(s), s.naam || codecLabel(s.codec)), codec: s.codec,
      standaard: s.standaard, kanalen: s.kanalen,
    }));
    const ondAlle = kop.sporen.filter(s => s.type === 17);
    this.ondertitels = [];
    ondAlle.forEach((s, i) => {
      if (!TEKST_OND.includes(s.codec) || this.ondertitels.length >= MAX_OND) return;
      const code = taalCode(s);
      this.ondertitels.push({ n: this.ondertitels.length, si: i, code, naam: taalNaam(code, s.geforceerd ? 'geforceerd' : (s.naam && s.naam.length < 30 ? s.naam : '')), geforceerd: s.geforceerd });
    });
    this.cues = this.ondertitels.map(() => new Map());
    this.ondKlaarTot = this.ondertitels.map(() => 0);
    this.gekozenAudio = this.audio.length ? kiesAudio(this.audio, this.audioVoorkeur, this.audioIndex) : -1;
    // segment plan on keyframes
    const grens = [0];
    let vorige = 0;
    for (const k of kop.sleutels) {
      if (k - vorige >= config.segmentDuur - 0.001 && this.duur - k > 1) { grens.push(k); vorige = k; }
    }
    this.grens = grens;
    this.soort = 'hls';
    fs.mkdirSync(this.dir, { recursive: true });
  }

  async _bereidMp4() {
    const lok = lokaleUrl(this.url);
    try {
      const info = await ffprobe(lok.url);
      const v = info.streams.find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
      const a = info.streams.filter(s => s.codec_type === 'audio');
      this.duur = Number(info.format && info.format.duration) || 0;
      this.audio = a.map((s, i) => {
        const code = taalCode({ taal: s.tags && s.tags.language });
        return { i, code, naam: taalNaam(code, s.tags && s.tags.title), codec: s.codec_name, standaard: !!(s.disposition && s.disposition.default) };
      });
      const videoOk = v && (v.codec_name === 'h264' || (v.codec_name === 'hevc' && v.codec_tag_string === 'hvc1'));
      const audioOk = !a.length || ['aac', 'ac3', 'eac3', 'mp3', 'alac'].includes(a[0].codec_name);
      if (videoOk && audioOk) { this.soort = 'mp4'; this.breedte = v.width; this.hoogte = v.height; }
      else { this.soort = 'extern'; this.reden = 'Dit bestand heeft een geluid- of beeldformaat dat alleen VLC/IINA kan afspelen.'; }
      this.ondertitels = [];
    } finally { lok.vergeet(); }
  }

  info() {
    return {
      soort: this.soort, reden: this.reden || '', duur: this.duur || 0,
      audio: (this.audio || []).map(a => ({ i: a.i, taal: a.code, naam: a.naam })),
      gekozenAudio: this.gekozenAudio != null ? this.gekozenAudio : 0,
      ondertitels: (this.ondertitels || []).map(o => ({ n: o.n, taal: o.code, naam: o.naam })),
      segmenten: this.grens ? this.grens.length : 0,
    };
  }

  segIndexBij(t) {
    const g = this.grens; let lo = 0, hi = g.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (g[mid] <= t) lo = mid; else hi = mid - 1; }
    return lo;
  }
  segStart(k) { return this.grens[k]; }
  segEind(k) { return k + 1 < this.grens.length ? this.grens[k + 1] : this.duur; }

  // ---------- playlists ----------
  async master(startTijd, ondVoorkeur) {
    if (startTijd > 0) this.startHint = this.segIndexBij(Math.min(startTijd, this.duur - 1));
    let codecs = '';
    try { await this.init(8000); codecs = this.codecs; } catch (_) {}
    const r = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
    if (startTijd > 0) r.push(`#EXT-X-START:TIME-OFFSET=${startTijd.toFixed(3)},PRECISE=YES`);
    const ond = this.ondertitels || [];
    ond.forEach(o => {
      const std = ondVoorkeur && ondVoorkeur !== 'uit' && o.code === ondVoorkeur && !o.geforceerd && !ond.slice(0, o.n).some(x => x.code === ondVoorkeur && !x.geforceerd);
      r.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="ond",NAME="${o.naam.replace(/"/g, "'")}",LANGUAGE="${o.code}",DEFAULT=${std ? 'YES' : 'NO'},AUTOSELECT=${std ? 'YES' : 'NO'},FORCED=${o.geforceerd ? 'YES' : 'NO'},URI="ond${o.n}.m3u8"`);
    });
    const bw = this.totaal && this.duur ? Math.round(this.totaal * 8 / this.duur) : 5000000;
    let inf = `#EXT-X-STREAM-INF:BANDWIDTH=${Math.round(bw * 1.3)},AVERAGE-BANDWIDTH=${bw}`;
    if (codecs) inf += `,CODECS="${codecs}"`;
    if (this.breedte && this.hoogte) inf += `,RESOLUTION=${this.breedte}x${this.hoogte}`;
    if (ond.length) inf += ',SUBTITLES="ond"';
    r.push(inf, 'video.m3u8', '');
    return r.join('\n');
  }

  mediaPlaylist(naam = (k) => `${k}.m4s`, metMap = true) {
    const duren = this.grens.map((_, k) => this.segEind(k) - this.segStart(k));
    const r = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...duren))}`,
      '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS'];
    if (metMap) r.push('#EXT-X-MAP:URI="init.mp4"');
    duren.forEach((d, k) => { r.push(`#EXTINF:${d.toFixed(5)},`, naam(k)); });
    r.push('#EXT-X-ENDLIST', '');
    return r.join('\n');
  }
  ondPlaylist(n) { return this.mediaPlaylist(k => `ond${n}_${k}.vtt`, false); }

  // ---------- ffmpeg run ----------
  stopRun() {
    const r = this.run;
    if (!r) return;
    r.gestopt = true;
    try { r.proc.kill('SIGKILL'); } catch (_) {}
    if (r.lok) r.lok.vergeet();
    this.run = null;
  }

  startRun(k) {
    this.stopRun();
    stopAndereRuns(this);
    try { for (const l of require('./live').liveSessies.values()) l.stop(); } catch (_) {}
    const X = k === 0 ? 0 : Math.max(0, this.grens[k] - 0.5);
    const lok = lokaleUrl(this.url);
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-copyts'];
    const ss = X > 0 ? ['-ss', X.toFixed(3)] : [];
    args.push(...ss, '-i', lok.url);
    args.push(...ss, '-map', '0:v:0');
    if (this.gekozenAudio >= 0) args.push('-map', `0:a:${this.gekozenAudio}`);
    args.push('-c:v', 'copy');
    if (this.videoCodec === 'hevc') args.push('-tag:v', 'hvc1');
    if (this.gekozenAudio >= 0) args.push(...maakVolg(this.audio[this.gekozenAudio]));
    args.push('-max_muxing_queue_size', '4096', '-f', 'mp4',
      '-movflags', '+frag_keyframe+empty_moov+delay_moov+default_base_moof+frag_discont+negative_cts_offsets', 'pipe:1');
    const stdio = ['ignore', 'pipe', 'pipe'];
    this.ondertitels.forEach((o, i) => {
      args.push(...ss, '-map', `0:s:${o.si}`, '-c:s', 'webvtt', '-f', 'webvtt', `pipe:${3 + i}`);
      stdio.push('pipe');
    });
    const proc = spawn(config.ffmpeg, args, { stdio });
    const run = { proc, lok, startSeg: k, X, huidig: k, delen: [], eind: false, fout: null, gepauzeerd: false, gestopt: false, sporen: null, videoId: 0, fouttekst: '' };
    this.run = run;
    const splitser = new Splitser(init => this._opInit(run, init), (buf, t) => this._opFragment(run, buf, t));
    proc.stdout.on('data', c => { try { splitser.push(c); } catch (e) { run.fout = e; try { proc.kill('SIGKILL'); } catch (_) {} } });
    proc.stderr.on('data', d => { run.fouttekst = (run.fouttekst + d.toString()).slice(-2000); });
    this.ondertitels.forEach((o, i) => {
      const lezer = new VttLezer(cue => {
        const m = this.cues[i];
        m.set(cue.start.toFixed(3) + '|' + cue.tekst, cue);
      });
      proc.stdio[3 + i].setEncoding('utf8');
      proc.stdio[3 + i].on('data', t => lezer.push(t));
      proc.stdio[3 + i].on('end', () => lezer.eind());
    });
    proc.on('close', code => {
      if (run.gestopt) return;
      if (run.delen.length) this._rondAf(run, run.huidig);
      run.eind = true;
      if (code !== 0 && !run.fout) run.fout = new Error('ffmpeg stopte (' + code + '): ' + run.fouttekst.trim().slice(-300));
      if (lok) lok.vergeet();
      if (this.run === run) this.run = null;
      // wake everyone still waiting for something this run would have made
      for (const [kk, lijst] of this.wachters) {
        if (!this.segmenten.has(kk)) { this.wachters.delete(kk); lijst.forEach(w => w.fout(run.fout || new Error('segment niet gemaakt'))); }
      }
      const iw = this.initWachters; this.initWachters = [];
      if (!this.initBuf) iw.forEach(w => w.fout(run.fout || new Error('geen init')));
    });
    return run;
  }

  _opInit(run, init) {
    if (run.gestopt) return;
    const sporen = leesMoov(init);
    run.sporen = sporen;
    const v = Object.values(sporen).find(s => s.handler === 'vide');
    run.videoId = v ? v.id : 0;
    if (!this.initBuf) {
      this.initBuf = init;
      const a = Object.values(sporen).find(s => s.handler === 'soun');
      this.codecs = [v && v.codecString, a && a.codecString].filter(Boolean).join(',');
    }
    const iw = this.initWachters; this.initWachters = [];
    iw.forEach(w => w.ok(this.initBuf));
  }

  _opFragment(run, buf, timing) {
    if (run.gestopt || !run.sporen) return;
    const delta = {};
    for (const id of Object.keys(run.sporen)) delta[id] = Math.round(run.X * run.sporen[id].timescale);
    verschuif(buf, delta);
    let pts;
    const vid = timing[run.videoId];
    if (vid) pts = (vid.tfdt + vid.cts0) / run.sporen[run.videoId].timescale + run.X;
    else {
      const id = Object.keys(timing)[0];
      pts = timing[id].tfdt / run.sporen[id].timescale + run.X;
    }
    const j = this.segIndexBij(pts + 0.02);
    if (j < run.startSeg) return;
    if (j > run.huidig) {
      if (run.delen.length) this._rondAf(run, run.huidig);
      run.huidig = j;
    }
    run.delen.push(buf);
  }

  _rondAf(run, k) {
    const data = Buffer.concat(run.delen);
    run.delen = [];
    const pad = path.join(this.dir, `${k}.m4s`);
    try { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(pad, data); }
    catch (e) { run.fout = e; return; }
    this.segmenten.set(k, { pad, grootte: data.length });
    const t = this.segEind(k);
    this.ondKlaarTot = this.ondKlaarTot.map(x => Math.max(x, t));
    const lijst = this.wachters.get(k);
    if (lijst) { this.wachters.delete(k); lijst.forEach(w => w.ok(this.segmenten.get(k))); }
    this._ondWachters();
    this._rem();
  }

  _rem() {
    const r = this.run;
    if (!r || r.eind) return;
    const voor = r.huidig - this.laatsteGevraagd;
    if (voor >= VOORUIT && !r.gepauzeerd) { r.gepauzeerd = true; r.proc.stdout.pause(); }
    else if (voor < VOORUIT && r.gepauzeerd) { r.gepauzeerd = false; r.proc.stdout.resume(); }
  }

  _ruimOp() {
    for (const [k, s] of this.segmenten) {
      if (k < this.laatsteGevraagd - BEWAAR_ACHTER || k > this.laatsteGevraagd + 40) {
        fs.rm(s.pad, { force: true }, () => {});
        this.segmenten.delete(k);
      }
    }
  }

  init(timeout = WACHT_MS) {
    this.aanraak();
    if (this.initBuf) return Promise.resolve(this.initBuf);
    if (!this.run) this.startRun(this.startHint || 0);
    return new Promise((ok, fout) => {
      const w = { ok: b => { clearTimeout(tm); ok(b); }, fout: e => { clearTimeout(tm); fout(e); } };
      const tm = setTimeout(() => { this.initWachters = this.initWachters.filter(x => x !== w); fout(new Error('init duurt te lang')); }, timeout);
      this.initWachters.push(w);
    });
  }

  segment(k) {
    this.aanraak();
    if (k < 0 || k >= this.grens.length) return Promise.reject(Object.assign(new Error('bestaat niet'), { status: 404 }));
    this.laatsteGevraagd = k;
    this._ruimOp();
    const klaar = this.segmenten.get(k);
    if (klaar && fs.existsSync(klaar.pad)) { this._rem(); return Promise.resolve(klaar); }
    const r = this.run;
    if (!r || r.fout || r.eind || k < r.startSeg || k < r.huidig || k > r.huidig + 3) this.startRun(k);
    this._rem();
    return new Promise((ok, fout) => {
      const w = { ok: s => { clearTimeout(tm); ok(s); }, fout: e => { clearTimeout(tm); fout(e); } };
      const tm = setTimeout(() => {
        const l = this.wachters.get(k); if (l) this.wachters.set(k, l.filter(x => x !== w));
        fout(new Error('segment duurt te lang'));
      }, WACHT_MS);
      if (!this.wachters.has(k)) this.wachters.set(k, []);
      this.wachters.get(k).push(w);
    });
  }

  _ondWachters() {
    if (!this._ondW) return;
    const blijf = [];
    for (const w of this._ondW) { if (this._ondKlaar(w.n, w.k)) w.ok(); else blijf.push(w); }
    this._ondW = blijf;
  }
  _ondKlaar(n, k) {
    const r = this.run;
    if (this.ondKlaarTot[n] >= this.segEind(k) + 0.5 || this.segmenten.has(k + 1)) return true;
    if (!r || r.eind) return true; // nothing more will come
    return false;
  }

  async ondSegment(n, k) {
    this.aanraak();
    if (!this.ondertitels[n] || k < 0 || k >= this.grens.length) throw Object.assign(new Error('bestaat niet'), { status: 404 });
    if (!this._ondKlaar(n, k)) {
      await new Promise(ok => {
        const w = { n, k, ok: () => { clearTimeout(tm); ok(); } };
        const tm = setTimeout(() => { this._ondW = (this._ondW || []).filter(x => x !== w); ok(); }, 20000);
        (this._ondW = this._ondW || []).push(w);
      });
    }
    const van = this.segStart(k), tot = this.segEind(k);
    const cues = [...this.cues[n].values()].filter(c => c.start < tot && c.eind > van).sort((a, b) => a.start - b.start);
    const r = ['WEBVTT', 'X-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000', ''];
    for (const c of cues) r.push(`${vttTijd(c.start)} --> ${vttTijd(c.eind)}`, c.tekst, '');
    return r.join('\n');
  }

  sluit() {
    this.stopRun();
    alleSessies.delete(this);
    fs.rm(this.dir, { recursive: true, force: true }, () => {});
  }
}

function codecLabel(c) {
  return ({ A_AAC: 'AAC', A_AC3: 'Dolby Digital', A_EAC3: 'Dolby Digital+', A_DTS: 'DTS', A_TRUEHD: 'TrueHD', A_FLAC: 'FLAC', A_OPUS: 'Opus', A_VORBIS: 'Vorbis', 'A_MPEG/L3': 'MP3' })[c] || '';
}

function ffprobe(url) {
  return new Promise((ok, fout) => {
    execFile(config.ffprobe, ['-v', 'error', '-show_entries',
      'format=duration:stream=index,codec_type,codec_name,codec_tag_string,channels,width,height:stream_tags=language,title:stream_disposition=default,attached_pic',
      '-of', 'json', url], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (e, uit) => {
      if (e) return fout(new Error('ffprobe mislukte'));
      try { ok(JSON.parse(uit)); } catch (x) { fout(x); }
    });
  });
}

module.exports = { VodSessie, alleSessies };
