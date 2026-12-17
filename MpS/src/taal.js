'use strict';
const DRIE_NAAR_TWEE = {
  eng: 'en', dut: 'nl', nld: 'nl', ger: 'de', deu: 'de', fre: 'fr', fra: 'fr', spa: 'es', ita: 'it', por: 'pt',
  tur: 'tr', ara: 'ar', pol: 'pl', swe: 'sv', nor: 'no', nob: 'nb', dan: 'da', fin: 'fi', rus: 'ru', jpn: 'ja',
  kor: 'ko', chi: 'zh', zho: 'zh', hin: 'hi', gre: 'el', ell: 'el', heb: 'he', hun: 'hu', cze: 'cs', ces: 'cs',
  rum: 'ro', ron: 'ro', ukr: 'uk', bul: 'bg', hrv: 'hr', srp: 'sr', slv: 'sl', slo: 'sk', slk: 'sk', est: 'et',
  lav: 'lv', lit: 'lt', ice: 'is', isl: 'is', tha: 'th', vie: 'vi', ind: 'id', may: 'ms', msa: 'ms', fil: 'fil',
  per: 'fa', fas: 'fa', urd: 'ur', ben: 'bn', tam: 'ta', tel: 'te', alb: 'sq', sqi: 'sq', mac: 'mk', mkd: 'mk',
  bos: 'bs', cat: 'ca', baq: 'eu', eus: 'eu', glg: 'gl', wel: 'cy', cym: 'cy', gle: 'ga', afr: 'af', swa: 'sw',
};
const NAAM = {
  en: 'Engels', nl: 'Nederlands', de: 'Duits', fr: 'Frans', es: 'Spaans', it: 'Italiaans', pt: 'Portugees',
  tr: 'Turks', ar: 'Arabisch', pl: 'Pools', sv: 'Zweeds', no: 'Noors', nb: 'Noors', da: 'Deens', fi: 'Fins',
  ru: 'Russisch', ja: 'Japans', ko: 'Koreaans', zh: 'Chinees', hi: 'Hindi', el: 'Grieks', he: 'Hebreeuws',
  hu: 'Hongaars', cs: 'Tsjechisch', ro: 'Roemeens', uk: 'Oekraïens', bg: 'Bulgaars', hr: 'Kroatisch', sr: 'Servisch',
  sl: 'Sloveens', sk: 'Slowaaks', th: 'Thai', vi: 'Vietnamees', id: 'Indonesisch', fa: 'Perzisch', sq: 'Albanees',
};

function taalCode(spoor) {
  const ietf = spoor.ietf && /^[a-z]{2,3}(-|$)/i.test(spoor.ietf) ? spoor.ietf.toLowerCase().split('-')[0] : '';
  if (ietf && ietf.length === 2) return ietf;
  const t = String(ietf || spoor.taal || '').toLowerCase();
  if (t.length === 2) return t;
  if (t === 'und' || t === 'mis' || t === 'zxx' || !t) return 'und';
  return DRIE_NAAR_TWEE[t] || t;
}
function taalNaam(code, extra) {
  const n = NAAM[code] || (code === 'und' ? 'Onbekend' : code.toUpperCase());
  return extra ? `${n} (${extra})` : n;
}

module.exports = { taalCode, taalNaam };
