/* Rota do Oficial no computador - montar a rota do dia e mandar para o celular. */
(function () {
  'use strict';

  // ================= Constantes =================

  const SP = { lat: -23.5505, lng: -46.6333 };
  const TIPOS = ['Citação', 'Intimação', 'Notificação', 'Penhora', 'Avaliação', 'Busca e apreensão', 'Despejo', 'Constatação', 'Outro'];
  const DIAS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
  const KEY_ROUTE = 'rdo-computador:rota:v1';
  const KEY_HOME = 'rdo-computador:casa:v1';
  const KEY_CACHE = 'rdo-computador:buscas:v1';
  const KEY_UI = 'rdo-computador:tela:v1';
  const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
  const PHOTON = 'https://photon.komoot.io/api/';
  const VIACEP = 'https://viacep.com.br/ws/';
  const OSRM = 'https://router.project-osrm.org';
  const OSRM_TRIP_MAX = 100; // o servidor público recusa mais que isso ("TooBig")
  const FAR_KM = 80;
  const SCALES = [1, 1.15, 1.3, 1.45]; // A− / A / A+
  /** Situações que já foram resolvidas no celular (a parada não entra mais na rota de hoje). */
  const DONE_STATUS = {
    CUMPRIDO: { label: 'Cumprida', pill: 'green', icon: '✓' },
    NEGATIVO: { label: 'Negativa', pill: 'red', icon: '✕' },
    RETORNAR: { label: 'Retornar', pill: 'orange', icon: '↻' }
  };
  const isDone = (s) => !!(s && DONE_STATUS[s.status]);

  // ================= Utilidades =================

  const $ = (sel) => document.querySelector(sel);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const hasCoords = (p) => !!p && typeof p.lat === 'number' && typeof p.lng === 'number' && isFinite(p.lat) && isFinite(p.lng);
  const round6 = (v) => Math.round(v * 1e6) / 1e6;

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function deaccent(s) {
    return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
  }

  function norm(s) {
    return deaccent(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function distM(a, b) {
    const R = 6371000;
    const toR = Math.PI / 180;
    const dLat = (b.lat - a.lat) * toR;
    const dLng = (b.lng - a.lng) * toR;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(x)));
  }

  function readJson(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; }
  }

  function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
  }

  function todayKey(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  function defaultRouteName(d) {
    d = d || new Date();
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return 'Rota de ' + DIAS[d.getDay()] + ', ' + dd + '/' + mm;
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function fmtKm(m) {
    const km = m / 1000;
    return km.toLocaleString('pt-BR', { maximumFractionDigits: km < 10 ? 1 : 0 }) + ' km';
  }

  function fmtDur(s) {
    const min = Math.max(1, Math.round(s / 60));
    if (min < 60) return min + ' min';
    const h = Math.floor(min / 60);
    const r = min % 60;
    return h + ' h' + (r ? ' ' + r + ' min' : '');
  }

  async function fetchJson(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 15000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      const body = await res.json().catch(() => null);
      if (!res.ok && !(body && body.code)) throw new Error('HTTP ' + res.status);
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Fila por serviço: uma consulta de cada vez, com intervalo mínimo entre elas. */
  const queues = {};
  function throttled(name, gapMs, fn) {
    const q = queues[name] || (queues[name] = { chain: Promise.resolve(), last: 0 });
    const run = q.chain.then(async () => {
      const wait = gapMs - (Date.now() - q.last);
      if (wait > 0) await sleep(wait);
      try { return await fn(); } finally { q.last = Date.now(); }
    });
    q.chain = run.catch(() => {});
    return run;
  }

  // ================= Estado =================

  function normalizeStop(s) {
    const located = typeof s.lat === 'number' && typeof s.lng === 'number' && isFinite(s.lat) && isFinite(s.lng);
    return {
      id: s.id || uid(),
      title: String(s.title || '').trim() || 'Endereço',
      subtitle: String(s.subtitle || ''),
      lat: located ? s.lat : null,
      lng: located ? s.lng : null,
      exact: !!s.exact,
      adjusted: !!s.adjusted,
      far: !!s.far,
      query: String(s.query || ''),
      recipient: String(s.recipient || ''),
      process: String(s.process || ''),
      type: String(s.type || ''),
      phone: String(s.phone || ''),
      notes: String(s.notes || ''),
      // Vieram do celular: devolvidos sempre iguais (id curto da parada e situação).
      pid: String(s.pid || ''),
      status: String(s.status || '')
    };
  }

  function loadRoute() {
    const r = readJson(KEY_ROUTE) || {};
    const out = {
      name: typeof r.name === 'string' ? r.name : '',
      nameAuto: r.nameAuto !== false,
      day: r.day || '',
      returnHome: r.returnHome !== false,
      optimized: r.optimized || false,
      routeId: typeof r.routeId === 'string' ? r.routeId : '',
      // "stops" = paradas que faltam (a rota de hoje); "done" = já feitas no celular, só para mostrar e devolver.
      stops: Array.isArray(r.stops) ? r.stops.filter((s) => s && typeof s === 'object').map(normalizeStop) : [],
      done: Array.isArray(r.done) ? r.done.filter((s) => s && typeof s === 'object').map(normalizeStop) : []
    };
    if (!out.name.trim() || (out.nameAuto && out.day !== todayKey())) {
      out.name = defaultRouteName();
      out.nameAuto = true;
      out.day = todayKey();
    }
    return out;
  }

  function loadHome() {
    const h = readJson(KEY_HOME);
    return h && hasCoords(h) ? h : null;
  }

  let route = loadRoute();
  let home = loadHome();
  let ui = Object.assign({ tab: 'one', helpSeen: false, moreOpen: false, scale: 1, split: 40, doneOpen: true }, readJson(KEY_UI) || {});
  if (!SCALES.includes(ui.scale)) ui.scale = 1;
  ui.split = Math.min(70, Math.max(30, +ui.split || 40));
  let selectedId = null;
  let routeInfo = null; // {distance, duration} do traçado atual pelas ruas

  /** Se o navegador ficar sem espaço, joga fora o cache de buscas (a rota é mais importante). */
  function writeImportant(key, value) {
    if (writeJson(key, value)) return;
    geoCache = {};
    localStorage.removeItem(KEY_CACHE);
    if (!writeJson(key, value)) toast('Não consegui guardar neste computador (sem espaço no navegador).', { kind: 'bad', ms: 8000 });
  }
  function saveRoute() { writeImportant(KEY_ROUTE, route); }
  function saveHome() { if (home) writeImportant(KEY_HOME, home); else localStorage.removeItem(KEY_HOME); }
  function saveUi() { writeJson(KEY_UI, ui); }

  function findStop(id) { return route.stops.find((s) => s.id === id) || null; }
  function findAny(id) { return findStop(id) || route.done.find((s) => s.id === id) || null; }
  function stopIndex(id) { return route.stops.findIndex((s) => s.id === id); }

  /** Toda mudança passa por aqui: guarda, redesenha a lista e o mapa e recalcula o traçado. */
  function commit() {
    if (!route.stops.length && !route.done.length) route.routeId = ''; // página vazia: não é mais a rota do celular
    saveRoute();
    renderList();
    syncMarkers();
    scheduleRoute();
  }

  // ================= Busca de endereços =================

  let geoCache = readJson(KEY_CACHE) || {};
  function cacheGet(k) {
    const e = geoCache[k];
    return e && Date.now() - e.t < 30 * 864e5 ? e.v : null;
  }
  function cachePut(k, v) {
    geoCache[k] = { t: Date.now(), v: v };
    const keys = Object.keys(geoCache);
    if (keys.length > 400) {
      keys.sort((a, b) => geoCache[a].t - geoCache[b].t).slice(0, keys.length - 400).forEach((x) => delete geoCache[x]);
    }
    if (!writeJson(KEY_CACHE, geoCache)) { geoCache = {}; localStorage.removeItem(KEY_CACHE); }
  }

  const UF_BY_STATE = {
    'acre': 'AC', 'alagoas': 'AL', 'amapa': 'AP', 'amazonas': 'AM', 'bahia': 'BA', 'ceara': 'CE', 'distrito federal': 'DF',
    'espirito santo': 'ES', 'goias': 'GO', 'maranhao': 'MA', 'mato grosso': 'MT', 'mato grosso do sul': 'MS', 'minas gerais': 'MG',
    'para': 'PA', 'paraiba': 'PB', 'parana': 'PR', 'pernambuco': 'PE', 'piaui': 'PI', 'rio de janeiro': 'RJ',
    'rio grande do norte': 'RN', 'rio grande do sul': 'RS', 'rondonia': 'RO', 'roraima': 'RR', 'santa catarina': 'SC',
    'sao paulo': 'SP', 'sergipe': 'SE', 'tocantins': 'TO'
  };
  const UFS = Object.values(UF_BY_STATE).map((u) => u.toLowerCase());
  const METRO = ['sao paulo', 'guarulhos', 'osasco', 'santo andre', 'sao bernardo', 'sao caetano', 'diadema', 'maua', 'barueri',
    'carapicuiba', 'taboao da serra', 'cotia', 'embu', 'itapecerica', 'itaquaquecetuba', 'ferraz de vasconcelos', 'poa', 'suzano',
    'mogi das cruzes', 'franco da rocha', 'francisco morato', 'caieiras', 'cajamar', 'santana de parnaiba', 'ribeirao pires',
    'rio grande da serra', 'aruja', 'mairipora', 'jandira', 'itapevi', 'vargem grande paulista', 'campinas', 'santos',
    'sao vicente', 'guaruja', 'praia grande', 'jundiai', 'sorocaba'];
  const METRO_RE = new RegExp('(?:^|[,\\-/]) ?(?:' + METRO.join('|') + ')\\b');

  const STREET_TYPES = { r: 'Rua', av: 'Avenida', avd: 'Avenida', al: 'Alameda', tv: 'Travessa', trav: 'Travessa', pc: 'Praça', pca: 'Praça', 'pça': 'Praça', 'pç': 'Praça', estr: 'Estrada', est: 'Estrada', rod: 'Rodovia', lgo: 'Largo', lg: 'Largo', vd: 'Viaduto' };
  const TITLES = { dr: 'Doutor', dra: 'Doutora', prof: 'Professor', profa: 'Professora', brig: 'Brigadeiro', cel: 'Coronel', gen: 'General', gal: 'General', eng: 'Engenheiro', des: 'Desembargador', pres: 'Presidente', sen: 'Senador', dep: 'Deputado', pe: 'Padre', sto: 'Santo', sta: 'Santa', cons: 'Conselheiro', min: 'Ministro', mal: 'Marechal', maj: 'Major', ten: 'Tenente', cap: 'Capitão', cmte: 'Comandante', com: 'Comendador', vis: 'Visconde', cde: 'Conde', bar: 'Barão' };
  const STREET_TYPE_WORDS = /^(rua|avenida|alameda|travessa|praca|estrada|rodovia|largo|viela|viaduto|passagem|beco)$/;

  function expandAbbrev(s) {
    s = s.replace(/^(r|av|avd|al|tv|trav|pc|pca|pça|pç|estr|est|rod|lgo|lg|vd)(?:\.\s*|\s+)/i, (m, a) => STREET_TYPES[a.toLowerCase()] + ' ');
    s = s.replace(/(^|\s)(dr|dra|prof|profa|brig|cel|gen|gal|eng|des|pres|sen|dep|pe|sto|sta|cons|min|mal|maj|ten|cap|cmte|com|vis|cde|bar)\.\s*/gi,
      (m, lead, a) => lead + TITLES[a.toLowerCase()] + ' ');
    s = s.replace(/(^|\s)n\.?\s*s(?:ra|enhora)\.?\s+/gi, '$1Nossa Senhora ');
    return s;
  }

  const COMP_RE = /(\s*,\s*|\s+[-–]\s+|\s+)((?:apto?|apartamento|ap|bloco|bl|casa|sala|sl|conj(?:unto)?|cj|loja|lj|lote|lt|quadra|qd)(?:\.\s*|\s+|(?=\d))(?:n[º°o.]?\s*)?(?:\d+[a-z]?|[a-z])(?![\wÀ-ÿ])[^,]*|\d{1,3}\s*[º°o]?\s*andar\b[^,]*|(?:fundos|frente)\b[^,]*)/gi;
  const NUM_RE = /(^|\s*,\s*|\s+n[º°o]?\.?\s*|\s+n[uú]mero:?\s*|\s+)(\d{1,5})(?:\s*-?\s*([a-z]))?(?=\s*(?:,|-|–|$))/gi;

  function hasCity(text) {
    const n = ' ' + deaccent(text).toLowerCase().replace(/\s+/g, ' ');
    if (METRO_RE.test(n.replace(/ - /g, '-').replace(/ ?, ?/g, ','))) return true;
    const m = n.match(/[,\-/]\s*([a-z]{2})\s*$/);
    return !!(m && UFS.includes(m[1]) && m[1] !== 'sp');
  }

  /** Separa rua, número, complemento e CEP do que foi digitado. */
  function parseAddress(raw) {
    let text = String(raw || '').replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    text = text.replace(/^\d{1,3}\s*[.)\-–]\s+(?=\D)/, '');
    const cm = text.match(/(?<!\d)(\d{5})[-.\s]?(\d{3})(?!\d)/);
    const cep = cm ? cm[1] + cm[2] : '';
    let rest = cm ? text.slice(0, cm.index) + ' ' + text.slice(cm.index + cm[0].length) : text;
    rest = rest.replace(/\bcep\b\s*[:.]?/gi, ' ');

    const comps = [];
    rest = rest.replace(COMP_RE, (m0, lead, comp, offset) => {
      if (offset === 0) return m0;
      comps.push(comp.trim());
      return lead.indexOf(',') >= 0 ? ', ' : ' ';
    });
    rest = rest.replace(/\s+/g, ' ').replace(/\s*,\s*(?:,\s*)*/g, ', ').replace(/^[\s,\-–]+|[\s,\-–]+$/g, '');
    rest = expandAbbrev(rest);

    let number = '';
    let numberText = '';
    let street = rest;
    let after = '';
    NUM_RE.lastIndex = 0;
    let m;
    while ((m = NUM_RE.exec(rest))) {
      const before = rest.slice(0, m.index).replace(/[\s,\-–]+$/, '');
      if (before && STREET_TYPE_WORDS.test(norm(before))) continue; // "Rua 2" é o nome da rua
      number = m[2];
      numberText = m[2] + (m[3] ? m[3].toUpperCase() : '');
      street = before;
      after = rest.slice(m.index + m[0].length).replace(/^[\s,\-–]+/, '');
      break;
    }
    street = street.replace(/[\s,\-–]+$/, '').replace(/\s+n[º°o]?\.?$/i, '');
    const city = hasCity(rest);
    const clean = [street, numberText, after].filter(Boolean).join(', ');
    const query = clean ? (city ? clean : clean + ', São Paulo - SP') : '';
    const parts = rest.split(/\s*,\s*/);
    const cityPart = city ? (parts.length > 1 ? parts[parts.length - 1] : '') : 'São Paulo - SP';
    const simpleQuery = (city && !cityPart) ? query : [street, number, cityPart].filter(Boolean).join(', ');
    const cepOnly = !!cep && !/[a-zà-ÿ]{2,}/i.test(street + ' ' + after);
    return { text, cep, number, numberText, complement: comps.join(', '), street, after, clean, query, simpleQuery, hasCity: city, cepOnly };
  }

  function numberMatches(hn, n) {
    if (!hn || !n) return false;
    const want = parseInt(n, 10);
    const s = String(hn);
    const range = s.match(/^\s*(\d+)\s*[-–]\s*(\d+)\s*$/);
    if (range && +range[1] < +range[2] && want >= +range[1] && want <= +range[2]) return true;
    return (s.match(/\d+/g) || []).some((x) => parseInt(x, 10) === want);
  }

  function cityUf(city, uf) {
    if (city && uf) return city + ' - ' + uf;
    return city || uf || '';
  }

  function makeCandidate(o, p) {
    const c = {
      title: o.title,
      subtitle: o.subtitle,
      lat: round6(o.lat),
      lng: round6(o.lng),
      exact: !!o.exact,
      poi: o.poi || '',
      road: o.road || '',
      city: o.city || '',
      uf: o.uf || '',
      bairro: o.bairro || '',
      src: o.src
    };
    if (p && p.complement && o.addComplement !== false) c.title += ', ' + p.complement;
    c.far = distM(SP, c) > FAR_KM * 1000;
    return c;
  }

  function fromNominatim(r, p) {
    const a = r.address || {};
    const lat = parseFloat(r.lat);
    const lng = parseFloat(r.lon);
    if (!isFinite(lat) || !isFinite(lng)) return null;
    const road = a.road || a.pedestrian || a.footway || a.path || a.square || a.cycleway || '';
    const hn = a.house_number || '';
    const bairro = a.suburb || a.neighbourhood || a.quarter || a.city_district || a.borough || '';
    const city = a.city || a.town || a.village || a.municipality || '';
    const uf = (a['ISO3166-2-lvl4'] || '').replace(/^BR-/, '') || UF_BY_STATE[norm(a.state)] || '';
    const isStreet = r.category === 'highway' || r.addresstype === 'road' || !!(r.name && road && r.name === road && !hn);
    const name = r.name && r.name !== road ? r.name : '';
    const matched = numberMatches(hn, p.number);
    const exact = p.number ? matched : (!isStreet && (r.place_rank || 0) >= 28);
    let title;
    let subtitleParts = [bairro, cityUf(city, uf)];
    if (road) {
      const num = p.numberText || hn;
      title = road + (num ? ', ' + num : '');
      if (!p.number && name && !isStreet) { // procurou pelo nome de um lugar (fórum, prédio...)
        title = name;
        subtitleParts = [road + (hn ? ', ' + hn : ''), bairro, cityUf(city, uf)];
      }
    } else {
      title = name || String(r.display_name || '').split(',')[0] || p.clean;
    }
    return makeCandidate({ title, subtitle: subtitleParts.filter(Boolean).join(', '), lat, lng, exact, poi: name, road, city, uf, bairro, src: 'nominatim' }, p);
  }

  function fromPhoton(f, p) {
    const q = f.properties || {};
    if (q.countrycode && q.countrycode !== 'BR') return null;
    const coords = (f.geometry && f.geometry.coordinates) || [];
    const lng = coords[0];
    const lat = coords[1];
    if (!isFinite(lat) || !isFinite(lng)) return null;
    const isStreet = q.osm_key === 'highway';
    const road = q.street || (isStreet ? q.name : '') || '';
    const hn = q.housenumber || '';
    const bairro = q.district || q.locality || '';
    const city = q.city || q.county || '';
    const uf = UF_BY_STATE[norm(q.state)] || '';
    const name = q.name && q.name !== road ? q.name : '';
    const matched = numberMatches(hn, p.number);
    const isArea = ['place', 'boundary', 'landuse', 'natural', 'waterway'].includes(q.osm_key) && q.type !== 'house';
    const exact = p.number ? matched : (!isStreet && !isArea && !!name);
    let title;
    let subtitleParts = [bairro, cityUf(city, uf)];
    if (road) {
      const num = p.numberText || hn;
      title = road + (num ? ', ' + num : '');
      if (!p.number && name) {
        title = name;
        subtitleParts = [road + (hn ? ', ' + hn : ''), bairro, cityUf(city, uf)];
      }
    } else {
      title = name || p.clean;
    }
    return makeCandidate({ title, subtitle: subtitleParts.filter(Boolean).join(', '), lat, lng, exact, poi: name, road, city, uf, bairro, src: 'photon' }, p);
  }

  function slimNominatim(arr) {
    return (Array.isArray(arr) ? arr : []).map((r) => ({
      lat: r.lat, lon: r.lon, category: r.category, type: r.type, place_rank: r.place_rank,
      addresstype: r.addresstype, name: r.name, display_name: r.display_name, address: r.address
    }));
  }

  async function nominatimFree(q) {
    const key = 'nq|' + q.toLowerCase();
    const hit = cacheGet(key);
    if (hit) return hit;
    const url = NOMINATIM + '?format=jsonv2&countrycodes=br&addressdetails=1&limit=5&accept-language=pt-BR&q=' + encodeURIComponent(q);
    const res = slimNominatim(await throttled('nominatim', 1100, () => fetchJson(url)));
    if (res.length) cachePut(key, res);
    return res;
  }

  async function nominatimStructured(params) {
    const qs = Object.keys(params).filter((k) => params[k]).map((k) => k + '=' + encodeURIComponent(params[k])).join('&');
    const key = 'ns|' + qs.toLowerCase();
    const hit = cacheGet(key);
    if (hit) return hit;
    const url = NOMINATIM + '?format=jsonv2&countrycodes=br&addressdetails=1&limit=5&accept-language=pt-BR&' + qs;
    const res = slimNominatim(await throttled('nominatim', 1100, () => fetchJson(url)));
    if (res.length) cachePut(key, res);
    return res;
  }

  async function photonSearch(q) {
    const key = 'ph|' + q.toLowerCase();
    const hit = cacheGet(key);
    if (hit) return hit;
    const url = PHOTON + '?q=' + encodeURIComponent(q) + '&lat=-23.55&lon=-46.63&limit=5';
    const j = await throttled('photon', 600, () => fetchJson(url));
    const res = (j && Array.isArray(j.features) ? j.features : [])
      .filter((f) => !f.properties || !f.properties.countrycode || f.properties.countrycode === 'BR')
      .map((f) => ({ geometry: f.geometry, properties: f.properties }));
    if (res.length) cachePut(key, res);
    return res;
  }

  async function viacepCep(cep) {
    const key = 'vc|' + cep;
    const hit = cacheGet(key);
    if (hit) return hit;
    const j = await throttled('viacep', 350, () => fetchJson(VIACEP + cep + '/json/', 10000));
    if (!j || j.erro || !j.localidade) return null;
    cachePut(key, j);
    return j;
  }

  async function viacepStreet(uf, city, street) {
    const key = 'vs|' + norm(uf + ' ' + city + ' ' + street);
    const hit = cacheGet(key);
    if (hit) return hit;
    const url = VIACEP + encodeURIComponent(uf) + '/' + encodeURIComponent(deaccent(city)) + '/' + encodeURIComponent(deaccent(street)) + '/json/';
    const j = await throttled('viacep', 350, () => fetchJson(url, 10000));
    const res = Array.isArray(j) ? j : [];
    if (res.length) cachePut(key, res);
    return res;
  }

  function fmtCep(c) { return c.length === 8 ? c.slice(0, 5) + '-' + c.slice(5) : c; }

  function stripStreetType(road) {
    return road.replace(/^(rua|avenida|alameda|travessa|praça|praca|estrada|rodovia|largo|viela|viaduto|passagem)\s+/i, '');
  }

  /** Acha, numa lista do ViaCEP, o CEP da faixa de números certa ("de 1500 a 2250 - lado par"). */
  function chooseCepEntry(list, road, number) {
    const want = norm(road);
    const wantShort = norm(stripStreetType(road));
    const n = parseInt(number, 10);
    const entries = list.filter((e) => norm(e.logradouro) === want);
    const pool = entries.length ? entries : list.filter((e) => norm(stripStreetType(e.logradouro || '')) === wantShort);
    if (!pool.length) return null;
    if (pool.length === 1) return pool[0];
    let best = null;
    for (const e of pool) {
      const c = norm(e.complemento);
      if (!c) continue;
      const side = /lado par/.test(c) ? 0 : /lado impar/.test(c) ? 1 : null;
      if (side !== null && n % 2 !== side) continue;
      let lo = null;
      let hi = null;
      let m;
      if ((m = c.match(/^ate (\d+)/))) { lo = 0; hi = +m[1]; }
      else if ((m = c.match(/^de (\d+) a (\d+)/))) { lo = +m[1]; hi = +m[2]; }
      else if ((m = c.match(/^de (\d+) (?:ao|ate o) fim/))) { lo = +m[1]; hi = Infinity; }
      else if ((m = c.match(/^(\d+)\b/))) { if (+m[1] === n) return e; continue; }
      if (lo !== null && n >= lo && n <= hi && !best) best = e;
    }
    return best;
  }

  /**
   * Quando o mapa só achou a rua (sem o número), usa a faixa de CEP dos Correios (ViaCEP)
   * para cair no trecho certo de ruas compridas. Continua "aproximado".
   */
  async function refineByCep(cands, p) {
    const best = cands.find((c) => c.road && c.city);
    if (!best || !p.number) return null;
    let info = null;
    let cep = '';
    if (p.cep) {
      info = await viacepCep(p.cep);
      cep = p.cep;
      if (info && info.logradouro && norm(stripStreetType(info.logradouro)) !== norm(stripStreetType(best.road))) info = null;
    } else {
      const name = stripStreetType(best.road);
      if (name.length < 3 || best.city.length < 3) return null;
      const list = await viacepStreet(best.uf || 'SP', best.city, name);
      info = chooseCepEntry(list, best.road, p.number);
      cep = info ? String(info.cep || '').replace(/\D/g, '') : '';
    }
    if (!info || cep.length !== 8) return null;
    let hits = await nominatimStructured({ street: p.number + ' ' + best.road, postalcode: fmtCep(cep), city: best.city });
    let hit = hits.map((r) => fromNominatim(r, p)).find((c) => c && norm(c.road) === norm(best.road));
    if (!hit) {
      hits = await nominatimStructured({ postalcode: fmtCep(cep) });
      hit = hits.map((r) => fromNominatim(r, p)).filter(Boolean)[0] || null;
    }
    if (!hit) return null;
    // tem que estar perto da rua que o mapa achou (rua comprida tem uns 5 km)
    const nearest = Math.min.apply(null, cands.filter((c) => norm(c.road) === norm(best.road)).map((c) => distM(c, hit)));
    if (!(nearest < 4000)) return null;
    return makeCandidate({
      title: best.road + ', ' + p.numberText,
      subtitle: [info.bairro || best.bairro, cityUf(best.city, best.uf)].filter(Boolean).join(', '),
      lat: hit.lat, lng: hit.lng, exact: hit.exact, road: best.road, city: best.city, uf: best.uf,
      bairro: info.bairro || best.bairro, src: 'cep'
    }, p);
  }

  /** Só o CEP (e talvez o número): ViaCEP dá a rua, depois o mapa acha a rua. */
  async function geocodeCep(p) {
    const info = await viacepCep(p.cep);
    if (!info) return [];
    const cu = cityUf(info.localidade, info.uf);
    const tag = { title: '', subtitle: [info.bairro, cu].filter(Boolean).join(', '), road: info.logradouro, city: info.localidade, uf: info.uf, bairro: info.bairro, src: 'cep' };
    let hit = null;
    if (info.logradouro) {
      const hits = await nominatimStructured({ street: (p.number ? p.number + ' ' : '') + info.logradouro, postalcode: fmtCep(p.cep), city: info.localidade });
      hit = hits.map((r) => fromNominatim(r, p)).find((c) => c && norm(c.road) === norm(info.logradouro)) || null;
      if (!hit) {
        const free = await nominatimFree([info.logradouro, p.number, info.bairro, cu].filter(Boolean).join(', '));
        hit = free.map((r) => fromNominatim(r, p)).find((c) => c && norm(c.road) === norm(info.logradouro)) || null;
      }
    }
    if (!hit) {
      const pc = await nominatimStructured({ postalcode: fmtCep(p.cep) });
      hit = pc.map((r) => fromNominatim(r, p)).filter(Boolean)[0] || null;
      if (hit) hit.exact = false;
    }
    if (!hit && info.logradouro) {
      const ph = await photonSearch([info.logradouro, p.number, info.localidade].filter(Boolean).join(' '));
      hit = ph.map((f) => fromPhoton(f, p)).filter(Boolean)[0] || null;
      if (hit) hit.exact = false;
    }
    if (!hit) return [];
    tag.title = info.logradouro ? info.logradouro + (p.numberText ? ', ' + p.numberText : '') : 'CEP ' + fmtCep(p.cep);
    return [makeCandidate(Object.assign(tag, { lat: hit.lat, lng: hit.lng, exact: !!(p.number && hit.exact) }), p)];
  }

  function dedupe(list) {
    const out = [];
    for (const c of list) {
      if (!c) continue;
      const dup = out.some((o) => norm(o.title) === norm(c.title) && (norm(o.subtitle) === norm(c.subtitle) || distM(o, c) < 600));
      if (!dup) out.push(c);
    }
    return out;
  }

  function rank(list) {
    const ref = home || SP;
    const score = (c) => (c.exact ? 100 : 0) + (c.src === 'cep' ? 60 : 0) +
      (norm(c.city) === 'sao paulo' ? 20 : c.uf === 'SP' ? 10 : 0) - (c.far ? 80 : 0) - Math.min(40, distM(ref, c) / 2000);
    return list.map((c, i) => ({ c, i, s: score(c) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.c);
  }

  /**
   * Procura um endereço. Devolve {candidates, parsed}.
   * Ordem: Nominatim (OpenStreetMap) → Nominatim só com rua e número → Photon → CEP.
   * Lança erro só se nenhum serviço respondeu (sem internet).
   */
  async function geocode(raw) {
    const p = parseAddress(raw);
    if (!p.clean && !p.cep) return { candidates: [], parsed: p };
    let ok = 0;
    let fail = 0;
    const tryIt = async (fn) => {
      try { const r = await fn(); ok++; return r; } catch (e) { fail++; return []; }
    };

    let list = [];
    if (p.cepOnly) {
      list = await tryIt(() => geocodeCep(p));
    } else {
      list = (await tryIt(() => nominatimFree(p.query))).map((r) => fromNominatim(r, p));
      if (!list.length && p.simpleQuery && p.simpleQuery !== p.query) {
        list = (await tryIt(() => nominatimFree(p.simpleQuery))).map((r) => fromNominatim(r, p));
      }
      if (!list.length) {
        list = (await tryIt(() => photonSearch(p.query))).map((f) => fromPhoton(f, p));
      }
      if (!list.filter(Boolean).length && p.cep) list = await tryIt(() => geocodeCep(p));
      list = rank(dedupe(list.filter(Boolean)));
      if (list.length && p.number && !list.some((c) => c.exact && !c.far)) {
        const refined = await tryIt(async () => [await refineByCep(list, p)]);
        if (refined[0]) list = rank(dedupe([refined[0]].concat(list)));
      }
    }
    if (!ok && fail) throw new Error('sem-internet');
    return { candidates: list.filter(Boolean).slice(0, 5), parsed: p };
  }

  /** Escolhe sozinho quando só há um resultado bom; senão, devolve null (pergunta ao usuário). */
  function pickAuto(cands) {
    if (!cands.length) return null;
    const exact = cands.filter((c) => c.exact && !c.far);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return null;
    const byCep = cands.filter((c) => c.src === 'cep' && !c.far);
    if (byCep.length === 1) return byCep[0];
    const near = cands.filter((c) => !c.far);
    if (near.length === 1) return near[0];
    return null;
  }

  // ================= Mapa =================

  const map = L.map('map', { zoomControl: false, worldCopyJump: false }).setView([SP.lat, SP.lng], 12);
  L.control.zoom({ position: 'bottomright', zoomInTitle: 'Aproximar', zoomOutTitle: 'Afastar' }).addTo(map);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
  }).addTo(map);
  map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>');

  const routeLayer = L.layerGroup().addTo(map);
  const markers = new Map();
  let homeMarker = null;

  const HOUSE_SVG = '<svg viewBox="0 0 24 24"><path d="M12 3 2 11.5h3V21h5.5v-6h3v6H19v-9.5h3z"/></svg>';

  /** Tamanho em pixels que acompanha a letra escolhida (o CSS usa rem). */
  const px = (n) => Math.round(n * ui.scale);

  function pinIcon(n, sel, approx) {
    const cls = 'pin' + (sel ? ' sel' : '') + (approx ? ' approx' : '') + (n >= 100 ? ' n3' : '');
    const d = px(38);
    return L.divIcon({ className: 'pin-wrap', html: '<div class="' + cls + '">' + n + '</div>', iconSize: [d, d], iconAnchor: [d / 2, d / 2], tooltipAnchor: [0, -d / 2 - 2] });
  }

  function donePinIcon(s, sel) {
    const d = px(26);
    return L.divIcon({ className: 'pin-wrap', html: '<div class="pin donepin' + (sel ? ' sel' : '') + '">' + DONE_STATUS[s.status].icon + '</div>', iconSize: [d, d], iconAnchor: [d / 2, d / 2], tooltipAnchor: [0, -d / 2 - 2] });
  }

  /** Já feitas: bolinhas cinzas, sem número, sem arrastar e fora do traçado. */
  function syncDoneMarkers(seen) {
    route.done.forEach((s) => {
      if (!hasCoords(s)) return;
      seen.add(s.id);
      const sel = s.id === selectedId;
      const key = 'done|' + s.status + '|' + sel + '|' + ui.scale;
      let m = markers.get(s.id);
      if (!m) {
        const id = s.id;
        m = L.marker([s.lat, s.lng], { icon: donePinIcon(s, sel), keyboard: false, zIndexOffset: -500 });
        m.on('click', () => select(id, 'map'));
        m.bindTooltip('', { direction: 'top', className: 'tip', offset: [0, -2] });
        m.addTo(map);
        markers.set(s.id, m);
        m._rdoKey = key;
      } else if (m._rdoKey !== key) {
        m.setIcon(donePinIcon(s, sel));
        m._rdoKey = key;
      }
      m.setLatLng([s.lat, s.lng]);
      m.setTooltipContent('Já feita (' + DONE_STATUS[s.status].label + '): ' + esc(s.title));
      m.setZIndexOffset(sel ? 2000 : -500);
    });
  }

  function syncMarkers() {
    const seen = new Set();
    syncDoneMarkers(seen);
    route.stops.forEach((s, i) => {
      if (!hasCoords(s)) return;
      seen.add(s.id);
      const sel = s.id === selectedId;
      const key = (i + 1) + '|' + sel + '|' + (!s.exact && !s.adjusted) + '|' + ui.scale;
      let m = markers.get(s.id);
      if (m && m._rdoKey && m._rdoKey.startsWith('done|')) { m.remove(); markers.delete(s.id); m = null; }
      if (!m) {
        m = L.marker([s.lat, s.lng], { icon: pinIcon(i + 1, sel, !s.exact && !s.adjusted), draggable: true, keyboard: false, autoPan: true });
        m._rdoKey = key;
        const id = s.id;
        m.on('click', () => select(id, 'map'));
        m.on('dragstart', () => m.closeTooltip());
        m.on('dragend', () => {
          const st = findStop(id);
          if (!st) return;
          const ll = m.getLatLng();
          st.lat = round6(ll.lat);
          st.lng = round6(ll.lng);
          st.adjusted = true;
          st.far = distM(SP, st) > FAR_KM * 1000;
          commit();
          select(id, 'map');
          toast('Posição ajustada (nº ' + (stopIndex(id) + 1) + ').', { kind: 'good' });
        });
        m.bindTooltip('', { direction: 'top', className: 'tip', offset: [0, -2] });
        m.addTo(map);
        markers.set(s.id, m);
      } else {
        if (m._rdoKey !== key) { m.setIcon(pinIcon(i + 1, sel, !s.exact && !s.adjusted)); m._rdoKey = key; }
        const ll = m.getLatLng();
        if (ll.lat !== s.lat || ll.lng !== s.lng) m.setLatLng([s.lat, s.lng]);
      }
      m.setTooltipContent((i + 1) + '. ' + esc(s.title));
      m.setZIndexOffset(sel ? 2000 : 0);
    });
    for (const [id, m] of markers) {
      if (!seen.has(id)) { m.remove(); markers.delete(id); }
    }
    syncHomeMarker();
  }

  function syncHomeMarker() {
    if (!home) {
      if (homeMarker) { homeMarker.remove(); homeMarker = null; }
      return;
    }
    if (!homeMarker) {
      homeMarker = L.marker([home.lat, home.lng], {
        icon: homeIcon(),
        draggable: true,
        keyboard: false,
        zIndexOffset: 1500
      }).addTo(map);
      homeMarker.bindTooltip('', { direction: 'top', className: 'tip' });
      homeMarker.on('dragend', () => {
        const ll = homeMarker.getLatLng();
        home.lat = round6(ll.lat);
        home.lng = round6(ll.lng);
        home.adjusted = true;
        saveHome();
        renderHome();
        scheduleRoute();
        toast('Posição da casa ajustada.', { kind: 'good' });
      });
    } else {
      homeMarker.setLatLng([home.lat, home.lng]);
      if (homeMarker._rdoScale !== ui.scale) homeMarker.setIcon(homeIcon());
    }
    homeMarker._rdoScale = ui.scale;
    homeMarker.setTooltipContent('Casa (saída): ' + esc(home.title));
  }

  function homeIcon() {
    const d = px(44);
    return L.divIcon({ className: 'pin-wrap', html: '<div class="homepin">' + HOUSE_SVG + '</div>', iconSize: [d, d], iconAnchor: [d / 2, d / 2], tooltipAnchor: [0, -d / 2 - 2] });
  }

  function fitAll() {
    const pts = route.stops.concat(route.done).filter(hasCoords).map((s) => [s.lat, s.lng]);
    if (home) pts.push([home.lat, home.lng]);
    if (!pts.length) map.setView([SP.lat, SP.lng], 12);
    else if (pts.length === 1) map.setView(pts[0], 14);
    else map.fitBounds(L.latLngBounds(pts), { padding: [60, 60], maxZoom: 16 });
  }

  function showOnMap(s) {
    if (!hasCoords(s)) return;
    const ll = L.latLng(s.lat, s.lng);
    if (!map.getBounds().pad(-0.08).contains(ll)) map.panTo(ll);
  }

  let tipTimer = null;
  function mapTip(text, ms) {
    const el = $('#mapTip');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => { el.hidden = true; }, ms || 6000);
  }

  // ---------- Traçado pelas ruas ----------

  let routeTimer = null;
  let routeSeq = 0;
  let routeCache = { key: '', data: null };

  function routePoints() {
    const pts = [];
    if (home) pts.push(home);
    route.stops.forEach((s) => { if (hasCoords(s)) pts.push(s); });
    if (home && route.returnHome && pts.length > 1) pts.push(home);
    return pts;
  }

  function coordStr(pts) {
    return pts.map((p) => p.lng.toFixed(6) + ',' + p.lat.toFixed(6)).join(';');
  }

  function drawLine(coords, solid) {
    routeLayer.clearLayers();
    if (coords.length < 2) return;
    if (solid) {
      L.polyline(coords, { color: '#FFFFFF', weight: 10, opacity: 0.9, interactive: false }).addTo(routeLayer);
      L.polyline(coords, { color: '#007AFF', weight: 6, opacity: 0.9, interactive: false }).addTo(routeLayer);
    } else {
      L.polyline(coords, { color: '#007AFF', weight: 4, opacity: 0.75, dashArray: '8 10', interactive: false }).addTo(routeLayer);
    }
  }

  function scheduleRoute() {
    clearTimeout(routeTimer);
    const pts = routePoints();
    const key = coordStr(pts);
    if (pts.length < 2) {
      routeSeq++;
      routeLayer.clearLayers();
      routeInfo = null;
      renderTotals();
      return;
    }
    if (key === routeCache.key && routeCache.data) {
      routeSeq++;
      drawLine(routeCache.data.coords, true);
      routeInfo = routeCache.data;
      renderTotals();
      return;
    }
    // enquanto calcula: linha reta tracejada
    drawLine(pts.map((p) => [p.lat, p.lng]), false);
    routeInfo = null;
    renderTotals(true);
    routeTimer = setTimeout(computeRoute, 900);
  }

  async function computeRoute() {
    const pts = routePoints();
    if (pts.length < 2) return;
    const key = coordStr(pts);
    const seq = ++routeSeq;
    try {
      const url = OSRM + '/route/v1/driving/' + key + '?overview=full&geometries=geojson';
      const j = await throttled('osrm', 1000, () => fetchJson(url, 25000));
      if (seq !== routeSeq) return;
      if (!j || j.code !== 'Ok' || !j.routes || !j.routes[0]) throw new Error((j && j.code) || 'erro');
      const r = j.routes[0];
      const data = { coords: r.geometry.coordinates.map((c) => [c[1], c[0]]), distance: r.distance, duration: r.duration };
      routeCache = { key, data };
      drawLine(data.coords, true);
      routeInfo = data;
    } catch (e) {
      if (seq !== routeSeq) return;
      drawLine(pts.map((p) => [p.lat, p.lng]), false);
      routeInfo = null;
    }
    renderTotals();
  }

  // ---------- Otimizar ----------

  /** Vizinho mais próximo + 2-opt em linha reta (reserva, se o servidor de rotas não ajudar). */
  function localTour(pts, roundtrip) {
    const n = pts.length;
    const D = pts.map((a) => pts.map((b) => distM(a, b)));
    const used = new Uint8Array(n);
    const tour = [0];
    used[0] = 1;
    for (let k = 1; k < n; k++) {
      const last = tour[tour.length - 1];
      let best = -1;
      let bd = Infinity;
      for (let j = 0; j < n; j++) if (!used[j] && D[last][j] < bd) { bd = D[last][j]; best = j; }
      tour.push(best);
      used[best] = 1;
    }
    let improved = true;
    let guard = 0;
    while (improved && guard++ < 500) {
      improved = false;
      for (let i = 1; i < n - 1; i++) {
        for (let j = i + 1; j < n; j++) {
          const a = tour[i - 1];
          const b = tour[i];
          const c = tour[j];
          const d = j + 1 < n ? tour[j + 1] : (roundtrip ? tour[0] : -1);
          const before = D[a][b] + (d >= 0 ? D[c][d] : 0);
          const after = D[a][c] + (d >= 0 ? D[b][d] : 0);
          if (after < before - 0.5) {
            for (let x = i, y = j; x < y; x++, y--) { const t = tour[x]; tour[x] = tour[y]; tour[y] = t; }
            improved = true;
          }
        }
      }
    }
    return tour;
  }

  async function optimize() {
    const located = route.stops.filter(hasCoords);
    const missing = route.stops.filter((s) => !hasCoords(s));
    if (located.length < 2) {
      toast('Coloque pelo menos 2 endereços no mapa para otimizar.', { kind: 'bad' });
      return;
    }
    const btn = $('#btnOptimize');
    const old = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Otimizando…';
    const before = route.stops.slice();
    const pts = home ? [home].concat(located) : located.slice();
    const roundtrip = !!home && route.returnHome;
    let order = null;
    let byRoads = false;
    if (pts.length <= OSRM_TRIP_MAX) {
      try {
        const qs = roundtrip ? 'source=first&roundtrip=true' : 'roundtrip=false&source=first&destination=any';
        const url = OSRM + '/trip/v1/driving/' + coordStr(pts) + '?' + qs + '&overview=false';
        const j = await throttled('osrm', 1000, () => fetchJson(url, 40000));
        if (j && j.code === 'Ok' && Array.isArray(j.waypoints) && j.waypoints.length === pts.length) {
          order = j.waypoints.map((w, i) => ({ i, t: w.trips_index || 0, k: w.waypoint_index }))
            .sort((a, b) => a.t - b.t || a.k - b.k).map((o) => o.i);
          byRoads = true;
        }
      } catch (e) { /* usa a reserva */ }
    }
    if (!order) order = localTour(pts, roundtrip);
    const pos = order.indexOf(0);
    if (pos > 0) order = order.slice(pos).concat(order.slice(0, pos));
    const sorted = (home ? order.filter((i) => i !== 0) : order).map((i) => pts[i]);
    route.stops = sorted.concat(missing);
    route.optimized = byRoads ? 'ruas' : 'reta';
    commit();
    btn.disabled = false;
    btn.innerHTML = old;
    toast(byRoads ? 'Ordem otimizada pelas ruas ✓' : 'Ordem otimizada (em linha reta) ✓', {
      kind: 'good',
      action: 'Desfazer',
      ms: 7000,
      onAction: () => { route.stops = before; route.optimized = false; commit(); }
    });
    if (missing.length) setTimeout(() => toast(plural(missing.length, 'endereço sem lugar no mapa ficou', 'endereços sem lugar no mapa ficaram') + ' no fim da lista.'), 7200);
  }

  // ================= Lista de paradas =================

  const stopList = $('#stopList');
  const GRIP = '<svg viewBox="0 0 10 24"><circle cx="2.5" cy="6" r="1.8"/><circle cx="7.5" cy="6" r="1.8"/><circle cx="2.5" cy="12" r="1.8"/><circle cx="7.5" cy="12" r="1.8"/><circle cx="2.5" cy="18" r="1.8"/><circle cx="7.5" cy="18" r="1.8"/></svg>';
  const PENCIL = '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/></svg>';
  const TRASH = '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';

  function stopRowHtml(s, i, n) {
    const located = hasCoords(s);
    const pills = [];
    if (!located) pills.push('<span class="pill red">não achei no mapa</span>');
    else if (s.adjusted) pills.push('<span class="pill green">posição ajustada</span>');
    else if (!s.exact) pills.push('<span class="pill orange" title="O número da casa não foi achado no mapa. Confira o lugar ou arraste o marcador.">aproximado</span>');
    if (located && s.far) pills.push('<span class="pill red">longe de São Paulo</span>');
    const meta = [s.recipient, s.type].filter(Boolean).map(esc).join(' <span class="sep">·</span> ');
    return '<li class="stop' + (located ? '' : ' nogeo') + (s.id === selectedId ? ' sel' : '') + '" data-id="' + esc(s.id) + '">' +
      '<span class="grip" title="Arraste para mudar a ordem">' + GRIP + '</span>' +
      '<span class="num' + (i + 1 >= 100 ? ' big3' : '') + '">' + (i + 1) + '</span>' +
      '<div class="info">' +
        '<div class="t">' + esc(s.title) + '</div>' +
        (s.subtitle ? '<div class="s">' + esc(s.subtitle) + '</div>' : '') +
        (meta ? '<div class="m">' + meta + '</div>' : '') +
        '<div class="pills">' + pills.join('') + '</div>' +
      '</div>' +
      '<div class="acts">' +
        '<button type="button" class="iconbtn up" data-act="up" title="Subir" aria-label="Subir"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
        '<button type="button" class="iconbtn" data-act="edit" title="Editar" aria-label="Editar">' + PENCIL + '</button>' +
        '<button type="button" class="iconbtn down" data-act="down" title="Descer" aria-label="Descer"' + (i === n - 1 ? ' disabled' : '') + '>↓</button>' +
        '<button type="button" class="iconbtn del" data-act="del" title="Apagar" aria-label="Apagar">' + TRASH + '</button>' +
      '</div>' +
    '</li>';
  }

  function doneRowHtml(s) {
    const st = DONE_STATUS[s.status];
    const meta = [s.recipient, s.type].filter(Boolean).map(esc).join(' <span class="sep">·</span> ');
    return '<li class="stop done' + (s.id === selectedId ? ' sel' : '') + '" data-id="' + esc(s.id) + '" title="Já feita no celular">' +
      '<span class="num" aria-hidden="true">' + st.icon + '</span>' +
      '<div class="info">' +
        '<div class="t">' + esc(s.title) + '</div>' +
        (s.subtitle ? '<div class="s">' + esc(s.subtitle) + '</div>' : '') +
        (meta ? '<div class="m">' + meta + '</div>' : '') +
        '<div class="pills"><span class="pill ' + st.pill + '">' + st.label + '</span></div>' +
      '</div>' +
    '</li>';
  }

  function renderDone() {
    const g = $('#doneGroup');
    g.hidden = !route.done.length;
    $('#doneCount').textContent = route.done.length;
    $('#doneList').innerHTML = route.done.map(doneRowHtml).join('');
  }

  function renderRouteMeta() {
    $('#fromPhoneNote').hidden = !route.routeId;
  }

  function renderList() {
    const n = route.stops.length;
    stopList.innerHTML = route.stops.map((s, i) => stopRowHtml(s, i, n)).join('');
    renderDone();
    renderRouteMeta();
    $('#emptyList').hidden = n > 0 || route.done.length > 0;
    $('#optimizedNote').hidden = !(route.optimized && n > 1);
    $('#optimizedNote').textContent = route.optimized === 'reta' ? 'Ordem otimizada (em linha reta) ✓' : 'Ordem otimizada pelas ruas ✓';
    $('#btnOptimize').disabled = route.stops.filter(hasCoords).length < 2;
    renderTotals();
  }

  function renderTotals(calculating) {
    const n = route.stops.length;
    const el = $('#totals');
    const doneTxt = route.done.length ? plural(route.done.length, 'já feita', 'já feitas') : '';
    if (!n) { el.textContent = route.done.length ? 'Nenhuma parada faltando · ' + doneTxt : 'Nenhuma parada'; return; }
    const parts = [esc(plural(n, 'parada', 'paradas'))];
    if (routeInfo) {
      parts.push(fmtKm(routeInfo.distance));
      parts.push(fmtDur(routeInfo.duration) + ' dirigindo');
    } else if (calculating && routePoints().length > 1) {
      parts.push('calculando…');
    }
    const missing = route.stops.filter((s) => !hasCoords(s)).length;
    if (missing) parts.push('<span class="miss">' + missing + ' sem mapa</span>');
    if (doneTxt) parts.push(doneTxt);
    el.innerHTML = parts.join(' · ');
    el.title = routeInfo && home && route.returnHome ? 'Inclui a volta para casa' : '';
    updateSticky();
  }

  /** O cabeçalho "Paradas" fica preso no alto da lista, menos quando ficaria grande demais (letra grande, tela baixa). */
  function updateSticky() {
    const head = document.querySelector('.stopshead');
    const side = $('#side');
    if (head && side) head.classList.toggle('nosticky', head.offsetHeight > side.clientHeight * 0.25);
  }
  window.addEventListener('resize', () => updateSticky());

  /** Durante o arrasto, os números mudam na hora (também no cartão que segue o mouse). */
  function renumberDom() {
    let k = 0;
    let dragged = 0;
    for (const li of stopList.children) {
      if (li.classList.contains('sortable-fallback')) continue;
      const num = li.querySelector('.num');
      if (num) num.textContent = ++k;
      if (li.classList.contains('ghost')) dragged = k;
    }
    const floating = document.querySelector('.sortable-fallback .num');
    if (floating && dragged) floating.textContent = dragged;
  }

  function moveStop(id, delta) {
    const i = stopIndex(id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= route.stops.length) return;
    const [s] = route.stops.splice(i, 1);
    route.stops.splice(j, 0, s);
    route.optimized = false;
    selectedId = id;
    commit();
    const li = stopList.querySelector('[data-id="' + CSS.escape(id) + '"]');
    if (li) {
      li.classList.add('flash');
      li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      const btn = li.querySelector(delta < 0 ? '.up' : '.down');
      if (btn && !btn.disabled) btn.focus();
    }
  }

  let undoDelete = null;
  function deleteStop(id) {
    const i = stopIndex(id);
    if (i < 0) return;
    const [s] = route.stops.splice(i, 1);
    if (selectedId === id) selectedId = null;
    const routeId = route.routeId;
    commit();
    undoDelete = { s, i, routeId };
    toast('Apagado: ' + s.title, {
      action: 'Desfazer',
      ms: 7000,
      onAction: () => {
        if (!undoDelete) return;
        route.stops.splice(Math.min(undoDelete.i, route.stops.length), 0, undoDelete.s);
        if (!route.routeId) route.routeId = undoDelete.routeId;
        selectedId = undoDelete.s.id;
        undoDelete = null;
        commit();
      }
    });
  }

  function select(id, from) {
    selectedId = id;
    document.querySelectorAll('#stopList > li, #doneList > li').forEach((li) => li.classList.toggle('sel', li.dataset.id === id));
    syncMarkers();
    const s = findAny(id);
    if (!s) return;
    if (from === 'map') {
      const li = document.querySelector('#stopList > [data-id="' + CSS.escape(id) + '"], #doneList > [data-id="' + CSS.escape(id) + '"]');
      if (li && li.closest('#doneGroup')) $('#doneGroup').open = true;
      if (li) li.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } else if (hasCoords(s)) {
      showOnMap(s);
      const m = markers.get(id);
      if (m) m.openTooltip();
    }
  }

  stopList.addEventListener('click', (e) => {
    const li = e.target.closest('.stop');
    if (!li) return;
    const id = li.dataset.id;
    const btn = e.target.closest('button[data-act]');
    if (!btn) { select(id, 'list'); return; }
    const act = btn.dataset.act;
    if (act === 'up') moveStop(id, -1);
    else if (act === 'down') moveStop(id, 1);
    else if (act === 'edit') openEdit(id);
    else if (act === 'del') deleteStop(id);
  });

  $('#doneList').addEventListener('click', (e) => {
    const li = e.target.closest('.stop');
    if (li) select(li.dataset.id, 'list');
  });
  $('#doneGroup').open = ui.doneOpen !== false;
  $('#doneGroup').addEventListener('toggle', () => { ui.doneOpen = $('#doneGroup').open; saveUi(); });

  Sortable.create(stopList, {
    animation: 160,
    forceFallback: true,
    fallbackOnBody: true,
    fallbackTolerance: 4,
    filter: '.acts',
    preventOnFilter: false,
    ghostClass: 'ghost',
    chosenClass: 'chosen',
    scroll: true,
    bubbleScroll: true,
    scrollSensitivity: 90,
    onChange: renumberDom,
    onEnd: (evt) => {
      if (evt.oldIndex === evt.newIndex || evt.oldIndex === undefined) { renumberDom(); return; }
      const [s] = route.stops.splice(evt.oldIndex, 1);
      route.stops.splice(evt.newIndex, 0, s);
      route.optimized = false;
      selectedId = s.id;
      commit();
    }
  });

  // ================= Campos extras (destinatário etc.) =================

  function fieldsHtml(prefix) {
    return '' +
      '<div><label class="fl" for="' + prefix + 'Recipient">Destinatário</label><input id="' + prefix + 'Recipient" type="text" autocomplete="off"></div>' +
      '<div><label class="fl" for="' + prefix + 'Process">Processo / mandado</label><input id="' + prefix + 'Process" type="text" autocomplete="off" inputmode="text"></div>' +
      '<div><label class="fl" for="' + prefix + 'Type">Tipo</label><select id="' + prefix + 'Type"><option value="">—</option>' +
        TIPOS.map((t) => '<option>' + esc(t) + '</option>').join('') + '</select></div>' +
      '<div><label class="fl" for="' + prefix + 'Phone">Telefone</label><input id="' + prefix + 'Phone" type="tel" autocomplete="off"></div>' +
      '<div class="wide"><label class="fl" for="' + prefix + 'Notes">Observação</label><input id="' + prefix + 'Notes" type="text" autocomplete="off"></div>';
  }

  const EXTRA_KEYS = [['recipient', 'Recipient'], ['process', 'Process'], ['type', 'Type'], ['phone', 'Phone'], ['notes', 'Notes']];
  function readExtras(prefix) {
    const o = {};
    EXTRA_KEYS.forEach(([k, id]) => { o[k] = ($('#' + prefix + id).value || '').trim(); });
    return o;
  }
  function writeExtras(prefix, s) {
    EXTRA_KEYS.forEach(([k, id]) => {
      const el = $('#' + prefix + id);
      if (k === 'type' && s && s.type && !Array.from(el.options).some((o) => o.value === s.type)) {
        const opt = document.createElement('option');
        opt.textContent = s.type;
        el.appendChild(opt);
      }
      el.value = s ? (s[k] || '') : '';
    });
  }

  $('#addFields').innerHTML = fieldsHtml('add');
  $('#editFields').innerHTML = fieldsHtml('edit');

  // ================= Resultados da busca (lista para escolher) =================

  function resultsHtml(cands) {
    return cands.map((c, i) => {
      const pills = [];
      if (!c.exact) pills.push('<span class="pill orange">aproximado</span>');
      if (c.far) pills.push('<span class="pill red">longe de São Paulo</span>');
      return '<button type="button" class="result" data-i="' + i + '">' +
        '<span class="pinmini">' + (i + 1) + '</span>' +
        '<span class="txt"><span class="t">' + esc(c.title) + '</span> ' + pills.join(' ') +
        (c.subtitle ? '<br><span class="s">' + esc(c.subtitle) + '</span>' : '') +
        (c.poi && c.poi !== c.title ? '<br><span class="poi">' + esc(c.poi) + '</span>' : '') +
        '</span><span class="go">Escolher</span></button>';
    }).join('');
  }

  function showPicker(box, cands, onPick, extraHtml) {
    box.innerHTML = '<div class="msg">Achei ' + (cands.length === 1 ? 'este lugar' : 'estes lugares') + '. Escolha o certo:</div>' +
      resultsHtml(cands) + (extraHtml || '');
    box.querySelectorAll('.result').forEach((b) => b.addEventListener('click', () => onPick(cands[+b.dataset.i])));
    const first = box.querySelector('.result');
    if (first) first.focus({ preventScroll: true });
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function showSearching(box, text) {
    box.innerHTML = '<div class="searching"><span class="spinner"></span>' + esc(text || 'Procurando no mapa…') + '</div>';
  }

  // ================= Adicionar um endereço =================

  const addrInput = $('#addrInput');
  const addResults = $('#addResults');
  let addToken = 0;

  function makeStop(c, query, extras) {
    return normalizeStop(Object.assign({
      id: uid(),
      title: c.title,
      subtitle: c.subtitle || '',
      lat: hasCoords(c) ? c.lat : null,
      lng: hasCoords(c) ? c.lng : null,
      exact: !!c.exact,
      adjusted: false,
      far: !!c.far,
      query: query
    }, extras || {}));
  }

  function addStop(stop, opts) {
    opts = opts || {};
    const dup = hasCoords(stop) ? route.stops.findIndex((s) => hasCoords(s) && distM(s, stop) < 30 && norm(s.title) === norm(stop.title)) : -1;
    route.stops.push(stop);
    route.optimized = false;
    if (!opts.quiet) selectedId = stop.id;
    commit();
    const n = route.stops.length;
    if (!opts.quiet) {
      const li = stopList.querySelector('[data-id="' + CSS.escape(stop.id) + '"]');
      if (li) { li.classList.add('flash'); li.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
      if (hasCoords(stop)) showOnMap(stop);
      if (dup >= 0) {
        toast('Atenção: esse endereço já estava na lista (nº ' + (dup + 1) + '). Coloquei de novo como nº ' + n + '.', {
          action: 'Desfazer', ms: 8000, onAction: () => deleteStopSilently(stop.id)
        });
      } else {
        toast('Adicionado como nº ' + n + (hasCoords(stop) ? (stop.exact ? '' : ' (aproximado)') : ' (sem mapa)') + '.', { kind: 'good' });
      }
    }
  }

  function deleteStopSilently(id) {
    const i = stopIndex(id);
    if (i >= 0) { route.stops.splice(i, 1); commit(); }
  }

  function resetAddForm() {
    addrInput.value = '';
    writeExtras('add', null);
    addResults.innerHTML = '';
    addrInput.focus();
  }

  async function searchOne() {
    const text = addrInput.value.trim();
    if (text.replace(/[\s,.;-]/g, '').length < 3) {
      addResults.innerHTML = '<div class="msg err">Digite o endereço (rua e número) ou o CEP.</div>';
      addrInput.focus();
      return;
    }
    const token = ++addToken;
    const extras = readExtras('add');
    showSearching(addResults);
    $('#btnSearch').disabled = true;
    let res;
    try {
      res = await geocode(text);
    } catch (e) {
      if (token !== addToken) return;
      $('#btnSearch').disabled = false;
      addResults.innerHTML = '<div class="msg err">Não consegui falar com o mapa. Confira a internet e tente de novo.</div>' +
        '<div class="rowbtns"><button type="button" class="btn primary small" id="retryOne">Tentar de novo</button>' +
        '<button type="button" class="btn ghost small" id="addNoMap">Adicionar sem mapa</button></div>';
      $('#retryOne').onclick = searchOne;
      $('#addNoMap').onclick = () => { addStop(makeStop({ title: parseAddress(text).text || text, subtitle: '' }, text, extras)); resetAddForm(); };
      return;
    }
    if (token !== addToken) return;
    $('#btnSearch').disabled = false;
    const cands = res.candidates;
    const pick = (c) => { addStop(makeStop(c, text, extras)); resetAddForm(); };
    const auto = pickAuto(cands);
    if (auto) { pick(auto); return; }
    if (cands.length) {
      showPicker(addResults, cands, pick,
        '<div class="rowbtns"><button type="button" class="btn link" id="addNoneOk">Nenhum destes: adicionar sem mapa</button></div>');
      $('#addNoneOk').onclick = () => pick({ title: res.parsed.text || text, subtitle: '' });
      return;
    }
    addResults.innerHTML = '<div class="msg err">Não achei esse endereço no mapa.</div>' +
      '<div class="hint">Confira o nome da rua, ou digite só o CEP.</div>' +
      '<div class="rowbtns"><button type="button" class="btn ghost small" id="addFix">Corrigir</button>' +
      '<button type="button" class="btn primary small" id="addAnyway">Adicionar assim mesmo</button></div>';
    $('#addFix').onclick = () => { addResults.innerHTML = ''; addrInput.focus(); addrInput.select(); };
    $('#addAnyway').onclick = () => pick({ title: res.parsed.text || text, subtitle: '' });
  }

  addrInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); searchOne(); } });
  $('#btnSearch').addEventListener('click', searchOne);

  // ================= Colar lista =================

  const pasteInput = $('#pasteInput');
  let bulk = null;

  function pasteLines() {
    return pasteInput.value.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.replace(/[\s,.;\-–]/g, '').length >= 3);
  }

  function updatePasteCount() {
    const n = pasteLines().length;
    $('#pasteCount').textContent = n ? plural(n, 'endereço', 'endereços') : '';
  }
  pasteInput.addEventListener('input', updatePasteCount);
  pasteInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runPaste(); } });

  async function runPaste() {
    if (bulk) return;
    const lines = pasteLines();
    if (!lines.length) {
      toast('Cole os endereços na caixa, um por linha.', { kind: 'bad' });
      pasteInput.focus();
      return;
    }
    bulk = { stop: false };
    const total = lines.length;
    let found = 0;
    let approx = 0;
    let notFound = 0;
    let netFail = 0;
    $('#pasteResult').hidden = true;
    $('#pasteProgress').hidden = false;
    $('#pasteProgress').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    $('#btnPaste').disabled = true;
    pasteInput.readOnly = true;
    const remaining = lines.slice();
    for (let i = 0; i < total; i++) {
      if (bulk.stop) break;
      $('#pasteLabel').textContent = 'Procurando ' + (i + 1) + ' de ' + total + '…';
      $('#pasteFill').style.width = Math.round((i / total) * 100) + '%';
      const line = lines[i];
      const cols = line.split('\t').map((x) => x.trim()).filter(Boolean);
      const addr = cols[0] || line;
      const extraNotes = cols.slice(1).join(' · ');
      let cands = [];
      try {
        cands = (await geocode(addr)).candidates;
      } catch (e) {
        netFail++;
      }
      const c = pickAuto(cands) || cands[0];
      const extras = extraNotes ? { notes: extraNotes } : {};
      if (c) {
        const st = makeStop(c, addr, extras);
        addStop(st, { quiet: true });
        if (!map.getBounds().pad(-0.05).contains([st.lat, st.lng])) fitAll();
        found++;
        if (!c.exact) approx++;
      } else {
        addStop(makeStop({ title: parseAddress(addr).text || addr, subtitle: '' }, addr, extras), { quiet: true });
        notFound++;
      }
      remaining.shift();
      pasteInput.value = remaining.join('\n');
      updatePasteCount();
    }
    $('#pasteFill').style.width = '100%';
    const stopped = bulk.stop;
    bulk = null;
    pasteInput.readOnly = false;
    $('#btnPaste').disabled = false;
    $('#pasteProgress').hidden = true;
    const done = found + notFound;
    const msg = [];
    msg.push((stopped ? 'Parei. ' : 'Pronto! ') + plural(done, 'endereço adicionado', 'endereços adicionados') + '.');
    if (approx) msg.push(plural(approx, 'ficou aproximado', 'ficaram aproximados') + ' (confira no mapa).');
    if (notFound) msg.push(plural(notFound, 'não achei no mapa', 'não achei no mapa') + ': ' + (notFound === 1 ? 'está marcado' : 'estão marcados') + ' em vermelho para corrigir.');
    if (netFail) msg.push('A internet falhou em ' + netFail + '.');
    const box = $('#pasteResult');
    box.textContent = msg.join(' ');
    box.classList.toggle('some', !!(notFound || netFail));
    box.hidden = false;
    fitAll();
  }

  $('#btnPaste').addEventListener('click', runPaste);
  $('#btnPasteStop').addEventListener('click', () => { if (bulk) { bulk.stop = true; $('#pasteLabel').textContent = 'Parando…'; } });

  // ================= Abas =================

  function setTab(tab) {
    ui.tab = tab;
    saveUi();
    $('#tabOne').classList.toggle('on', tab === 'one');
    $('#tabList').classList.toggle('on', tab === 'list');
    $('#tabOne').setAttribute('aria-selected', String(tab === 'one'));
    $('#tabList').setAttribute('aria-selected', String(tab === 'list'));
    $('#paneOne').hidden = tab !== 'one';
    $('#paneList').hidden = tab !== 'list';
  }
  $('#tabOne').addEventListener('click', () => { setTab('one'); addrInput.focus(); });
  $('#tabList').addEventListener('click', () => { setTab('list'); pasteInput.focus(); });

  // ================= Casa (saída) =================

  const homeInput = $('#homeInput');
  const homeResults = $('#homeResults');
  let homeToken = 0;

  function renderHome() {
    $('#homeView').hidden = !home;
    $('#homeEdit').hidden = !!home;
    if (home) {
      $('#homeTitle').textContent = home.title;
      $('#homeSubtitle').textContent = home.subtitle || '';
    }
  }

  function setHome(c, text) {
    home = { title: c.title, subtitle: c.subtitle || '', lat: c.lat, lng: c.lng, exact: !!c.exact, adjusted: !!c.adjusted, text: text || c.title };
    saveHome();
    renderHome();
    homeResults.innerHTML = '';
    syncHomeMarker();
    scheduleRoute();
    fitAll();
    toast('Casa guardada.', { kind: 'good' });
  }

  async function searchHome() {
    const text = homeInput.value.trim();
    if (text.replace(/[\s,.;-]/g, '').length < 3) {
      homeResults.innerHTML = '<div class="msg err">Digite o endereço da casa (rua e número).</div>';
      homeInput.focus();
      return;
    }
    const token = ++homeToken;
    showSearching(homeResults);
    $('#btnHomeSearch').disabled = true;
    let res;
    try {
      res = await geocode(text);
    } catch (e) {
      if (token !== homeToken) return;
      $('#btnHomeSearch').disabled = false;
      homeResults.innerHTML = '<div class="msg err">Não consegui falar com o mapa. Confira a internet e tente de novo.</div>';
      return;
    }
    if (token !== homeToken) return;
    $('#btnHomeSearch').disabled = false;
    const cands = res.candidates;
    const auto = pickAuto(cands);
    if (auto) { setHome(auto, text); return; }
    const markBtn = '<div class="rowbtns"><button type="button" class="btn link" id="homeMark">Marcar a casa no mapa</button></div>';
    if (cands.length) {
      showPicker(homeResults, cands, (c) => setHome(c, text), markBtn);
    } else {
      homeResults.innerHTML = '<div class="msg err">Não achei esse endereço. Confira a rua e o número.</div>' + markBtn;
    }
    $('#homeMark').onclick = () => {
      const ctr = map.getCenter();
      setHome({ title: res.parsed.text || text, subtitle: '', lat: round6(ctr.lat), lng: round6(ctr.lng), adjusted: true }, text);
      mapTip('Arraste a casinha até o lugar certo.', 8000);
    };
  }

  homeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); searchHome(); } });
  $('#btnHomeSearch').addEventListener('click', searchHome);
  $('#btnHomeChange').addEventListener('click', () => {
    $('#homeView').hidden = true;
    $('#homeEdit').hidden = false;
    homeInput.value = home ? (home.text || home.title) : '';
    homeInput.focus();
    homeInput.select();
  });

  const returnHome = $('#returnHome');
  returnHome.checked = route.returnHome;
  returnHome.addEventListener('change', () => {
    route.returnHome = returnHome.checked;
    if (route.optimized) route.optimized = false;
    commit();
  });

  // ================= Nome da rota =================

  const routeName = $('#routeName');
  routeName.value = route.name;
  routeName.addEventListener('input', () => {
    route.name = routeName.value;
    route.nameAuto = false;
    saveRoute();
  });
  routeName.addEventListener('blur', () => {
    if (!routeName.value.trim()) {
      route.name = defaultRouteName();
      route.nameAuto = true;
      route.day = todayKey();
      routeName.value = route.name;
      saveRoute();
    }
  });

  // ================= Editar parada =================

  let editing = null;

  function openModal(el) {
    el.hidden = false;
    el._prevFocus = document.activeElement;
  }
  function closeModal(el) {
    el.hidden = true;
    if (el === $('#sendModal')) stopQrTimer();
    if (el._prevFocus && el._prevFocus.focus) el._prevFocus.focus({ preventScroll: true });
  }
  document.querySelectorAll('.modal').forEach((m) => {
    m.addEventListener('click', (e) => {
      if (e.target === m || e.target.closest('[data-close]')) closeModal(m);
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const open = Array.from(document.querySelectorAll('.modal')).filter((m) => !m.hidden).pop();
    if (open) { e.preventDefault(); if (open.id === 'confirmModal') $('#confirmNo').click(); else closeModal(open); }
  });

  function renderEditLoc() {
    const s = findStop(editing.id);
    const c = editing.pending;
    const box = $('#editLoc');
    if (c) {
      box.innerHTML = '<span class="pill blue">novo lugar</span> ' + esc(c.title) + (c.subtitle ? ' — ' + esc(c.subtitle) : '') +
        (c.exact ? '' : ' <span class="pill orange">aproximado</span>');
    } else if (s && hasCoords(s)) {
      box.innerHTML = 'No mapa: ' + esc(s.subtitle || s.title) + ' ' +
        (s.adjusted ? '<span class="pill green">posição ajustada</span>' : s.exact ? '' : '<span class="pill orange">aproximado</span>');
    } else {
      box.innerHTML = '<span class="pill red">não achei no mapa</span> Procure de novo ou use “Marcar no mapa”.';
    }
  }

  function openEdit(id) {
    const s = findStop(id);
    if (!s) return;
    editing = { id, pending: null, token: 0 };
    $('#editTitle').textContent = 'Editar parada nº ' + (stopIndex(id) + 1);
    $('#editAddr').value = s.title;
    $('#editResults').innerHTML = '';
    writeExtras('edit', s);
    renderEditLoc();
    openModal($('#editModal'));
    $('#editAddr').focus();
  }

  function editQueryText() {
    const s = findStop(editing.id);
    const text = $('#editAddr').value.trim();
    return s && text === s.title && s.subtitle ? text + ', ' + s.subtitle : text;
  }

  async function searchEdit() {
    if (!editing) return;
    const text = editQueryText();
    if (text.replace(/[\s,.;-]/g, '').length < 3) return;
    const token = ++editing.token;
    showSearching($('#editResults'));
    let res;
    try {
      res = await geocode(text);
    } catch (e) {
      if (!editing || token !== editing.token) return;
      $('#editResults').innerHTML = '<div class="msg err">Não consegui falar com o mapa. Confira a internet.</div>';
      return;
    }
    if (!editing || token !== editing.token) return;
    const cands = res.candidates;
    const choose = (c) => { editing.pending = c; $('#editResults').innerHTML = ''; renderEditLoc(); };
    if (cands.length === 1) { choose(cands[0]); return; }
    if (cands.length) showPicker($('#editResults'), cands, choose);
    else $('#editResults').innerHTML = '<div class="msg err">Não achei esse endereço no mapa.</div>';
  }

  function applyCandidate(s, c, query) {
    s.title = c.title;
    s.subtitle = c.subtitle || '';
    s.lat = hasCoords(c) ? c.lat : null;
    s.lng = hasCoords(c) ? c.lng : null;
    s.exact = !!c.exact;
    s.adjusted = false;
    s.far = !!c.far;
    s.query = query;
  }

  async function saveEdit() {
    if (!editing) return;
    const s = findStop(editing.id);
    if (!s) { closeModal($('#editModal')); return; }
    const text = $('#editAddr').value.trim();
    const extras = readExtras('edit');
    if (editing.pending) {
      applyCandidate(s, editing.pending, text);
    } else if (text && text !== s.title) {
      const btn = $('#btnEditSave');
      btn.disabled = true;
      btn.textContent = 'Procurando…';
      try {
        const res = await geocode(text);
        const c = pickAuto(res.candidates) || res.candidates[0];
        if (c) applyCandidate(s, c, text);
        else applyCandidate(s, { title: text, subtitle: '' }, text);
      } catch (e) {
        applyCandidate(s, { title: text, subtitle: '' }, text);
      }
      btn.disabled = false;
      btn.textContent = 'Salvar';
    }
    Object.assign(s, extras);
    selectedId = s.id;
    editing = null;
    closeModal($('#editModal'));
    commit();
    toast('Parada salva.', { kind: 'good' });
  }

  $('#btnEditSearch').addEventListener('click', searchEdit);
  $('#editAddr').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); searchEdit(); } });
  $('#btnEditSave').addEventListener('click', saveEdit);
  $('#btnEditPlace').addEventListener('click', () => {
    if (!editing) return;
    const s = findStop(editing.id);
    if (!s) return;
    Object.assign(s, readExtras('edit'));
    if (editing.pending) applyCandidate(s, editing.pending, $('#editAddr').value.trim());
    if (!hasCoords(s)) {
      const ctr = map.getCenter();
      s.lat = round6(ctr.lat);
      s.lng = round6(ctr.lng);
      s.far = distM(SP, s) > FAR_KM * 1000;
    }
    s.adjusted = true;
    editing = null;
    closeModal($('#editModal'));
    selectedId = s.id;
    commit();
    map.setView([s.lat, s.lng], Math.max(map.getZoom(), 16));
    mapTip('Arraste o número ' + (stopIndex(s.id) + 1) + ' até o lugar certo.', 8000);
  });

  // ================= Confirmação =================

  function confirmBox(text, yesLabel, kind) {
    return new Promise((resolve) => {
      $('#confirmText').textContent = text;
      $('#confirmYes').textContent = yesLabel || 'Sim';
      $('#confirmYes').className = 'btn ' + (kind === 'primary' ? 'primary' : 'red');
      const m = $('#confirmModal');
      openModal(m);
      $('#confirmNo').focus();
      const done = (v) => {
        $('#confirmYes').onclick = null;
        $('#confirmNo').onclick = null;
        closeModal(m);
        resolve(v);
      };
      $('#confirmYes').onclick = () => done(true);
      $('#confirmNo').onclick = () => done(false);
    });
  }

  // ================= Nova rota =================

  $('#btnNew').addEventListener('click', async () => {
    const total = route.stops.length + route.done.length;
    if (!total) {
      route.name = defaultRouteName();
      route.nameAuto = true;
      route.day = todayKey();
      route.routeId = '';
      routeName.value = route.name;
      saveRoute();
      renderRouteMeta();
      addrInput.focus();
      return;
    }
    const ok = await confirmBox('Começar uma rota nova? ' + (total === 1 ? 'O endereço desta lista será apagado.' : 'Os ' + total + ' endereços desta lista serão apagados.') + ' A casa continua guardada.', 'Começar rota nova');
    if (!ok) return;
    const snapshot = JSON.parse(JSON.stringify(route));
    route.stops = [];
    route.done = [];
    route.routeId = '';
    route.optimized = false;
    route.name = defaultRouteName();
    route.nameAuto = true;
    route.day = todayKey();
    routeName.value = route.name;
    selectedId = null;
    commit();
    fitAll();
    toast('Rota nova começada.', {
      action: 'Desfazer',
      ms: 8000,
      onAction: () => {
        route = snapshot;
        routeName.value = route.name;
        returnHome.checked = route.returnHome;
        commit();
        fitAll();
      }
    });
  });

  // ================= Mandar para o celular =================

  let transfer = null;
  let qrIndex = 0;
  let qrTimer = null;

  /** O que vai para o celular: as já feitas primeiro (na ordem em que vieram), depois as que faltam, na ordem da lista. */
  function buildRoutePayload() {
    return {
      name: (route.name || '').trim() || defaultRouteName(),
      routeId: route.routeId || '',
      endMode: route.returnHome ? 'VOLTAR_INICIO' : 'ULTIMA_PARADA',
      start: home ? { lat: home.lat, lng: home.lng, title: home.title, subtitle: home.subtitle } : null,
      stops: route.done.concat(route.stops).map((s) => ({
        title: s.title,
        subtitle: s.subtitle,
        lat: s.lat,
        lng: s.lng,
        fixed: hasCoords(s) && (s.exact || s.adjusted),
        recipient: s.recipient,
        process: s.process,
        type: s.type,
        phone: s.phone,
        notes: s.notes,
        stopId: s.pid,
        status: s.status
      }))
    };
  }

  function makeQr(text) {
    for (const level of ['M', 'L']) {
      try {
        const qr = qrcode(0, level);
        qr.addData(text, 'Alphanumeric');
        qr.make();
        return qr;
      } catch (e) { /* não coube: tenta o próximo nível */ }
    }
    throw new Error('O código ficou grande demais.');
  }

  function drawQr(text) {
    const qr = makeQr(text);
    const count = qr.getModuleCount();
    const quiet = 4;
    const total = count + quiet * 2;
    // letra grande em tela baixa: o QR encolhe (nunca abaixo de 420 px) para o resto caber
    const target = Math.max(420, Math.min(560, window.innerHeight - 200 - (ui.scale - 1) * 360));
    let cell = Math.floor(target / total);
    if (cell * total < 420) cell = Math.ceil(420 / total);
    const size = cell * total;
    const dpr = window.devicePixelRatio || 1;
    const canvas = $('#qrCanvas');
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);
    canvas.style.width = size + 'px';
    canvas.style.height = size + 'px';
    canvas.dataset.text = text;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000000';
    const u = canvas.width / total;
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (!qr.isDark(r, c)) continue;
        const x0 = Math.round((c + quiet) * u);
        const y0 = Math.round((r + quiet) * u);
        ctx.fillRect(x0, y0, Math.round((c + quiet + 1) * u) - x0, Math.round((r + quiet + 1) * u) - y0);
      }
    }
  }

  function showPart(k) {
    if (!transfer) return;
    const n = transfer.qrTexts.length;
    qrIndex = ((k % n) + n) % n;
    drawQr(transfer.qrTexts[qrIndex]);
    $('#qrPartLabel').textContent = 'Parte ' + (qrIndex + 1) + ' de ' + n;
    const dots = $('#qrDots');
    if (dots.children.length !== n) dots.innerHTML = '<span></span>'.repeat(n);
    Array.from(dots.children).forEach((d, i) => d.classList.toggle('on', i === qrIndex));
  }

  function stopQrTimer() { clearInterval(qrTimer); qrTimer = null; }
  function startQrTimer() {
    stopQrTimer();
    if (transfer && transfer.qrTexts.length > 1) qrTimer = setInterval(() => showPart(qrIndex + 1), 2500);
  }

  async function openSend() {
    if (!route.stops.length && !route.done.length) {
      toast('Adicione pelo menos um endereço antes de mandar.', { kind: 'bad' });
      addrInput.focus();
      return;
    }
    const btn = $('#btnSend');
    btn.disabled = true;
    try {
      const enc = await RDOTransfer.encode(buildRoutePayload());
      const back = await RDOTransfer.decodeQrTexts(enc.qrTexts); // confere antes de mostrar
      if (back !== enc.plain) throw new Error('conferência falhou');
      transfer = enc;
      window.__rdoTransfer = enc;
    } catch (e) {
      btn.disabled = false;
      toast('Não consegui montar o código: ' + e.message, { kind: 'bad', ms: 8000 });
      return;
    }
    btn.disabled = false;
    const n = transfer.qrTexts.length;
    const missing = route.stops.filter((s) => !hasCoords(s)).length;
    $('#sendSummary').textContent = (route.name || defaultRouteName()) + ' · ' + plural(route.stops.length, 'parada', 'paradas') +
      (route.done.length ? ' (+ ' + plural(route.done.length, 'já feita', 'já feitas') + ')' : '') +
      (n > 1 ? ' · ' + n + ' códigos' : '');
    $('#sendWarn').hidden = !missing;
    $('#sendWarn').textContent = missing ? plural(missing, 'endereço está', 'endereços estão') + ' sem lugar no mapa. O celular vai tentar achar sozinho.' : '';
    $('#qrNav').hidden = n < 2;
    $('#qrDots').innerHTML = '';
    resetCopyBtn();
    $('#toast').hidden = true;
    openModal($('#sendModal'));
    showPart(0);
    startQrTimer();
    $('#btnCopy').focus({ preventScroll: true });
  }

  $('#btnSend').addEventListener('click', openSend);
  $('#qrPrev').addEventListener('click', () => { showPart(qrIndex - 1); startQrTimer(); });
  $('#qrNext').addEventListener('click', () => { showPart(qrIndex + 1); startQrTimer(); });

  function resetCopyBtn() {
    const b = $('#btnCopy');
    b.classList.remove('ok');
    b.querySelector('span').textContent = 'Copiar para mandar no WhatsApp';
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove();
      return ok;
    }
  }

  let copyTimer = null;
  $('#btnCopy').addEventListener('click', async () => {
    if (!transfer) return;
    const ok = await copyToClipboard(transfer.text);
    const b = $('#btnCopy');
    if (ok) {
      b.classList.add('ok');
      b.querySelector('span').textContent = 'Copiado! Agora cole no WhatsApp';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(resetCopyBtn, 4000);
    } else {
      toast('Não consegui copiar. Tente de novo.', { kind: 'bad' });
    }
  });

  window.addEventListener('resize', () => { if (!$('#sendModal').hidden && transfer) showPart(qrIndex); });

  // ================= Imprimir =================

  function fillPrint() {
    const rows = route.stops.map((s, i) => {
      const extra = [s.phone ? 'Tel.: ' + s.phone : '', s.notes].filter(Boolean).map(esc).join(' · ');
      return '<tr><td class="n">' + (i + 1) + '</td><td><div class="t">' + esc(s.title) + '</div>' +
        (s.subtitle ? '<div class="s">' + esc(s.subtitle) + '</div>' : '') +
        (extra ? '<div class="o">' + extra + '</div>' : '') + '</td>' +
        '<td>' + esc(s.recipient) + '</td><td>' + esc(s.process) + '</td><td>' + esc(s.type) + '</td></tr>';
    }).join('');
    const doneRows = route.done.map((s) => '<tr><td class="n">' + DONE_STATUS[s.status].icon + '</td><td><div class="t">' + esc(s.title) + '</div>' +
      (s.subtitle ? '<div class="s">' + esc(s.subtitle) + '</div>' : '') + '</td><td>' + esc(s.recipient) + '</td><td>' + esc(s.process) +
      '</td><td>' + esc(DONE_STATUS[s.status].label) + '</td></tr>').join('');
    const now = new Date();
    const info = [plural(route.stops.length, 'parada', 'paradas')];
    if (routeInfo) info.push(fmtKm(routeInfo.distance), fmtDur(routeInfo.duration) + ' dirigindo');
    if (home) info.push('Saída: ' + home.title + (route.returnHome ? ' (volta para casa no final)' : ''));
    $('#printArea').innerHTML = '<h1>' + esc(route.name || defaultRouteName()) + '</h1>' +
      '<p class="sub">' + esc(info.join(' · ')) + '</p>' +
      '<table><thead><tr><th>Nº</th><th>Endereço</th><th>Destinatário</th><th>Processo</th><th>Tipo</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="5">Nenhuma parada.</td></tr>') + '</tbody></table>' +
      (doneRows ? '<h2 class="doneh">Já feitas no celular</h2><table class="donet"><thead><tr><th></th><th>Endereço</th><th>Destinatário</th><th>Processo</th><th>Situação</th></tr></thead><tbody>' + doneRows + '</tbody></table>' : '') +
      '<p class="foot">Rota do Oficial no computador · impresso em ' + now.toLocaleDateString('pt-BR') + ' às ' +
      now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) + '</p>';
  }
  window.addEventListener('beforeprint', fillPrint);
  $('#btnPrint').addEventListener('click', () => {
    if (!route.stops.length && !route.done.length) { toast('A lista está vazia.', { kind: 'bad' }); return; }
    fillPrint();
    window.print();
  });

  // ================= Receber do celular =================

  function restoreSnapshot(snap) {
    route = snap.route;
    home = snap.home;
    saveHome();
    selectedId = null;
    routeName.value = route.name;
    returnHome.checked = route.returnHome;
    renderHome();
    commit();
    fitAll();
  }

  /** Troca a rota da página pela que veio do celular. Devolve a anterior (para o "Desfazer"). */
  function applyImport(p) {
    const before = { route: JSON.parse(JSON.stringify(route)), home: home ? Object.assign({}, home) : null };
    const stops = p.stops.map((x) => normalizeStop({
      title: x.title,
      subtitle: x.subtitle,
      lat: x.lat,
      lng: x.lng,
      exact: hasCoords(x), // o celular já sabe o lugar certo: volta com fixo = 1
      far: hasCoords(x) && distM(SP, x) > FAR_KM * 1000,
      query: x.title,
      recipient: x.recipient,
      process: x.process,
      type: x.type,
      phone: x.phone,
      notes: x.notes,
      pid: x.stopId,
      status: x.status
    }));
    route = {
      name: p.name || defaultRouteName(),
      nameAuto: !p.name,
      day: todayKey(),
      returnHome: p.endMode !== 'ULTIMA_PARADA',
      optimized: false,
      routeId: p.routeId || '',
      done: stops.filter(isDone),
      stops: stops.filter((x) => !isDone(x))
    };
    if (p.start && !(home && distM(home, p.start) < 30)) {
      home = { title: p.start.title, subtitle: p.start.subtitle || '', lat: p.start.lat, lng: p.start.lng, exact: true, adjusted: false, text: p.start.title };
    }
    saveHome();
    selectedId = null;
    routeName.value = route.name;
    returnHome.checked = route.returnHome;
    renderHome();
    commit();
    fitAll();
    return before;
  }

  async function offerImport(p) {
    const n = p.stops.length;
    if (!n) {
      toast('A rota que veio do celular está vazia.', { kind: 'bad', ms: 6000 });
      return false;
    }
    if (route.stops.length || route.done.length) {
      const ok = await confirmBox('Abrir a rota que veio do celular (' + plural(n, 'parada', 'paradas') + ')? A rota que está aqui será substituída.', 'Abrir', 'primary');
      if (!ok) return false;
    }
    const before = applyImport(p);
    const done = route.done.length;
    toast('Rota do celular aberta: ' + plural(n, 'parada', 'paradas') + (done ? ' (' + plural(done, 'já feita', 'já feitas') + ')' : '') + '.', {
      kind: 'good',
      action: 'Desfazer',
      ms: 9000,
      onAction: () => restoreSnapshot(before)
    });
    return true;
  }

  /*
   * Link que o celular manda pelo WhatsApp:
   *   https://erikbrasil.github.io/rota-do-oficial-app/#rota=RDO1:<base64url>
   * O que vem depois do "#" (o fragmento) fica só no navegador: ele nunca é enviado ao servidor
   * (GitHub Pages), então a rota não passa por ninguém. Depois de lido, sai do endereço.
   */
  async function checkHash() {
    const h = location.hash || '';
    const at = h.indexOf('rota=');
    if (at < 0) return;
    const raw = h.slice(at + 5);
    history.replaceState(null, '', location.pathname + location.search);
    let p;
    try {
      p = await RDOTransfer.decodeAnyText(raw);
    } catch (e) {
      toast('O link da rota veio incompleto ou estragado. Peça para mandar de novo.', { kind: 'bad', ms: 9000 });
      return;
    }
    await offerImport(p);
  }
  window.addEventListener('hashchange', checkHash);

  const receiveInput = $('#receiveInput');
  let receivePayload = null;
  let receiveSeq = 0;
  let receiveTimer = null;

  async function checkReceive() {
    const text = receiveInput.value;
    const seq = ++receiveSeq;
    const msg = $('#receiveMsg');
    receivePayload = null;
    $('#btnReceiveOpen').disabled = true;
    if (!text.trim()) { msg.textContent = ''; msg.className = 'receivemsg'; return; }
    try {
      const p = await RDOTransfer.decodeAnyText(text);
      if (seq !== receiveSeq) return;
      receivePayload = p;
      const done = p.stops.filter(isDone).length;
      msg.className = 'receivemsg ok';
      msg.textContent = '✓ Achei: ' + (p.name || 'rota sem nome') + ' · ' + plural(p.stops.length, 'parada', 'paradas') +
        (done ? ' (' + plural(done, 'já feita', 'já feitas') + ')' : '') + '.';
      $('#btnReceiveOpen').disabled = !p.stops.length;
    } catch (e) {
      if (seq !== receiveSeq) return;
      msg.className = 'receivemsg err';
      msg.textContent = 'Não achei uma rota neste texto. Confira se copiou a mensagem inteira.';
    }
  }

  async function openReceived() {
    if (!receivePayload) { await checkReceive(); if (!receivePayload) return; }
    const p = receivePayload;
    closeModal($('#receiveModal'));
    const ok = await offerImport(p);
    if (ok) receiveInput.value = '';
  }

  receiveInput.addEventListener('input', () => { clearTimeout(receiveTimer); receiveTimer = setTimeout(checkReceive, 250); });
  receiveInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); openReceived(); } });
  $('#btnReceiveOpen').addEventListener('click', openReceived);
  $('#btnReceive').addEventListener('click', () => {
    openModal($('#receiveModal'));
    $('#toast').hidden = true;
    checkReceive();
    receiveInput.focus();
    receiveInput.select();
  });

  // ================= Letra maior / menor =================

  function applyScale(scale) {
    if (!SCALES.includes(scale)) scale = 1;
    const changed = ui.scale !== scale;
    ui.scale = scale;
    document.documentElement.style.fontSize = (scale * 100) + '%';
    const i = SCALES.indexOf(scale);
    $('#fontDown').disabled = i <= 0;
    $('#fontUp').disabled = i >= SCALES.length - 1;
    $('#fontReset').classList.toggle('on', i === 0);
    $('.tslabel').innerHTML = 'Letra<small>' + Math.round(scale * 100) + '%</small>';
    $('.textsize').title = 'Tamanho da letra: ' + Math.round(scale * 100) + '%';
    if (changed) {
      saveUi();
      syncMarkers();
      scheduleMapResize();
      updateSticky();
      if (!$('#sendModal').hidden && transfer) showPart(qrIndex);
    }
  }
  $('#fontDown').addEventListener('click', () => applyScale(SCALES[Math.max(0, SCALES.indexOf(ui.scale) - 1)]));
  $('#fontUp').addEventListener('click', () => applyScale(SCALES[Math.min(SCALES.length - 1, SCALES.indexOf(ui.scale) + 1)]));
  $('#fontReset').addEventListener('click', () => applyScale(1));

  // ================= Divisória entre a lista e o mapa =================

  const layoutEl = $('.layout');
  const splitter = $('#splitter');
  let resizeRaf = 0;
  function scheduleMapResize() {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => map.invalidateSize({ pan: false }));
  }
  function applySplit(pct, save) {
    pct = Math.min(70, Math.max(30, Math.round(pct * 10) / 10));
    ui.split = pct;
    layoutEl.style.setProperty('--split', pct + '%');
    splitter.setAttribute('aria-valuenow', String(Math.round(pct)));
    if (save) saveUi();
    scheduleMapResize();
    updateSticky();
  }
  splitter.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add('drag');
    document.body.classList.add('splitting');
    const half = splitter.getBoundingClientRect().width / 2;
    const move = (ev) => {
      const r = layoutEl.getBoundingClientRect();
      applySplit(((ev.clientX - r.left - half) / r.width) * 100, false);
    };
    const up = () => {
      try { splitter.releasePointerCapture(e.pointerId); } catch (err) { /* já solto */ }
      splitter.removeEventListener('pointermove', move);
      splitter.removeEventListener('pointerup', up);
      splitter.removeEventListener('pointercancel', up);
      splitter.classList.remove('drag');
      document.body.classList.remove('splitting');
      saveUi();
      scheduleMapResize();
    };
    splitter.addEventListener('pointermove', move);
    splitter.addEventListener('pointerup', up);
    splitter.addEventListener('pointercancel', up);
  });
  splitter.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -2, ArrowRight: 2, Home: -100, End: 100 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    applySplit(ui.split + step, true);
  });
  splitter.addEventListener('dblclick', () => applySplit(40, true));

  // ================= Aviso rápido =================

  let toastTimer = null;
  let toastAction = null;
  function toast(text, opts) {
    opts = opts || {};
    const el = $('#toast');
    $('#toastText').textContent = text;
    el.className = 'toast' + (opts.kind ? ' ' + opts.kind : '');
    const btn = $('#toastAction');
    toastAction = opts.onAction || null;
    btn.hidden = !opts.onAction;
    btn.textContent = opts.action || 'Desfazer';
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; toastAction = null; }, opts.ms || 3500);
  }
  $('#toastAction').addEventListener('click', () => {
    const fn = toastAction;
    toastAction = null;
    $('#toast').hidden = true;
    if (fn) fn();
  });

  // ================= Ajuda =================

  const help = $('#help');
  help.open = !ui.helpSeen || (!route.stops.length && !home);
  help.addEventListener('toggle', () => {
    if (!help.open) { ui.helpSeen = true; saveUi(); }
  });
  const more = $('#moreData');
  more.open = !!ui.moreOpen;
  more.addEventListener('toggle', () => { ui.moreOpen = more.open; saveUi(); });

  $('#btnFit').addEventListener('click', fitAll);
  $('#btnOptimize').addEventListener('click', optimize);

  // ================= Outras abas/janelas do navegador =================

  window.addEventListener('storage', (e) => {
    if (e.key === KEY_ROUTE) {
      route = loadRoute();
      routeName.value = route.name;
      returnHome.checked = route.returnHome;
      renderList();
      syncMarkers();
      scheduleRoute();
    } else if (e.key === KEY_HOME) {
      home = loadHome();
      renderHome();
      syncMarkers();
      scheduleRoute();
    }
  });

  // ================= Início =================

  setTab(ui.tab === 'list' ? 'list' : 'one');
  applyScale(ui.scale);
  applySplit(ui.split, false);
  renderHome();
  renderList();
  syncMarkers();
  fitAll();
  scheduleRoute();
  saveRoute();
  if (!home) homeInput.focus({ preventScroll: true });
  else addrInput.focus({ preventScroll: true });
  checkHash();

  // Para conferência e testes (não muda nada).
  window.RotaApp = {
    state: () => JSON.parse(JSON.stringify({ route, home })),
    payload: buildRoutePayload,
    encode: () => RDOTransfer.encode(buildRoutePayload()),
    split: (pct) => applySplit(pct, true),
    parseAddress: parseAddress,
    geocode: geocode
  };
})();
