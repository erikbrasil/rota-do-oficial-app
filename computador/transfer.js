/*
 * Rota do Oficial no computador - formato de transferência para o celular (RDO1).
 *
 * Texto (UTF-8, linhas separadas por "\n"):
 *   RDO1
 *   N\t<nome da rota>
 *   I\t<id da rota no celular>                     (opcional: só se a rota veio do celular)
 *   S\t<lat>\t<lng>\t<título>\t<subtítulo>          (só se houver casa)
 *   E\t<VOLTAR_INICIO | ULTIMA_PARADA>
 *   P\t<título>\t<subtítulo>\t<lat>\t<lng>\t<fixo>\t<destinatário>\t<processo>\t<tipo>\t<telefone>\t<observação>\t<id da parada>\t<situação>
 *
 * Os dois últimos campos de P são opcionais (quem lê aceita 11 ou 13 campos). Esta página sempre escreve 13:
 * id da parada = 8 primeiros caracteres do id da parada no celular (vazio se foi criada aqui);
 * situação = PENDENTE | CUMPRIDO | NEGATIVO | RETORNAR (vazio = PENDENTE), devolvida igual ao que veio.
 *
 * Compressão: deflate-raw (RFC 1951, sem cabeçalho zlib).
 * QR: Base45 (RFC 9285) em pedaços de até 1000 caracteres, cada um "RDO:<ID>:<k>/<n>:<pedaço>".
 * Texto único (WhatsApp): "RDO1:" + base64url (RFC 4648 §5, sem "=").
 */
(function (global) {
  'use strict';

  var B45 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
  var ID_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  var PIECE = 1000;

  /** Tira tab, CR e LF (vira um espaço) e as pontas em branco. */
  function clean(v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/[\t\r\n]+/g, ' ').trim();
  }

  function hasCoord(lat, lng) {
    return typeof lat === 'number' && typeof lng === 'number' && isFinite(lat) && isFinite(lng);
  }

  /** 6 casas decimais com ponto, ou vazio. */
  function coord(v) {
    return (typeof v === 'number' && isFinite(v)) ? v.toFixed(6) : '';
  }

  /**
   * route = {
   *   name, routeId, endMode: 'VOLTAR_INICIO' | 'ULTIMA_PARADA',
   *   start: {lat, lng, title, subtitle} | null,
   *   stops: [{title, subtitle, lat, lng, fixed, recipient, process, type, phone, notes, stopId, status}]
   * }
   */
  function buildPlainText(route) {
    var lines = ['RDO1', 'N\t' + clean(route.name)];
    if (clean(route.routeId)) lines.push('I\t' + clean(route.routeId));
    var s = route.start;
    if (s && hasCoord(s.lat, s.lng)) {
      lines.push(['S', coord(s.lat), coord(s.lng), clean(s.title), clean(s.subtitle)].join('\t'));
    }
    lines.push('E\t' + (route.endMode === 'ULTIMA_PARADA' ? 'ULTIMA_PARADA' : 'VOLTAR_INICIO'));
    (route.stops || []).forEach(function (p) {
      var located = hasCoord(p.lat, p.lng);
      lines.push([
        'P',
        clean(p.title),
        clean(p.subtitle),
        located ? coord(p.lat) : '',
        located ? coord(p.lng) : '',
        (p.fixed && located) ? '1' : '0',
        clean(p.recipient),
        clean(p.process),
        clean(p.type),
        clean(p.phone),
        clean(p.notes),
        clean(p.stopId),
        clean(p.status)
      ].join('\t'));
    });
    return lines.join('\n');
  }

  function utf8(text) {
    return new TextEncoder().encode(text);
  }

  function streamBytes(bytes, transform) {
    var stream = new Blob([bytes]).stream().pipeThrough(transform);
    return new Response(stream).arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
  }

  function deflateRaw(bytes) {
    return streamBytes(bytes, new CompressionStream('deflate-raw'));
  }

  function inflateRaw(bytes) {
    return streamBytes(bytes, new DecompressionStream('deflate-raw'));
  }

  function base45Encode(bytes) {
    var out = '';
    var i = 0;
    for (; i + 1 < bytes.length; i += 2) {
      var n = bytes[i] * 256 + bytes[i + 1];
      var c = n % 45;
      var d = Math.floor(n / 45) % 45;
      var e = Math.floor(n / 2025);
      out += B45.charAt(c) + B45.charAt(d) + B45.charAt(e);
    }
    if (i < bytes.length) {
      var m = bytes[i];
      out += B45.charAt(m % 45) + B45.charAt(Math.floor(m / 45));
    }
    return out;
  }

  function base45Decode(text) {
    var out = [];
    for (var i = 0; i < text.length; i += 3) {
      var chunk = text.substr(i, 3);
      var v = [];
      for (var j = 0; j < chunk.length; j++) {
        var k = B45.indexOf(chunk.charAt(j));
        if (k < 0) throw new Error('Base45 inválido');
        v.push(k);
      }
      if (v.length === 3) {
        var n = v[0] + v[1] * 45 + v[2] * 2025;
        if (n > 65535) throw new Error('Base45 inválido');
        out.push(n >> 8, n & 255);
      } else if (v.length === 2) {
        var m = v[0] + v[1] * 45;
        if (m > 255) throw new Error('Base45 inválido');
        out.push(m);
      } else {
        throw new Error('Base45 inválido');
      }
    }
    return new Uint8Array(out);
  }

  function base64url(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function base64urlDecode(text) {
    var b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function randomId() {
    var bytes = new Uint8Array(4);
    (global.crypto || global.msCrypto).getRandomValues(bytes);
    var id = '';
    for (var i = 0; i < 4; i++) id += ID_CHARS.charAt(bytes[i] % 36);
    return id;
  }

  /** Pedaços seguidos de no máximo 1000 letras, todos do mesmo tamanho (os QR ficam iguais, mais fáceis de ler). */
  function splitPieces(b45) {
    var n = Math.max(1, Math.ceil(b45.length / PIECE));
    var size = Math.ceil(b45.length / n) || PIECE;
    var pieces = [];
    for (var i = 0; i < b45.length; i += size) pieces.push(b45.slice(i, i + size));
    if (!pieces.length) pieces.push('');
    return pieces;
  }

  /**
   * Monta tudo o que vai para o celular.
   * Devolve {plain, compressed, base45, id, qrTexts: [...], text: 'RDO1:...'}.
   */
  function encode(route, id) {
    var plain = buildPlainText(route);
    return deflateRaw(utf8(plain)).then(function (compressed) {
      var b45 = base45Encode(compressed);
      var tid = id || randomId();
      var pieces = splitPieces(b45);
      var n = pieces.length;
      var qrTexts = pieces.map(function (p, k) {
        return 'RDO:' + tid + ':' + (k + 1) + '/' + n + ':' + p;
      });
      return {
        plain: plain,
        compressed: compressed,
        base45: b45,
        id: tid,
        qrTexts: qrTexts,
        text: 'RDO1:' + base64url(compressed)
      };
    });
  }

  function num(v) {
    var t = String(v === undefined ? '' : v).trim();
    if (!t) return null;
    var n = Number(t);
    return isFinite(n) ? n : null;
  }

  /**
   * Lê o texto simples (o contrário de buildPlainText). Aceita linhas com \r\n, linha em branco no fim,
   * P com 11 ou 13 campos e tipos de linha desconhecidos (ignorados). Devolve null se não for RDO1.
   */
  function parsePlainText(text) {
    var lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    if ((lines[0] || '').trim() !== 'RDO1') return null;
    var out = { name: '', routeId: '', start: null, endMode: 'VOLTAR_INICIO', stops: [] };
    for (var i = 1; i < lines.length; i++) {
      var line = lines[i];
      if (!line.trim()) continue;
      var f = line.split('\t');
      var at = function (k) { return (f[k] === undefined ? '' : f[k]).trim(); };
      var lat;
      var lng;
      switch (f[0]) {
        case 'N': out.name = at(1); break;
        case 'I': out.routeId = at(1); break;
        case 'E': out.endMode = at(1) === 'ULTIMA_PARADA' ? 'ULTIMA_PARADA' : 'VOLTAR_INICIO'; break;
        case 'S':
          lat = num(at(1));
          lng = num(at(2));
          if (lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
            out.start = { lat: lat, lng: lng, title: at(3) || 'Saída', subtitle: at(4) };
          }
          break;
        case 'P':
          if (!at(1)) break;
          lat = num(at(3));
          lng = num(at(4));
          var ok = lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
          out.stops.push({
            title: at(1), subtitle: at(2),
            lat: ok ? lat : null, lng: ok ? lng : null,
            fixed: ok && at(5) === '1',
            recipient: at(6), process: at(7), type: at(8), phone: at(9), notes: at(10),
            stopId: at(11), status: at(12)
          });
          break;
        default: break;
      }
    }
    return out;
  }

  /**
   * Acha "RDO1:<base64url>" num texto colado: o link inteiro (".../#rota=RDO1:..."), só o texto,
   * com palavras em volta ou quebrado em várias linhas. Devolve as tentativas, da mais provável para a menos.
   * Cada tentativa: {text, joined}; joined = veio de juntar linhas (pode ter grudado o começo da palavra seguinte).
   */
  function findTextCandidates(input) {
    var raw = String(input || '');
    var variants = [raw];
    try { variants.push(decodeURIComponent(raw)); } catch (e) { /* % solto: ignora */ }
    variants.push(raw.replace(/%3A/gi, ':'));
    var out = [];
    var seen = {};
    var add = function (t, joined) { if (t && !seen[t]) { seen[t] = 1; out.push({ text: t, joined: joined }); } };
    variants.forEach(function (v) {
      var re = /RDO1:([A-Za-z0-9_-]{8,})/g;
      var m;
      while ((m = re.exec(v))) add('RDO1:' + m[1], false);
    });
    variants.forEach(function (v) {
      var m = /RDO1:([A-Za-z0-9_-]{8,})/.exec(v.replace(/\s+/g, ''));
      if (m) add('RDO1:' + m[1], true);
    });
    return out;
  }

  /** Do texto colado (ou do pedaço do link) para a rota já lida. Rejeita se nada servir. */
  function decodeAnyText(input) {
    var tries = [];
    findTextCandidates(input).forEach(function (c) {
      tries.push(c.text);
      // linhas juntadas: a palavra da linha seguinte pode ter grudado no fim; tenta tirar até 40 letras
      if (c.joined) for (var k = 1; k <= 40 && c.text.length - k > 12; k++) tries.push(c.text.slice(0, c.text.length - k));
    });
    var i = 0;
    var next = function () {
      if (i >= tries.length) return Promise.reject(new Error('Não achei uma rota neste texto.'));
      var t = tries[i++];
      return decodeText(t).then(function (plain) {
        var r = parsePlainText(plain);
        if (!r) throw new Error('não é RDO1');
        return r;
      }).catch(next);
    };
    return next();
  }

  /** Volta do QR (todas as partes, em qualquer ordem) para o texto simples. Usado na conferência. */
  function decodeQrTexts(texts) {
    var parts = [];
    var total = 0;
    var tid = null;
    texts.forEach(function (t) {
      var m = /^RDO:([0-9A-Z]{4}):(\d+)\/(\d+):([\s\S]*)$/.exec(t);
      if (!m) throw new Error('Parte inválida');
      if (tid && tid !== m[1]) throw new Error('Partes de envios diferentes');
      tid = m[1];
      total = +m[3];
      parts[+m[2] - 1] = m[4];
    });
    for (var i = 0; i < total; i++) if (parts[i] === undefined) throw new Error('Falta a parte ' + (i + 1));
    return inflateRaw(base45Decode(parts.join(''))).then(function (b) { return new TextDecoder().decode(b); });
  }

  /** Volta do texto "RDO1:..." para o texto simples. Usado na conferência. */
  function decodeText(text) {
    var m = /^RDO1:([A-Za-z0-9_-]+)$/.exec(String(text).trim());
    if (!m) return Promise.reject(new Error('Texto inválido'));
    var bytes;
    try { bytes = base64urlDecode(m[1]); } catch (e) { return Promise.reject(e); }
    return inflateRaw(bytes).then(function (b) { return new TextDecoder('utf-8', { fatal: true }).decode(b); });
  }

  global.RDOTransfer = {
    clean: clean,
    buildPlainText: buildPlainText,
    deflateRaw: deflateRaw,
    inflateRaw: inflateRaw,
    base45Encode: base45Encode,
    base45Decode: base45Decode,
    base64url: base64url,
    base64urlDecode: base64urlDecode,
    randomId: randomId,
    encode: encode,
    decodeQrTexts: decodeQrTexts,
    decodeText: decodeText,
    parsePlainText: parsePlainText,
    findTextCandidates: findTextCandidates,
    decodeAnyText: decodeAnyText
  };
})(window);
