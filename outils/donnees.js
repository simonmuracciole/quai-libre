#!/usr/bin/env node
/* Quai Libre — données mises à jour par GitHub Actions (branche « donnees »).
   node outils/donnees.js archive <dossier>  : archive les places MAX du matin et calcule stats.json
   node outils/donnees.js ter <dossier>      : recalcule ter.json depuis les horaires TER SNCF (GTFS)
   Aucune dépendance : Node 18 ou plus. */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const API = 'https://ressources.data.sncf.com/api/explore/v2.1/catalog/datasets/tgvmax';
const GTFS = 'https://eu.ftp.opendatasoft.com/sncf/plandata/Export_OpenData_SNCF_GTFS_NewTripId.zip';
const DAY_MS = 864e5;
// Tranches « jours avant le départ » (identiques à la page)
const BUCKETS = [[0, 3], [4, 7], [8, 14], [15, 21], [22, 40]];
const bucketOf = (k) => BUCKETS.findIndex(([a, b]) => k >= a && k <= b);
const dayNum = (iso) => Math.round(Date.parse(iso.slice(0, 10) + 'T00:00:00Z') / DAY_MS);
const isoOf = (dn) => new Date(dn * DAY_MS).toISOString().slice(0, 10);
const parisDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

async function getText(url) {
  if (process.env.QL_LOCAL && url.startsWith(API)) {
    // Tests : QL_LOCAL=dossier contenant meta.json et export.csv
    const f = url.includes('/exports/') ? 'export.csv' : 'meta.json';
    return fs.readFileSync(path.join(process.env.QL_LOCAL, f), 'utf8');
  }
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      if (i === 2) throw e;
      await new Promise((res) => setTimeout(res, 20000));
    }
  }
}

/* ---------- Archivage quotidien ---------- */
async function archive(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const meta = JSON.parse(await getText(API));
  const processed = meta.metas.default.data_processed;
  const statePath = path.join(dir, 'etat.json.gz');
  let state = { v: 1, processed: null, since: null, snaps: [], axes: [], keys: {}, totals: null };
  if (fs.existsSync(statePath)) state = JSON.parse(zlib.gunzipSync(fs.readFileSync(statePath)).toString('utf8'));
  if (state.processed === processed) { console.log('Déjà archivé :', processed); return false; }

  const today = dayNum(parisDate(new Date(processed)));
  if (state.snaps.includes(today)) { console.log('Instantané du jour déjà pris'); state.processed = processed; save(); return true; }
  const csv = await getText(API + '/exports/csv?delimiter=%3B&select=date,train_no,axe,origine_iata,destination_iata,od_happy_card');
  const lines = csv.split(/\r?\n/);
  const head = lines[0].split(';');
  const ix = (n) => head.indexOf(n);
  const iD = ix('date'), iT = ix('train_no'), iA = ix('axe'), iO = ix('origine_iata'), iX = ix('destination_iata'), iH = ix('od_happy_card');
  if ([iD, iT, iA, iO, iX, iH].some((x) => x < 0)) throw new Error('Colonnes inattendues : ' + lines[0]);
  const axeIdx = new Map(state.axes.map((a, i) => [a, i]));
  // Axes où MAX existe : ceux qui ont au moins une place MAX (les cars et Intercités sans réservation n'en ont jamais)
  const maxAxes = new Set(state.maxAxes || []);
  for (let i = 1; i < lines.length; i++) { const p = lines[i].split(';'); if (p[iH] === 'OUI') maxAxes.add(p[iA]); }
  state.maxAxes = [...maxAxes];
  let rows = 0;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i]; if (!l) continue;
    const p = l.split(';');
    const dn = dayNum(p[iD]); const k = dn - today;
    if (k < 0 || k > 40) continue;
    const key = dn + '|' + p[iT] + '|' + p[iO] + '|' + p[iX];
    let v = state.keys[key];
    if (!v) {
      let a = axeIdx.get(p[iA]); if (a === undefined) { a = state.axes.length; state.axes.push(p[iA]); axeIdx.set(p[iA], a); }
      v = state.keys[key] = [0, 99, a, 0];
    }
    // v = [jours « complet » (bits), jour libre le plus proche du départ, axe, jours « libre » (bits)]
    if (p[iH] === 'OUI') { if (k < v[1]) v[1] = k; v[3] = (v[3] || 0) | (1 << Math.min(k, 30)); }
    else if (k > 0) v[0] = v[0] | (1 << Math.min(k, 30));
    rows++;
  }
  console.log('Lignes lues :', rows);
  state.snaps.push(today); state.snaps = state.snaps.filter((d) => d > today - 400);
  if (!state.since) state.since = today;
  state.processed = processed;

  // Clôture des trains partis : on compte, pour chaque tranche, les trajets complets et ceux qui se sont libérés ensuite
  const tot = state.totals || (state.totals = { g: [], a: {}, o: {}, t: {} });
  // Moment de libération : à combien de jours du départ une place complète est-elle redevenue libre ?
  const rel = state.release || (state.release = { g: new Array(BUCKETS.length).fill(0), o: {} });
  const add = (obj, key, b, freed) => { let a = obj[key]; if (!a) obj[key] = a = new Array(BUCKETS.length * 2).fill(0); a[b * 2]++; if (freed) a[b * 2 + 1]++; };
  if (!tot.g.length) tot.g = new Array(BUCKETS.length * 2).fill(0);
  // Nettoyage des premiers jours d'archivage : on retire les axes sans MAX déjà comptés
  for (const ax of Object.keys(tot.a)) if (!maxAxes.has(ax)) { tot.a[ax].forEach((x, i) => { tot.g[i] -= x; }); delete tot.a[ax]; }
  let closed = 0;
  for (const [key, v] of Object.entries(state.keys)) {
    const [dnS, train, o, d] = key.split('|'); const dn = +dnS;
    if (dn >= today) continue;
    delete state.keys[key]; closed++;
    const mask = v[0]; if (!mask) continue;
    const axe = state.axes[v[2]] || '';
    if (!maxAxes.has(axe)) continue;
    for (let b = 0; b < BUCKETS.length; b++) {
      let kMax = -1;
      for (let k = Math.max(1, BUCKETS[b][0]); k <= Math.min(30, BUCKETS[b][1]); k++) if (mask & (1 << k)) kMax = k;
      if (kMax < 0) continue;
      const freed = v[1] < kMax;
      tot.g[b * 2]++; if (freed) tot.g[b * 2 + 1]++;
      add(tot.a, axe, b, freed); add(tot.o, o + '>' + d, b, freed); add(tot.t, train + '|' + o + '>' + d, b, freed);
    }
    if (v[3] !== undefined) {
      // du plus loin au plus proche du départ : première matinée « libre » après une matinée « complet »
      let seenFull = false; let freedAt = -1;
      for (let k = 30; k >= 0; k--) {
        if (mask & (1 << k)) seenFull = true;
        else if (seenFull && (v[3] & (1 << k))) { freedAt = k; break; }
      }
      if (freedAt >= 0) {
        const b = bucketOf(freedAt);
        rel.g[b]++;
        const k2 = o + '>' + d; if (!rel.o[k2]) rel.o[k2] = new Array(BUCKETS.length).fill(0);
        rel.o[k2][b]++;
      }
    }
  }
  console.log('Trajets clôturés :', closed);
  save();
  return true;

  function save() {
    fs.writeFileSync(statePath, zlib.gzipSync(JSON.stringify(state)));
    // stats.json : seulement ce qui sert à la page, en gardant les trains avec assez de cas
    const t = {};
    for (const [k, a] of Object.entries((state.totals || {}).t || {})) if (a.some((x, i) => i % 2 === 0 && x >= 4)) t[k] = a;
    const r = { g: ((state.release || {}).g) || [], o: {} };
    for (const [k, a] of Object.entries(((state.release || {}).o) || {})) if (a.reduce((x, y) => x + y, 0) >= 3) r.o[k] = a;
    const stats = { v: 1, buckets: BUCKETS, since: state.since ? isoOf(state.since) : null, days: state.snaps.length, updated: processed,
      g: (state.totals || {}).g || [], a: (state.totals || {}).a || {}, o: (state.totals || {}).o || {}, t, r };
    fs.writeFileSync(path.join(dir, 'stats.json'), JSON.stringify(stats));
    console.log('stats.json :', Object.keys(stats.o).length, 'trajets,', Object.keys(t).length, 'trains,', stats.days, 'jours');
  }
}

/* ---------- Table TER / car (mêmes calculs que la page) ---------- */
const UIC = {"FRMLW":"87271494","FRXAG":"87781278","FRAGF":"87586008","FRQAI":"87741769","FRAIE":"87319012","FRXAI":"87741132","FRXAV":"87741645","FRAMA":"87615195","FRAFJ":"87615005","FRQAM":"87313874","FREFN":"87481192","FRACL":"87484006","FRANG":"87583005","FRNCY":"87746008","FRQNJ":"87745497","FRXAT":"87757674","FRXAC":"87582668","FRARM":"87784231","FRFMT":"87597120","FRHZA":"87753657","FRQRV":"87342014","FRARV":"87734251","FRFSD":"87613075","FRFSQ":"87613224","DEAGB":"80021402","FRINC":"87783266","FRXUY":"87476200","FRAUR":"87645002","FRFPW":"87611384","FRAES":"87765008","FRAVG":"87318964","FRXLT":"87611533","DEZCC":"80142778","FRINH":"87783324","FRXBU":"87784298","FRXBD":"87175042","ESBST":"71718015","CHAJP":"85000109","FRXBY":"87673004","FRXBV":"87713545","FRIMH":"87781609","FRTJA":"87300822","FRXBF":"87745000","FRTJB":"87300863","FRABG":"87718007","FRXBH":"87342006","FRBZR":"87781005","FRBIQ":"87673400","FRFAC":"87582478","FRBOJ":"87581009","FRAEB":"87317586","FRXBK":"87743005","FRQBM":"87741793","FRBOU":"87576207","FRHLE":"87734244","FRBES":"87474007","FRXBC":"87763607","FRBVE":"87594002","BEBMI":"88140012","FRZAO":"87613000","FRSTH":"87281071","FRAEA":"87317263","FRINJ":"87783340","FRJCA":"87757625","FRCDC":"87613109","FRCCF":"87615286","FRFWA":"87615625","FRFTA":"87613356","FRIMC":"87781542","FRXCE":"87785006","FRXCD":"87725002","FRXCR":"87174003","FRCMF":"87741009","FREAH":"87171926","FRXCZ":"87172007","FRCHR":"87597005","FRXCX":"87575142","FRIGS":"87763425","FRCFE":"87734004","FRXCU":"87784256","FRAEJ":"87182014","FRBHA":"87175257","FRFSR":"87613232","FRCRE":"87761783","FRCKH":"87286716","FRCCY":"87142125","FRACG":"87673202","FRDIE":"87761841","FRABA":"87713040","FRDOL":"87478073","FRACE":"87713412","FRXDN":"87345009","FRADI":"87281006","FRIOG":"87784207","FRIGV":"87763466","FREPL":"87144006","FRETA":"87317065","FRXEB":"87745679","FRFIG":"87613091","ESFIR":"71043075","FRXFX":"87611616","FRBQT":"87193003","DEFRH":"80110684","FRFRA":"87715136","DEFGB":"80143503","FRTGO":"87324095","FRGAT":"87763003","CHGVA":"85010082","ESGRO":"71793000","FRFSI":"87613141","FRFSB":"87613059","FRGNB":"87747006","FRGGP":"87473207","FRHZK":"87286302","DEQHD":"80140210","FRAEF":"87677005","FRXHE":"87755629","FRHLB":"87734202","FRFMN":"87597062","FREMR":"87491142","DEKLT":"80196980","DEQKA":"80142281","FRIHC":"87763557","FRFQG":"87611517","FRJEE":"87481754","FRXRO":"87486019","FRLRH":"87485003","FRLST":"87592378","FRFCJ":"87582643","DEANL":"80143198","FRLAM":"87473108","FRXLD":"87474239","FRHPG":"87741777","FRLNZ":"87671123","FRLAI":"87473223","FRXTE":"87611483","CHAJF":"85011205","FRACR":"87478404","FRIMG":"87781583","FRXCC":"87694109","FREGU":"87481788","FRAEZ":"87413013","FRAET":"87396002","FRLMR":"87783308","FREGS":"87481762","FRXLE":"87345025","FRPFJ":"87534065","FRXRS":"87755447","FRLAB":"87543017","FRFQK":"87611574","FRLSO":"87486449","FRXLR":"87584052","FRADJ":"87286005","FRLLE":"87223263","FRAGQ":"87592006","FRLRT":"87476002","FREAM":"87142109","FRLDE":"87671339","FRIFP":"87761874","FRLCN":"87486258","FRLNE":"87141150","LULUX":"82001008","FRFQI":"87611558","FRLPD":"87723197","FRLPE":"87722025","FRJDQ":"87762906","FRMLT":"87725705","FRHGU":"87725689","FRIMK":"87781666","DEMHG":"80140087","FRMTE":"87381509","FRXMR":"87586545","FRMLV":"87111849","FRMBC":"87751081","FRMSC":"87751008","FRINE":"87783282","FRHMY":"87734871","FRMPU":"87393579","FRDJU":"87393702","FRFQH":"87611525","FRADE":"87192039","FREAJ":"87147322","ITMPG":"83016451","FRMAU":"87783001","FRMAZ":"87753004","FRAGR":"87742007","FRXMW":"87611244","FRGWE":"87713131","FRIGZ":"87763508","FRXMK":"87764001","FRMPL":"87773002","FRSUF":"87688887","FRMTJ":"87611152","FRMXN":"87474338","FRMCD":"87718833","FRXMU":"87696328","FRQMU":"87741728","FRAEK":"87182063","DEBEG":"80203471","FRENC":"87141002","FRNTE":"87481002","FRXNA":"87781104","FRFWF":"87615732","FRNCH":"87141291","FRNEU":"87645507","FRNVS":"87696005","FRNIC":"87756056","FRFNI":"87775007","FRXZP":"87703975","FRNIT":"87485300","FRHQN":"87743351","DEZPA":"80143099","FRXOG":"87765107","FRGFI":"87672253","ITOCS":"83002048","FRPMS":"87611343","FRPAZ":"87547000","FRPBE":"87686667","FRPLY":"87686006","FRPMO":"87391003","FRPNO":"87271007","FRPST":"87113001","FRAEE":"87672006","FRPGF":"87784009","FRPFH":"87534057","FRPLT":"87473181","FRPIS":"87575001","FREGR":"87481747","FRXPV":"87784264","FRFQF":"87611509","FRUIP":"87474098","FRECO":"87476317","FRCVU":"87317057","FRXRN":"87471300","FRRHE":"87171009","FRRNT":"87144451","FRRNS":"87471003","FRBDT":"87172270","DERSH":"80143255","FRRIO":"87734053","FRRNE":"87726802","FRFSA":"87613042","FRRCO":"87485144","FRRDZ":"87613422","FRRSP":"87474155","FRADP":"87286732","FRURD":"87411017","DESBK":"80253914","FRSAB":"87396408","FRSZE":"87696260","FRINB":"87783241","FRHHD":"87726000","FRINM":"87783423","FRSGF":"87732206","FRPFI":"87534040","FRXSJ":"87296004","FRINN":"87783431","FRXST":"87491001","FRACN":"87487603","FRFPU":"87611368","FRSNE":"87212225","FRXSW":"87172254","FRXSQ":"87214056","FRXSY":"87773200","FRSVC":"87783365","FRSOU":"87594333","FRSBK":"87473009","FRFST":"87613257","FRSDM":"87594572","FRXTD":"87144014","FRIMW":"87783175","FRFPH":"87611137","FRXJZ":"87677120","FRHPN":"87742320","FREJC":"87485490","FRXSB":"87478107","FRSNR":"87481705","FRXSH":"87571240","FRXSK":"87757526","FRGHA":"87673277","FRAEG":"87212027","DESGT":"80290346","FREIP":"87485227","FRFQM":"87611590","FRXTB":"87671008","FRTHP":"87313882","FRXTH":"87191007","FRXTS":"87745646","ITBGD":"83002196","ITTRS":"83000356","FRTOL":"87141044","FRTLN":"87755009","FRXYT":"87611004","FRADM":"87286542","FRINO":"87783456","FRAFW":"87571000","DEQUL":"80291039","FRAAW":"87594200","FRVLA":"87763029","FRVAF":"87761007","FRXVS":"87343004","CHAGL":"85011031","FRVNE":"87476606","FRESL":"87571216","FRXVN":"87175778","FRDHT":"87393009","FRVDY":"87763300","FRVHY":"87732008","FRXVZ":"87576009","FRXVT":"87471508","FRBFO":"87174276","FRVZD":"87613661","CHAJD":"85030007"};
function zipEntries(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= 0; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('zip illisible');
  const n = dv.getUint16(eocd + 10, true); let p = dv.getUint32(eocd + 16, true); const out = {};
  for (let k = 0; k < n; k++) {
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const fl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
    const name = Buffer.from(u8.subarray(p + 46, p + 46 + fl)).toString('utf8');
    out[name] = () => {
      const lfl = dv.getUint16(off + 26, true), lxl = dv.getUint16(off + 28, true);
      const data = u8.subarray(off + 30 + lfl + lxl, off + 30 + lfl + lxl + csize);
      return (method === 0 ? Buffer.from(data) : zlib.inflateRawSync(data)).toString('utf8');
    };
    p += 46 + fl + xl + cl;
  }
  return out;
}
function* lines(text) {
  let i = 0;
  while (i < text.length) {
    let j = text.indexOf('\n', i); if (j < 0) j = text.length;
    let l = text.slice(i, j); if (l.endsWith('\r')) l = l.slice(0, -1);
    i = j + 1; if (l) yield l;
  }
}
// Petites gares (sans place MAX) : fichiers séparés, la page ne télécharge que celui de la gare choisie.
const LOTS = 64; const HUBS_MAX = 10;
function buildTer(zipBytes, dates, maxDur) {
  const tmin = (s) => { const q = s.split(':'); return (+q[0]) * 60 + (+q[1]); };
  const KEEP = /^(Train TER|Car TER|TramTrain|Navette)$/i;
  const z = zipBytes['stops.txt'] ? zipBytes : zipEntries(zipBytes);
  const uicToMax = {}; for (const [c, u] of Object.entries(UIC)) uicToMax[u] = c;
  const stopMax = new Map(); const stopMode = new Map(); const small = new Map();
  let it = lines(z['stops.txt']()); it.next();
  for (const l of it) {
    const id = l.slice(0, l.indexOf(','));
    const m = /^StopPoint:OCE(.+)-(\d{8})$/.exec(id); if (!m) continue;
    stopMax.set(id, uicToMax[m[2]] || m[2]); stopMode.set(id, m[1]);
    if (uicToMax[m[2]] || !KEEP.test(m[1])) continue;
    const q = l.split(','); let g = small.get(m[2]);
    if (!g) small.set(m[2], g = { name: q[1].replace(/^"|"$/g, ''), lat: +(+q[3]).toFixed(3), lon: +(+q[4]).toFixed(3), car: 1 });
    if (!/^Car/i.test(m[1])) g.car = 0;
  }
  const isMax = (c) => c.charCodeAt(0) > 57; // code MAX (lettres) ou code UIC (chiffres)
  const dayIdx = {}; dates.forEach((d, i) => { dayIdx[d.replace(/-/g, '')] = i; });
  const svc = new Map();
  it = lines(z['calendar_dates.txt']()); it.next();
  for (const l of it) { const [s, d, t] = l.split(','); const i = dayIdx[d]; if (i === undefined || t !== '1') continue; svc.set(s, (svc.get(s) || 0) | (1 << i)); }
  const tripMask = new Map();
  it = lines(z['trips.txt']()); it.next();
  for (const l of it) { const q = l.split(','); const m = svc.get(q[1]); if (m) tripMask.set(q[2], m); }
  const pairs = new Map(); let cur = null; let seq = [];
  const flush = () => {
    if (!cur || seq.length < 2) return;
    const mask = tripMask.get(cur); seq.sort((a, b) => a.s - b.s);
    for (let i = 0; i < seq.length; i++) for (let j = i + 1; j < seq.length; j++) {
      const a = seq[i], b = seq[j]; if (a.c === b.c) continue;
      const dur = b.arr - a.dep; if (dur <= 0 || dur > maxDur) continue;
      const key = a.c + '>' + b.c; let e = pairs.get(key); if (!e) pairs.set(key, e = dates.map(() => new Map()));
      const car = /^Car/i.test(a.mode) || /^Car/i.test(b.mode);
      for (let k = 0; k < dates.length; k++) if (mask & (1 << k)) { const dep = a.dep % 1440; const prev = e[k].get(dep); if (prev === undefined || Math.abs(prev) > dur) e[k].set(dep, car ? -dur : dur); }
    }
  };
  it = lines(z['stop_times.txt']()); const head = it.next().value.split(',');
  const iT = head.indexOf('trip_id'), iA = head.indexOf('arrival_time'), iD = head.indexOf('departure_time'), iS = head.indexOf('stop_id'), iQ = head.indexOf('stop_sequence');
  for (const l of it) {
    const q = l.split(','); const trip = q[iT];
    if (trip !== cur) { flush(); cur = trip; seq = []; }
    if (!tripMask.has(trip)) continue;
    const c = stopMax.get(q[iS]); if (!c) continue;
    if (!KEEP.test(stopMode.get(q[iS]))) { tripMask.delete(trip); seq = []; continue; }
    seq.push({ c, s: +q[iQ], arr: tmin(q[iA]), dep: tmin(q[iD]), mode: stopMode.get(q[iS]) });
  }
  flush();
  // jeton = départ * 400 + durée (+200 si car, +600000 si un changement de TER en route)
  const enc = (m, chg) => [...m.entries()].sort((x, y) => x[0] - y[0]).map(([dep, d]) => ((chg && chg.has(dep) ? 600000 : 0) + dep * 400 + (d < 0 ? 200 - d : d)).toString(36).padStart(4, '0')).join('');
  // Petites gares mal desservies en direct : on ajoute les trajets avec UN changement de TER (5 à 45 min d'attente)
  const chgOf = new Map(); const viaOf = new Map();
  const into = new Map(); const from = new Map(); const direct = new Map();
  for (const [k, e] of pairs) {
    const [a, b] = k.split('>'); const m = e[0]; if (!e.some((x) => x.size)) continue;
    if (!into.has(b)) into.set(b, []); into.get(b).push([a, e]);
    if (!from.has(a)) from.set(a, []); from.get(a).push([b, e]);
    const n = [...m.values()].filter((d) => Math.abs(d) <= 150).length;
    if (isMax(a) && !isMax(b)) direct.set(b, (direct.get(b) || 0) + n);
  }
  const join = (first, second) => first.map((m1, k) => { // m1 : A→X, m2 : X→B
    const o = new Map(); const L1 = [...m1.entries()];
    for (const [d2, u2] of second[k]) {
      let best = -1; let bu = 0;
      for (const [d1, u1] of L1) { const w = d2 - d1 - Math.abs(u1); if (w >= 5 && w <= 45 && d1 > best) { best = d1; bu = u1; } }
      if (best < 0) continue;
      const tot = d2 + Math.abs(u2) - best; if (tot > 195) continue;
      const old = o.get(best); if (old === undefined || Math.abs(old) > tot) o.set(best, bu < 0 || u2 < 0 ? -tot : tot);
    }
    return o;
  });
  for (const u of small.keys()) {
    if ((direct.get(u) || 0) >= 4) continue;
    const cand = new Map(); // liaison -> [score, via, tables]
    const keep = (k, x, t) => { const n = t.reduce((a, m) => a + m.size, 0); const c = cand.get(k); if (n >= 3 && (!c || n > c[0])) cand.set(k, [n, x, t]); };
    for (const [x, e2] of into.get(u) || []) if (!isMax(x)) for (const [h, e1] of into.get(x) || []) if (isMax(h)) keep(h + '>' + u, x, join(e1, e2));
    for (const [x, e1] of from.get(u) || []) if (!isMax(x)) for (const [h, e2] of from.get(x) || []) if (isMax(h)) keep(u + '>' + h, x, join(e1, e2));
    for (const [k, [, x, t]] of cand) {
      const e = pairs.get(k) || dates.map(() => new Map());
      chgOf.set(k, t.map((m, i) => { const S = new Set(); for (const [dep, d] of m) if (!e[i].has(dep)) { e[i].set(dep, d); S.add(dep); } return S; }));
      pairs.set(k, e); viaOf.set(k, (small.get(x) || { name: '' }).name);
    }
  }
  const out = {}; const bySmall = new Map();
  for (const [k, e] of pairs) {
    const sep = k.indexOf('>'); if (!isMax(k) && !isMax(k.slice(sep + 1))) continue;
    const durs = e.flatMap((m) => [...m.values()].map(Math.abs));
    if (!durs.length || Math.min(...durs) > (viaOf.has(k) ? 195 : 150)) continue;
    const C = chgOf.get(k) || []; const w = enc(e[0], C[0]), s = enc(e[1], C[1]), d = enc(e[2], C[2]);
    const v = [w, s === w ? '=' : s, d === s ? '=' : (d === w ? 'w' : d)].join('|');
    const [a, b] = k.split('>');
    if (isMax(a) && isMax(b)) { out[k] = v; continue; }
    const sm = isMax(a) ? b : a; const hub = isMax(a) ? a : b;
    let H = bySmall.get(sm); if (!H) bySmall.set(sm, H = new Map());
    let h = H.get(hub); if (!h) H.set(hub, h = { min: 999, p: {} });
    h.min = Math.min(h.min, ...durs); h.p[k] = v; if (viaOf.has(k)) h.p['~' + k] = viaOf.get(k);
  }
  const lots = Array.from({ length: LOTS }, () => ({})); const gares = [];
  for (const [u, H] of [...bySmall].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    const g = small.get(u); if (!g) continue;
    gares.push([u, g.name, g.lat, g.lon, g.car]);
    lots[+u % LOTS][u] = Object.assign({}, ...[...H.values()].sort((x, y) => x.min - y.min).slice(0, HUBS_MAX).map((h) => h.p));
  }
  return { p: out, gares, lots };
}
async function ter(dir) {
  fs.mkdirSync(dir, { recursive: true });
  // Jours types : le prochain mardi, samedi et dimanche à au moins 3 jours
  const t0 = dayNum(new Date().toISOString());
  // (hors fêtes de fin d'année et jours fériés fixes, où les horaires ne sont pas représentatifs)
  const special = (d) => { const md = isoOf(d).slice(5); return md >= '12-19' || md <= '01-04' || ['05-01', '05-08', '07-14', '08-15', '11-01', '11-11'].includes(md); };
  const next = (wd) => { for (let d = t0 + 3; ; d++) if (new Date(d * DAY_MS).getUTCDay() === wd && !special(d)) return d; };
  const dates = [next(2), next(6), next(0)].map(isoOf);
  let bytes;
  if (process.env.QL_GTFS) bytes = new Uint8Array(fs.readFileSync(process.env.QL_GTFS));
  else { const r = await fetch(GTFS); if (!r.ok) throw new Error('GTFS HTTP ' + r.status); bytes = new Uint8Array(await r.arrayBuffer()); }
  const { p, gares, lots } = buildTer(bytes, dates, 180);
  const n = Object.keys(p).length;
  if (n < 500 && !process.env.QL_GTFS) throw new Error('Table TER suspecte (' + n + ' liaisons) : non publiée');
  fs.writeFileSync(path.join(dir, 'ter.json'), JSON.stringify({ v: 1, dates, src: 'SNCF GTFS ' + isoOf(t0), p }));
  console.log('ter.json :', n, 'liaisons, jours types', dates.join(', '));
  if (gares.length < 1000 && !process.env.QL_GTFS) throw new Error('Petites gares suspectes (' + gares.length + ') : non publiées');
  const src = 'SNCF GTFS ' + isoOf(t0);
  fs.mkdirSync(path.join(dir, 'gares'), { recursive: true });
  lots.forEach((x, i) => fs.writeFileSync(path.join(dir, 'gares', i + '.json'), JSON.stringify(x)));
  fs.writeFileSync(path.join(dir, 'gares.json'), JSON.stringify({ v: 1, src, lots: LOTS, s: gares }));
  console.log('gares.json :', gares.length, 'petites gares');
}

module.exports = { archive, ter, buildTer, BUCKETS };
if (require.main === module) {
  const [cmd, dir] = process.argv.slice(2);
  const fn = { archive, ter }[cmd];
  if (!fn || !dir) { console.error('Usage : node outils/donnees.js archive|ter <dossier>'); process.exit(2); }
  fn(dir).catch((e) => { console.error(e); process.exit(1); });
}
