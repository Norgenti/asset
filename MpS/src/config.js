'use strict';
const os = require('os');
const path = require('path');

function getal(n, standaard) { const v = Number(process.env[n]); return Number.isFinite(v) && v > 0 ? v : standaard; }

const config = {
  poort: getal('PORT', 8000),
  lokalePoort: getal('LOKALE_POORT', 8100),
  bron: (process.env.IPTV_SERVER || '').replace(/\/+$/, ''),
  gebruiker: process.env.IPTV_GEBRUIKER || '',
  wachtwoord: process.env.IPTV_WACHTWOORD || '',
  sleutel: process.env.IPTV_SLEUTEL || '',
  maxVerbindingen: getal('IPTV_MAX_VERBINDINGEN', 1),
  segmentDuur: getal('SEGMENT_DUUR', 6),
  map: process.env.TIJDELIJKE_MAP || path.join(os.tmpdir(), 'iptv'),
  ffmpeg: process.env.FFMPEG || 'ffmpeg',
  ffprobe: process.env.FFPROBE || 'ffprobe',
};

function controleer() {
  const mist = [];
  if (!config.bron) mist.push('IPTV_SERVER');
  if (!config.gebruiker) mist.push('IPTV_GEBRUIKER');
  if (!config.wachtwoord) mist.push('IPTV_WACHTWOORD');
  if (!config.sleutel || config.sleutel.length < 24) mist.push('IPTV_SLEUTEL (minstens 24 tekens)');
  return mist;
}

module.exports = { config, controleer };
