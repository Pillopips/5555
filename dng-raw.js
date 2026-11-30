/* ====================== REVELADOR DNG PROPIO (ProRAW) ======================
 * Lee la receta del propio archivo (matrices de color, BaselineExposure, ProfileGainTableMap, ProfileToneCurve)
 * y revela en coma flotante: color -> exposición base -> mapa de ganancia local -> curva de perfil -> sRGB.
 * Soporta DNG LinearRaw (3 canales, JPEG sin pérdida), como el ProRAW de iPhone. Lo demás lanza un error con
 * code === 'DNG_UNSUPPORTED' para que la app use LibRaw.
 * dngDevelop es autocontenida (se ejecuta tal cual dentro de un Worker).
 * opts: { maxPixels, maxSide (reducen por 2,3,4 en la decodificación), output: 'half' | 'u8' | 'info', previewSide: 256 }
 * Devuelve { width, height, data (Uint16Array de medias precisiones RGBA | Uint8ClampedArray RGBA), preview:{width,height,data}, meta }
 */
function dngDevelop(buf, opts) {
  'use strict';
  opts = opts || {};
  var maxPixels = opts.maxPixels || 1e12, maxSide = opts.maxSide || 1e9, output = opts.output || 'half', previewSide = opts.previewSide || 256;
  var t0 = Date.now();
  function fail(msg, code) { var e = new Error(msg); e.code = code || 'DNG_UNSUPPORTED'; throw e; }

  /* ---------- TIFF ---------- */
  var u8 = new Uint8Array(buf), dv = new DataView(buf), le;
  if (u8.length < 16) fail('Archivo demasiado pequeño');
  if (u8[0] === 0x49 && u8[1] === 0x49) le = true; else if (u8[0] === 0x4D && u8[1] === 0x4D) le = false; else fail('No es TIFF/DNG');
  if (dv.getUint16(2, le) !== 42) fail('No es un DNG clásico');
  var TS = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8 };
  function readIFD(off) {
    if (off <= 0 || off + 2 > u8.length) fail('IFD fuera del archivo');
    var n = dv.getUint16(off, le), tags = {};
    for (var i = 0; i < n; i++) {
      var p = off + 2 + i * 12, tag = dv.getUint16(p, le), typ = dv.getUint16(p + 2, le), cnt = dv.getUint32(p + 4, le);
      var sz = (TS[typ] || 1) * cnt;
      tags[tag] = { t: typ, n: cnt, o: sz <= 4 ? p + 8 : dv.getUint32(p + 8, le) };
    }
    return { tags: tags, next: dv.getUint32(off + 2 + n * 12, le) };
  }
  function vals(e) {
    if (!e) return null;
    var t = e.t, n = e.n, o = e.o, a, i;
    if (t === 2) { var s = ''; for (i = 0; i < n && u8[o + i]; i++) s += String.fromCharCode(u8[o + i]); return s; }
    a = new Array(n);
    for (i = 0; i < n; i++) {
      switch (t) {
        case 1: case 7: a[i] = u8[o + i]; break;
        case 6: a[i] = dv.getInt8(o + i); break;
        case 3: a[i] = dv.getUint16(o + 2 * i, le); break;
        case 8: a[i] = dv.getInt16(o + 2 * i, le); break;
        case 4: case 13: a[i] = dv.getUint32(o + 4 * i, le); break;
        case 9: a[i] = dv.getInt32(o + 4 * i, le); break;
        case 5: a[i] = dv.getUint32(o + 8 * i, le) / (dv.getUint32(o + 8 * i + 4, le) || 1); break;
        case 10: a[i] = dv.getInt32(o + 8 * i, le) / (dv.getInt32(o + 8 * i + 4, le) || 1); break;
        case 11: a[i] = dv.getFloat32(o + 4 * i, le); break;
        case 12: a[i] = dv.getFloat64(o + 8 * i, le); break;
        case 16: a[i] = dv.getUint32(o + 8 * i + (le ? 0 : 4), le); break;
        default: a[i] = 0;
      }
    }
    return a;
  }
  var ifd0 = readIFD(dv.getUint32(4, le));
  var cands = [ifd0];
  var subs = vals(ifd0.tags[330]) || [];
  for (var si = 0; si < subs.length; si++) cands.push(readIFD(subs[si]));
  var raw = null;
  for (var ci = 0; ci < cands.length; ci++) { var ph = vals(cands[ci].tags[262]); if (ph && (ph[0] === 34892 || ph[0] === 32803)) { raw = cands[ci]; break; } }
  if (!raw) fail('No hay datos RAW (LinearRaw/CFA) en el archivo');
  function T(tag) { return vals(raw.tags[tag]) || vals(ifd0.tags[tag]); }
  function has(tag) { return !!(raw.tags[tag] || ifd0.tags[tag]); }
  if (vals(raw.tags[262])[0] !== 34892) fail('DNG con mosaico de color (CFA): se revela con LibRaw');
  var comp = (vals(raw.tags[259]) || [0])[0];
  if (comp !== 7) fail('Compresión DNG no soportada (' + comp + ')');
  var W = vals(raw.tags[256])[0], H = vals(raw.tags[257])[0], NC = (vals(raw.tags[277]) || [1])[0];
  if (NC !== 3) fail('Se esperaban 3 canales');
  var warnings = [];
  if (has(51008) || has(51009) || has(51022)) warnings.push('El archivo trae correcciones de óptica (OpcodeList) que no se aplican.');
  if (has(50964) || has(50965)) fail('DNG con ForwardMatrix: no validado');
  var gmTag = raw.tags[52525] || ifd0.tags[52525];
  if (!gmTag) fail(has(52544) ? 'Mapa de ganancia v2 (52544): no soportado todavía' : 'Sin ProfileGainTableMap: no es un ProRAW');
  var curveV = T(50940);
  if (!curveV || curveV.length < 4) fail('Sin ProfileToneCurve: no es un ProRAW');

  /* ---------- receta ---------- */
  var CM1 = T(50721), CM2 = T(50722) || CM1; if (!CM1) fail('Sin ColorMatrix');
  var AB = T(50727) || [1, 1, 1], NEU = T(50728) || [1, 1, 1], BE = (T(50730) || [0])[0];
  var CC1 = T(50723), CC2 = T(50724) || CC1;
  var ILL = { 17: 2856, 18: 4874, 19: 6774, 20: 5503, 21: 6504, 22: 7504, 23: 5003 };
  var cct1 = ILL[(T(50778) || [17])[0]] || 2856, cct2 = ILL[(T(50779) || [21])[0]] || 6504;
  function mm(a, b) { var r = new Array(9); for (var i = 0; i < 3; i++) for (var j = 0; j < 3; j++) r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j]; return r; }
  function mv(a, v) { return [a[0] * v[0] + a[1] * v[1] + a[2] * v[2], a[3] * v[0] + a[4] * v[1] + a[5] * v[2], a[6] * v[0] + a[7] * v[1] + a[8] * v[2]]; }
  function inv(m) {
    var a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5], g = m[6], h = m[7], i = m[8];
    var A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g, det = a * A + b * B + c * C;
    return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
  }
  function lerpM(m1, m2, t) { var r = new Array(9); for (var i = 0; i < 9; i++) r[i] = m1[i] * t + m2[i] * (1 - t); return r; }
  var ABd = [AB[0], 0, 0, 0, AB[1], 0, 0, 0, AB[2]];
  function camM(t) { var m = lerpM(CM1, CM2, t); if (CC1) m = mm(lerpM(CC1, CC2, t), m); return mm(ABd, m); }
  var tw = 0.5, M, Xw, cct = 5000;
  for (var it = 0; it < 60; it++) {
    M = camM(tw); Xw = mv(inv(M), NEU);
    var s = Xw[0] + Xw[1] + Xw[2], x = Xw[0] / s, y = Xw[1] / s, nn = (x - 0.3320) / (0.1858 - y);
    cct = 449 * nn * nn * nn + 3525 * nn * nn + 6823.3 * nn + 5520.33;
    var tn = Math.min(1, Math.max(0, (1 / cct - 1 / cct2) / (1 / cct1 - 1 / cct2)));
    if (Math.abs(tn - tw) < 1e-9) { tw = tn; break; }
    tw = tn;
  }
  M = camM(tw); Xw = mv(inv(M), NEU); var wn = 1 / Xw[1]; Xw = [Xw[0] * wn, 1, Xw[2] * wn];
  var BR = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
  var D50 = [0.9642, 1, 0.8249], cs = mv(BR, Xw), cd = mv(BR, D50);
  var ada = mm(inv(BR), mm([cd[0] / cs[0], 0, 0, 0, cd[1] / cs[1], 0, 0, 0, cd[2] / cs[2]], BR));
  var X2PP = [1.3459433, -0.2556075, -0.0511118, -0.5445989, 1.5081673, 0.0205351, 0, 0, 1.2118128];
  var X2SRGB = [3.1338561, -1.6168667, -0.4906146, -0.9787684, 1.9161415, 0.0334540, 0.0719453, -0.2289914, 1.4052427];
  var C2PP = mm(X2PP, mm(ada, inv(M)));           // cámara -> ProPhoto lineal
  var PP2S = mm(X2SRGB, inv(X2PP));               // ProPhoto lineal -> sRGB lineal
  var expo = Math.pow(2, BE);

  /* mapa de ganancia (siempre big-endian) */
  var go = gmTag.o, gV = dv.getUint32(go, false), gH = dv.getUint32(go + 4, false);
  var spV = dv.getFloat64(go + 8, false), spH = dv.getFloat64(go + 16, false), orV = dv.getFloat64(go + 24, false), orH = dv.getFloat64(go + 32, false);
  var gN = dv.getUint32(go + 40, false), gw = [0, 0, 0, 0, 0];
  for (var q = 0; q < 5; q++) gw[q] = dv.getFloat32(go + 44 + 4 * q, false);
  if (gV < 1 || gH < 1 || gN < 2 || 64 + 4 * gV * gH * gN > gmTag.n + 8) fail('Mapa de ganancia con cabecera no válida');
  var G = new Float32Array(gV * gH * gN);
  for (var gi0 = 0; gi0 < G.length; gi0++) G[gi0] = dv.getFloat32(go + 64 + 4 * gi0, false);
  var gMin = Infinity, gMax = -Infinity;           // solo diagnóstico: rango de ganancias de la tabla leída del archivo
  for (var gi1 = 0; gi1 < G.length; gi1++) { var gv1 = G[gi1]; if (gv1 < gMin) gMin = gv1; if (gv1 > gMax) gMax = gv1; }

  /* LUT de la curva de perfil y de la codificación sRGB */
  var CN = 8192, CL = new Float32Array(CN + 2), cp = curveV, pi = 0, npts = cp.length >> 1;
  for (var ii = 0; ii <= CN; ii++) {
    var xx = ii / CN;
    while (pi < npts - 2 && cp[2 * (pi + 1)] < xx) pi++;
    var xa = cp[2 * pi], ya = cp[2 * pi + 1], xb = cp[2 * pi + 2], yb = cp[2 * pi + 3];
    var f0 = xb > xa ? (xx - xa) / (xb - xa) : 0; f0 = f0 < 0 ? 0 : f0 > 1 ? 1 : f0;
    CL[ii] = ya + (yb - ya) * f0;
  }
  CL[CN + 1] = CL[CN];
  var SN = 16384, SL = new Float32Array(SN + 2);
  for (var si2 = 0; si2 <= SN; si2++) { var lv = si2 / SN; SL[si2] = lv <= 0.0031308 ? 12.92 * lv : 1.055 * Math.pow(lv, 1 / 2.4) - 0.055; }
  SL[SN + 1] = SL[SN];

  /* ---------- decodificación: teselas / bandas de JPEG sin pérdida ---------- */
  var linTab = T(50712), bl = T(50714) || [0, 0, 0], wl = T(50717) || [65535, 65535, 65535];
  var blk = [bl[0], bl[bl.length > 1 ? 1 : 0], bl[bl.length > 2 ? 2 : 0]], wht = [wl[0], wl[wl.length > 1 ? 1 : 0], wl[wl.length > 2 ? 2 : 0]];
  var units = [], tOff, tLen, tw_, th_;
  if (raw.tags[324]) {
    tOff = vals(raw.tags[324]); tLen = vals(raw.tags[325]); tw_ = vals(raw.tags[322])[0]; th_ = vals(raw.tags[323])[0];
    var tpr = Math.ceil(W / tw_);
    for (var k = 0; k < tOff.length; k++) units.push({ o: tOff[k], n: tLen[k], x0: (k % tpr) * tw_, y0: Math.floor(k / tpr) * th_, w: tw_, h: th_ });
  } else if (raw.tags[273]) {
    tOff = vals(raw.tags[273]); tLen = vals(raw.tags[279]); var rps = (vals(raw.tags[278]) || [H])[0];
    for (var k2 = 0; k2 < tOff.length; k2++) units.push({ o: tOff[k2], n: tLen[k2], x0: 0, y0: k2 * rps, w: W, h: Math.min(rps, H - k2 * rps) });
  } else fail('Sin teselas ni bandas');
  var f = 1;
  for (; f <= 4; f++) { var okd = true; for (var u = 0; u < units.length; u++) if (units[u].x0 % f || units[u].y0 % f || units[u].w % f || units[u].h % f) { okd = false; break; } if (okd && Math.ceil(W / f) * Math.ceil(H / f) <= maxPixels && Math.ceil(W / f) <= maxSide && Math.ceil(H / f) <= maxSide) break; if (!okd) { f = 1; break; } }
  if (f > 4) f = 4;
  var dw = Math.floor(W / f), dh = Math.floor(H / f);
  var lin = new Uint16Array(dw * dh * 3);
  var tmpBits = new Uint8Array(1 << 16), tile = null;

  function decodeUnit(un) {
    var i = un.o, end = Math.min(u8.length, un.o + un.n), P = 0, Y = 0, X = 0, nf = 0, pred = 1, pt = 0, tsel = [0, 0, 0, 0], hts = {}, dri = 0;
    if (u8[i] !== 0xFF || u8[i + 1] !== 0xD8) fail('JPEG sin SOI');
    i += 2;
    while (i + 4 <= end) {
      if (u8[i] !== 0xFF) fail('Marcador JPEG no válido');
      var m = u8[i + 1], L = (u8[i + 2] << 8) | u8[i + 3], sg = i + 4;
      if (m === 0xC4) {
        var j = sg;
        while (j < i + 2 + L) {
          var id = u8[j] & 15, cnt = u8.subarray(j + 1, j + 17), tot = 0, ml = 0;
          for (var c = 0; c < 16; c++) { tot += cnt[c]; if (cnt[c]) ml = c + 1; }
          var lut = new Uint16Array(1 << ml), code = 0, sidx = j + 17;
          for (var ln = 1; ln <= 16; ln++) {
            for (var c2 = 0; c2 < cnt[ln - 1]; c2++) {
              var base = code << (ml - ln), span = 1 << (ml - ln), ent = (ln << 8) | u8[sidx++];
              for (var z = 0; z < span; z++) lut[base + z] = ent;
              code++;
            }
            code <<= 1;
          }
          hts[id] = { lut: lut, bits: ml };
          j += 17 + tot;
        }
      } else if (m === 0xC3) { P = u8[sg]; Y = (u8[sg + 1] << 8) | u8[sg + 2]; X = (u8[sg + 3] << 8) | u8[sg + 4]; nf = u8[sg + 5]; }
      else if (m === 0xC0 || m === 0xC1 || m === 0xC2 || m === 0xC9 || m === 0xCA) fail('JPEG no es sin pérdida (SOF' + (m & 15) + ')');
      else if (m === 0xDD) dri = (u8[sg] << 8) | u8[sg + 1];
      else if (m === 0xDA) {
        var ns = u8[sg];
        for (var kk = 0; kk < ns; kk++) tsel[kk] = u8[sg + 2 + 2 * kk] >> 4;
        pred = u8[sg + 1 + 2 * ns]; pt = u8[sg + 3 + 2 * ns] & 15; i += 2 + L; break;
      }
      i += 2 + L;
    }
    if (dri) fail('JPEG con reinicios no soportado');
    if (nf !== 3 || X !== un.w || Y !== un.h) fail('Dimensiones de tesela inesperadas');
    /* quitar relleno 0xFF00 */
    var ulen = 0, need = end - i;
    if (tmpBits.length < need) tmpBits = new Uint8Array(need + 16);
    for (var p = i; p < end;) {
      var b = u8[p];
      if (b === 0xFF) { var b2 = u8[p + 1]; if (b2 === 0) { tmpBits[ulen++] = 0xFF; p += 2; continue; } break; }
      tmpBits[ulen++] = b; p++;
    }
    var out = tile && tile.length >= X * Y * 3 ? tile : (tile = new Uint16Array(X * Y * 3));
    var acc = 0, nb = 0, pos = 0, init = 1 << (P - pt - 1), mask = 0xFFFF;
    var h0 = hts[tsel[0]], h1 = hts[tsel[1]], h2 = hts[tsel[2]];
    if (!h0 || !h1 || !h2) fail('Tablas Huffman ausentes');
    var hs = [h0, h1, h2], stride = X * 3;
    for (var yy = 0; yy < Y; yy++) {
      for (var xx2 = 0; xx2 < X; xx2++) {
        for (var cc = 0; cc < 3; cc++) {
          var idx = yy * stride + xx2 * 3 + cc, px;
          if (yy === 0 && xx2 === 0) px = init;
          else if (yy === 0) px = out[idx - 3];
          else if (xx2 === 0) px = out[idx - stride];
          else {
            var Ra = out[idx - 3], Rb = out[idx - stride], Rc = out[idx - stride - 3];
            switch (pred) { case 1: px = Ra; break; case 2: px = Rb; break; case 3: px = Rc; break; case 4: px = Ra + Rb - Rc; break; case 5: px = Ra + ((Rb - Rc) >> 1); break; case 6: px = Rb + ((Ra - Rc) >> 1); break; case 7: px = (Ra + Rb) >> 1; break; default: px = Ra; }
          }
          var ht = hs[cc], hb = ht.bits;
          while (nb < hb) { acc = ((acc << 8) | (pos < ulen ? tmpBits[pos] : 0)) >>> 0; pos++; nb += 8; }
          var e = ht.lut[(acc >>> (nb - hb)) & ((1 << hb) - 1)];
          var ln2 = e >> 8, sym = e & 255;
          if (!ln2) fail('Código Huffman no válido', 'DNG_CORRUPT');
          nb -= ln2; acc &= (1 << nb) - 1;
          var diff;
          if (sym === 0) diff = 0;
          else if (sym === 16) diff = 32768;
          else {
            while (nb < sym) { acc = ((acc << 8) | (pos < ulen ? tmpBits[pos] : 0)) >>> 0; pos++; nb += 8; }
            var v = acc >>> (nb - sym); nb -= sym; acc &= (1 << nb) - 1;
            diff = v < (1 << (sym - 1)) ? v - (1 << sym) + 1 : v;
          }
          out[idx] = (px + diff) & mask;
        }
      }
    }
    if (pos > ulen + 8) fail('Datos JPEG truncados', 'DNG_CORRUPT');
    /* linealizar y (si hace falta) reducir con media por bloques */
    var ff = f, ox = un.x0 / ff, oy = un.y0 / ff, bw = X / ff, bh = Y / ff, lt = linTab, ltn = lt ? lt.length - 1 : 0, ff2 = ff * ff;
    for (var by = 0; by < bh; by++) {
      for (var bx = 0; bx < bw; bx++) {
        var dx = ox + bx, dy = oy + by;
        if (dx >= dw || dy >= dh) continue;
        var di = (dy * dw + dx) * 3;
        for (var c3 = 0; c3 < 3; c3++) {
          var sum = 0;
          for (var sy = 0; sy < ff; sy++) for (var sx = 0; sx < ff; sx++) {
            var cv = out[((by * ff + sy) * X + (bx * ff + sx)) * 3 + c3];
            sum += lt ? lt[cv > ltn ? ltn : cv] : cv;
          }
          lin[di + c3] = ff2 === 1 ? sum : (sum / ff2 + 0.5) | 0;
        }
      }
    }
  }
  for (var un0 = 0; un0 < units.length; un0++) decodeUnit(units[un0]);
  var tDecode = Date.now() - t0;
  if (output === 'info') return { width: W, height: H, factor: f, meta: { decodeMs: tDecode } };

  /* ---------- revelado ---------- */
  var ori = (T(274) || [1])[0] || 1;
  var swap = ori >= 5, ow = swap ? dh : dw, oh = swap ? dw : dh;
  var half = output === 'half';
  var outBuf = half ? new Uint16Array(ow * oh * 4) : new Uint8ClampedArray(ow * oh * 4);
  var ps = Math.max(1, Math.ceil(Math.max(ow, oh) / previewSide)), pw = Math.ceil(ow / ps), ph = Math.ceil(oh / ps);
  var prev = new Uint8ClampedArray(pw * ph * 4);
  var f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
  function f2h(v) {
    f32[0] = v; var x = u32[0], sg2 = (x >>> 16) & 0x8000, e2 = ((x >>> 23) & 0xff) - 112, m2 = x & 0x7fffff;
    if (e2 <= 0) { if (e2 < -10) return sg2; m2 = (m2 | 0x800000) >> (1 - e2); return sg2 | ((m2 + 0x1000) >> 13); }
    if (e2 >= 31) return sg2 | 0x7bff;
    return sg2 | ((e2 << 10) + ((m2 + 0x1000) >> 13));
  }
  var c00 = C2PP[0], c01 = C2PP[1], c02 = C2PP[2], c10 = C2PP[3], c11 = C2PP[4], c12 = C2PP[5], c20 = C2PP[6], c21 = C2PP[7], c22 = C2PP[8];
  var s00 = PP2S[0], s01 = PP2S[1], s02 = PP2S[2], s10 = PP2S[3], s11 = PP2S[4], s12 = PP2S[5], s20 = PP2S[6], s21 = PP2S[7], s22 = PP2S[8];
  var kb0 = blk[0], kb1 = blk[1], kb2 = blk[2], ks0 = 1 / (wht[0] - blk[0]), ks1 = 1 / (wht[1] - blk[1]), ks2 = 1 / (wht[2] - blk[2]);
  var gw0 = gw[0], gw1 = gw[1], gw2 = gw[2], gw3 = gw[3], gw4 = gw[4], gN1 = gN - 1;
  /* columnas del mapa */
  var jA = new Int32Array(dw), jB = new Int32Array(dw), jF = new Float32Array(dw);
  for (var cx = 0; cx < dw; cx++) {
    var gj = ((cx + 0.5) / dw - orH) / spH; gj = gj < 0 ? 0 : gj > gH - 1 ? gH - 1 : gj;
    var jj = Math.min(Math.floor(gj), Math.max(gH - 2, 0)); jA[cx] = jj; jB[cx] = Math.min(jj + 1, gH - 1); jF[cx] = gj - jj;
  }
  var dither = !half, seed = 12345;
  var bpt = opts.blackPoint !== undefined ? opts.blackPoint : 0.0015;
  /* ---- Realce HDR (opcional, solo con hdrBoost): mapa de cuánto más brillante sería la versión HDR que la SDR, por bloques de 4x4.
         No toca la salida SDR. Receta propia (no es la de Apple): el mapa de ganancia comprime las luces (p. ej. ×0,16 en el blanco); en HDR se deshace parte de esa
         compresión (hasta 4×, dos pasos de luz) solo en la mitad clara de la escena (según el brillo de entrada del mapa), de modo que sombras y medios bajos quedan como en SDR. ---- */
  var hdrOn = !!opts.hdrBoost, hs = 4, hw = Math.ceil(ow / hs), hh = Math.ceil(oh / hs), HMAX = 4;
  var hsum = hdrOn ? new Float32Array(hw * hh) : null, hcnt = hdrOn ? new Uint16Array(hw * hh) : null;
  for (var ry = 0; ry < dh; ry++) {
    var gi = ((ry + 0.5) / dh - orV) / spV; gi = gi < 0 ? 0 : gi > gV - 1 ? gV - 1 : gi;
    var ia = Math.min(Math.floor(gi), Math.max(gV - 2, 0)), ib = Math.min(ia + 1, gV - 1), fi = gi - ia;
    var rowA = ia * gH, rowB = ib * gH;
    for (var rx = 0; rx < dw; rx++) {
      var li = (ry * dw + rx) * 3;
      var r0 = (lin[li] - kb0) * ks0, g0 = (lin[li + 1] - kb1) * ks1, b0 = (lin[li + 2] - kb2) * ks2;
      var pr = (c00 * r0 + c01 * g0 + c02 * b0) * expo, pg = (c10 * r0 + c11 * g0 + c12 * b0) * expo, pb = (c20 * r0 + c21 * g0 + c22 * b0) * expo;
      if (pr < 0) pr = 0; if (pg < 0) pg = 0; if (pb < 0) pb = 0;
      var mn = pr < pg ? (pr < pb ? pr : pb) : (pg < pb ? pg : pb), mx = pr > pg ? (pr > pb ? pr : pb) : (pg > pb ? pg : pb);
      var inp = gw0 * pr + gw1 * pg + gw2 * pb + gw3 * mn + gw4 * mx;
      inp = inp < 0 ? 0 : inp > 1 ? 1 : inp;
      var pos2 = inp * gN1, k0 = pos2 | 0; if (k0 > gN - 2) k0 = gN - 2; var fk = pos2 - k0;
      var ja = jA[rx], jb = jB[rx], fj = jF[rx];
      var o00 = (rowA + ja) * gN + k0, o01 = (rowA + jb) * gN + k0, o10 = (rowB + ja) * gN + k0, o11 = (rowB + jb) * gN + k0;
      var w00 = (1 - fi) * (1 - fj), w01 = (1 - fi) * fj, w10 = fi * (1 - fj), w11 = fi * fj;
      var gA = G[o00] * w00 + G[o01] * w01 + G[o10] * w10 + G[o11] * w11;
      var gB = G[o00 + 1] * w00 + G[o01 + 1] * w01 + G[o10 + 1] * w10 + G[o11 + 1] * w11;
      var gain = gA + (gB - gA) * fk;
      pr = pr * gain - bpt; pg = pg * gain - bpt; pb = pb * gain - bpt;     // punto negro tras el mapa de ganancia (ver bpt)
      var tq;
      tq = (pr < 0 ? 0 : pr > 1 ? 1 : pr) * CN; var tj = tq | 0; pr = CL[tj] + (CL[tj + 1] - CL[tj]) * (tq - tj);
      tq = (pg < 0 ? 0 : pg > 1 ? 1 : pg) * CN; tj = tq | 0; pg = CL[tj] + (CL[tj + 1] - CL[tj]) * (tq - tj);
      tq = (pb < 0 ? 0 : pb > 1 ? 1 : pb) * CN; tj = tq | 0; pb = CL[tj] + (CL[tj + 1] - CL[tj]) * (tq - tj);
      var sr = s00 * pr + s01 * pg + s02 * pb, sg3 = s10 * pr + s11 * pg + s12 * pb, sb = s20 * pr + s21 * pg + s22 * pb;
      tq = (sr < 0 ? 0 : sr > 1 ? 1 : sr) * SN; tj = tq | 0; var vr = SL[tj] + (SL[tj + 1] - SL[tj]) * (tq - tj);
      tq = (sg3 < 0 ? 0 : sg3 > 1 ? 1 : sg3) * SN; tj = tq | 0; var vg = SL[tj] + (SL[tj + 1] - SL[tj]) * (tq - tj);
      tq = (sb < 0 ? 0 : sb > 1 ? 1 : sb) * SN; tj = tq | 0; var vb = SL[tj] + (SL[tj + 1] - SL[tj]) * (tq - tj);
      var ox2, oy2;
      switch (ori) {
        case 2: ox2 = dw - 1 - rx; oy2 = ry; break; case 3: ox2 = dw - 1 - rx; oy2 = dh - 1 - ry; break; case 4: ox2 = rx; oy2 = dh - 1 - ry; break;
        case 5: ox2 = ry; oy2 = rx; break; case 6: ox2 = dh - 1 - ry; oy2 = rx; break; case 7: ox2 = dh - 1 - ry; oy2 = dw - 1 - rx; break;
        case 8: ox2 = ry; oy2 = dw - 1 - rx; break; default: ox2 = rx; oy2 = ry;
      }
      var oi = (oy2 * ow + ox2) * 4;
      if (hdrOn) {
        var rp = 1 / gain; if (rp > HMAX) rp = HMAX;
        var hbi = ((oy2 / hs) | 0) * hw + ((ox2 / hs) | 0);
        hcnt[hbi]++;
        if (rp > 1.002) {
          var wv = (inp - 0.06) / 0.2; wv = wv < 0 ? 0 : wv > 1 ? 1 : wv; wv = wv * wv * (3 - 2 * wv);      // peso por el brillo de la escena (entrada del mapa de ganancia)
          if (wv > 0) hsum[hbi] += wv * Math.log(rp) * 1.4426950408889634;
        }
      }
      if (half) { outBuf[oi] = f2h(vr); outBuf[oi + 1] = f2h(vg); outBuf[oi + 2] = f2h(vb); outBuf[oi + 3] = 0x3C00; }
      else {
        seed = (seed * 1664525 + 1013904223) >>> 0; var d1 = ((seed >>> 8) & 255) / 255; seed = (seed * 1664525 + 1013904223) >>> 0; var d2 = ((seed >>> 8) & 255) / 255; var dd = d1 + d2 - 1;
        outBuf[oi] = vr * 255 + 0.5 + dd * 0.5; outBuf[oi + 1] = vg * 255 + 0.5 + dd * 0.5; outBuf[oi + 2] = vb * 255 + 0.5 + dd * 0.5; outBuf[oi + 3] = 255;
      }
      if (ox2 % ps === 0 && oy2 % ps === 0) { var pi2 = ((oy2 / ps) * pw + ox2 / ps) * 4; prev[pi2] = vr * 255 + 0.5; prev[pi2 + 1] = vg * 255 + 0.5; prev[pi2 + 2] = vb * 255 + 0.5; prev[pi2 + 3] = 255; }
    }
  }
  var boost = null;
  if (hdrOn) {
    var bd = new Uint8Array(hw * hh), nb = 0, sumEnc = 0;
    for (var bi2 = 0; bi2 < bd.length; bi2++) {
      var lv = hcnt[bi2] ? hsum[bi2] / hcnt[bi2] : 0;      // media del log2 del realce en el bloque (0 .. 2)
      var en = Math.round(Math.min(1, Math.max(0, lv / 2)) * 255); bd[bi2] = en; if (en > 13) nb++; sumEnc += en;
    }
    boost = { width: hw, height: hh, data: bd, maxLog2: 2, frac: nb / bd.length, meanEnc: sumEnc / bd.length };
  }
  var mk = vals(ifd0.tags[271]), md = vals(ifd0.tags[272]);
  return {
    boost: boost,
    width: ow, height: oh, data: outBuf, half: half,
    preview: { width: pw, height: ph, data: prev },
    meta: {
      make: mk || '', model: md || '', baselineEV: BE, cct: Math.round(cct), factor: f, sourceWidth: W, sourceHeight: H, orientation: ori,
      gainMap: gV + 'x' + gH, warnings: warnings, decodeMs: tDecode, totalMs: Date.now() - t0,
      /* solo diagnóstico: valores leídos del archivo / de la ejecución, no esperados */
      diag: {
        inputBytes: buf.byteLength, photometric: vals(raw.tags[262])[0], compression: comp, channels: NC, units: units.length,
        linearRaw: vals(raw.tags[262])[0] === 34892, gainMapDims: [gV, gH, gN], gainMin: gMin, gainMax: gMax,
        decodedSize: [dw, dh], outputKind: half ? 'half' : 'u8', blackPoint: bpt
      }
    }
  };
}

/* ---------- envoltorio para la página: Worker con respaldo en el hilo principal ---------- */
var DngRaw = (function () {
  var url = null;
  function workerUrl() {
    if (url) return url;
    var src = 'var dngDevelop=' + dngDevelop.toString() + ';' +
      'onmessage=function(e){var d=e.data;try{var r=dngDevelop(d.buffer,d.opts);var tr=[r.data.buffer,r.preview.data.buffer];if(r.boost)tr.push(r.boost.data.buffer);postMessage({ok:r},tr);}catch(err){postMessage({err:String(err&&err.message||err),code:err&&err.code||""});}};';
    url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    return url;
  }
  function looksLikeDng(u8) {
    if (u8.length < 8) return false;
    var le = u8[0] === 0x49 && u8[1] === 0x49, be = u8[0] === 0x4D && u8[1] === 0x4D;
    if (!le && !be) return false;
    return (le ? (u8[2] === 42 && u8[3] === 0) : (u8[2] === 0 && u8[3] === 42));
  }
  /** Revela un DNG compatible. Rechaza con .code === 'DNG_UNSUPPORTED' si no lo es (usar LibRaw). */
  function develop(arrayBuffer, opts) {
    return new Promise(function (resolve, reject) {
      var mkErr = function (m, c) { var e = new Error(m); e.code = c || 'DNG_UNSUPPORTED'; return e; };
      if (!looksLikeDng(new Uint8Array(arrayBuffer, 0, Math.min(8, arrayBuffer.byteLength)))) { reject(mkErr('No es TIFF/DNG')); return; }
      var w = null;
      try { w = new Worker(workerUrl()); } catch (e) { w = null; }
      if (!w) { try { var r0 = dngDevelop(arrayBuffer, opts); r0.meta.diag.runner = 'hilo principal (sin Worker)'; resolve(r0); } catch (e2) { reject(e2); } return; }
      w.onmessage = function (ev) { w.terminate(); if (ev.data.ok) { ev.data.ok.meta.diag.runner = 'Worker'; resolve(ev.data.ok); } else reject(mkErr(ev.data.err, ev.data.code || 'DNG_UNSUPPORTED')); };
      w.onerror = function (ev) { w.terminate(); reject(mkErr('Error en el revelador DNG: ' + (ev && ev.message || ''), 'DNG_ERROR')); };
      w.postMessage({ buffer: arrayBuffer, opts: opts }, [arrayBuffer]);
    });
  }
  return { develop: develop, looksLikeDng: looksLikeDng };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = { dngDevelop: dngDevelop };
