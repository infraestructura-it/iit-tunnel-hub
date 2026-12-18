'use strict';
// Piezas del Tablero estilo KPI (v2.8), comunes al Tablero, a Telemetría y a la franja del panel:
// medidor (gauge), número grande con variación, lista de barras, gráfica de líneas y la forma automática
// de mostrar cada métrica. Todo en SVG propio, sin librerías. Expone window.IITKpi.

(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const COLORS = { ok: '#34f5a4', warn: '#fbbf24', crit: '#fb7185', info: '#22d3ee', off: '#4f5d73' };
  const FLAG = /(^|\.)(bajo|baja|alarma|alerta|falla)_[a-z0-9_]*$/;
  const isNum = (v) => v != null && v !== '' && Number.isFinite(Number(v));

  /** Número con formato colombiano: miles con punto, hasta 2 decimales. */
  function num(v, dec = 2) {
    if (!isNum(v)) return '—';
    const n = Number(v);
    const a = Math.abs(n);
    const d = a >= 1000 ? 0 : a >= 100 ? Math.min(dec, 1) : dec;
    return n.toLocaleString('es-CO', { maximumFractionDigits: d });
  }

  /** Duración legible: 45 s, 12 min, 3,5 h, 2 d. */
  function dur(sec) {
    if (!isNum(sec)) return '—';
    const s = Math.max(0, Number(sec));
    if (s < 60) return `${Math.round(s)} s`;
    if (s < 3600) return `${Math.round(s / 60)} min`;
    if (s < 86400) return `${num(s / 3600, 1)} h`;
    return `${num(s / 86400, 1)} d`;
  }
  /** Igual que dur() pero partido en número y unidad (para los números grandes). */
  function durParts(sec) {
    const t = dur(sec);
    const i = t.lastIndexOf(' ');
    return i < 0 ? [t, ''] : [t.slice(0, i), t.slice(i + 1)];
  }

  /**
   * Variación contra un valor anterior. better: 'up' (subir es bueno) | 'down' | 'none'.
   * mode: 'rel' (porcentaje relativo) | 'abs' (diferencia en la unidad) | 'pp' (puntos porcentuales).
   */
  function delta(cur, prev, { better = 'up', mode = 'rel', vs = 'vs. ayer', unit = '' } = {}) {
    if (!isNum(cur) || !isNum(prev)) return `<span class="kd none">— ${esc(vs)}</span>`;
    const c = Number(cur); const p = Number(prev);
    let d; let txt;
    if (mode === 'rel') {
      if (p === 0) return c === 0 ? `<span class="kd none">= ${esc(vs)}</span>` : `<span class="kd ${better === 'down' ? 'bad' : better === 'up' ? 'good' : 'none'}">▲ nuevo ${esc(vs)}</span>`;
      d = ((c - p) / Math.abs(p)) * 100; txt = `${num(Math.abs(d), 0)} %`;
    } else {
      d = c - p; txt = mode === 'pp' ? `${num(Math.abs(d), 1)} pts` : `${num(Math.abs(d))}${unit ? ' ' + unit : ''}`;
    }
    if (Math.abs(d) < 1e-9) return `<span class="kd none">= ${esc(vs)}</span>`;
    const upward = d > 0;
    const cls = better === 'none' ? 'none' : (upward === (better === 'up') ? 'good' : 'bad');
    return `<span class="kd ${cls}">${upward ? '▲' : '▼'} ${txt} ${esc(vs)}</span>`;
  }

  // ---------- medidor ----------

  const A0 = -120; const A1 = 120; // grados desde las 12, en sentido horario
  const pt = (cx, cy, r, a) => [cx + r * Math.sin((a * Math.PI) / 180), cy - r * Math.cos((a * Math.PI) / 180)];
  function arc(cx, cy, r, a, b) {
    if (b - a < 0.01) return '';
    const [x0, y0] = pt(cx, cy, r, a); const [x1, y1] = pt(cx, cy, r, b);
    return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  }

  /** Zonas de color del medidor a partir de los umbrales (aviso/crítico, por arriba y por abajo). */
  function zones(lo, hi, t = {}) {
    const z = [];
    const clamp = (v) => Math.min(hi, Math.max(lo, v));
    if (isNum(t.critLow)) z.push([lo, clamp(t.critLow), 'crit']);
    if (isNum(t.warnLow)) z.push([isNum(t.critLow) ? clamp(t.critLow) : lo, clamp(t.warnLow), 'warn']);
    if (isNum(t.warnHigh)) z.push([clamp(t.warnHigh), isNum(t.critHigh) ? clamp(t.critHigh) : hi, 'warn']);
    if (isNum(t.critHigh)) z.push([clamp(t.critHigh), hi, 'crit']);
    // lo que queda sin zona es el rango normal (verde), solo si hay algún umbral
    if (z.length) {
      const okFrom = isNum(t.warnLow) ? clamp(t.warnLow) : isNum(t.critLow) ? clamp(t.critLow) : lo;
      const okTo = isNum(t.warnHigh) ? clamp(t.warnHigh) : isNum(t.critHigh) ? clamp(t.critHigh) : hi;
      if (okTo > okFrom) z.push([okFrom, okTo, 'ok']);
    }
    return z.filter(([a, b]) => b > a);
  }

  /**
   * Medidor de 240°. o: {value, min, max, unit, status, thresholds, label, decimals, size, text (valor ya formateado)}
   */
  function gauge(o) {
    const lo = Number(o.min ?? 0); let hi = Number(o.max ?? 100);
    if (!(hi > lo)) hi = lo + 1;
    const v = isNum(o.value) ? Number(o.value) : null;
    const frac = v == null ? 0 : Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
    const ang = (x) => A0 + ((Math.min(hi, Math.max(lo, x)) - lo) / (hi - lo)) * (A1 - A0);
    const cx = 100; const cy = 92; const r = 70;
    const st = o.status && COLORS[o.status] ? o.status : 'info';
    const col = v == null ? COLORS.off : COLORS[st];
    const zs = zones(lo, hi, o.thresholds || {}).map(([a, b, k]) => `<path d="${arc(cx, cy, r + 13, ang(a), ang(b))}" stroke="${COLORS[k]}" stroke-width="4" fill="none" opacity=".9"/>`).join('');
    const va = A0 + frac * (A1 - A0);
    const [nx, ny] = pt(cx, cy, r - 16, va);
    const [lx, ly] = pt(cx, cy, r + 2, A0); const [rx, ry] = pt(cx, cy, r + 2, A1);
    const txt = o.text ?? (v == null ? '—' : num(v, o.decimals ?? 1));
    return `<svg class="kg" viewBox="0 0 200 172" role="img" aria-label="${esc(o.label || 'Medidor')}: ${esc(txt)} ${esc(o.unit || '')}">
      <path d="${arc(cx, cy, r, A0, A1)}" stroke="#1e2a3b" stroke-width="14" fill="none" stroke-linecap="round"/>
      ${v == null ? '' : `<path d="${arc(cx, cy, r, A0, va)}" stroke="${col}" stroke-width="14" fill="none" stroke-linecap="round"/>`}
      ${zs}
      ${v == null ? '' : `<line x1="${cx}" y1="${cy}" x2="${nx.toFixed(2)}" y2="${ny.toFixed(2)}" stroke="#e8eef7" stroke-width="5" stroke-linecap="round"/><circle cx="${cx}" cy="${cy}" r="8" fill="#e8eef7"/>`}
      <text x="${lx.toFixed(1)}" y="${(ly + 12).toFixed(1)}" class="kg-lim" text-anchor="middle">${esc(num(lo))}</text>
      <text x="${rx.toFixed(1)}" y="${(ry + 12).toFixed(1)}" class="kg-lim" text-anchor="middle">${esc(num(hi))}</text>
      <text x="${cx}" y="167" class="kg-val" text-anchor="middle">${esc(txt)}<tspan class="kg-unit" dx="3">${esc(o.unit || '')}</tspan></text>
    </svg>`;
  }

  // ---------- número grande ----------

  function big({ value, unit = '', label = '', sub = '', cls = '' }) {
    return `<div class="kb ${cls}"><div class="kb-val">${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ''}</div>${label ? `<div class="kb-lbl">${esc(label)}</div>` : ''}${sub ? `<div class="kb-sub">${sub}</div>` : ''}</div>`;
  }

  // ---------- lista de barras ----------

  /** items: [{label, n, color?, title?, href?}] */
  function bars(items, { empty = 'Sin datos', max = null } = {}) {
    if (!items.length) return `<div class="kempty">${esc(empty)}</div>`;
    const top = max ?? Math.max(1, ...items.map((x) => x.n));
    return `<ul class="kbars">${items.map((x) => `<li${x.title ? ` title="${esc(x.title)}"` : ''}>
      <div class="kbars-row"><span>${esc(x.label)}</span><b>${esc(num(x.n, 1))}</b></div>
      <div class="kbars-track"><i style="width:${Math.max(x.n ? 2 : 0, Math.min(100, (x.n / top) * 100)).toFixed(1)}%;${x.color ? `background:${esc(x.color)}` : ''}"></i></div></li>`).join('')}</ul>`;
  }

  // ---------- gráfica de líneas ----------

  /** labels: textos del eje X; series: [{name, color, values (null = sin dato)}] */
  function lines({ labels, series, height = 220, unit = '', min = null, max = null }) {
    const W = 640; const H = height; const pad = { l: 42, r: 12, t: 30, b: 26 };
    const vals = series.flatMap((s) => s.values).filter(isNum).map(Number);
    if (!vals.length) return '<div class="kempty">Todavía no hay datos para graficar.</div>';
    let lo = min ?? Math.min(0, ...vals); let hi = max ?? Math.max(...vals);
    if (hi <= lo) hi = lo + 1;
    // escala "redonda"
    const raw = (hi - lo) / 4; const mag = 10 ** Math.floor(Math.log10(raw)); const stepY = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((k) => k >= raw) || raw;
    if (max == null) hi = Math.ceil(hi / stepY) * stepY;
    if (min == null) lo = Math.floor(lo / stepY) * stepY;
    const n = labels.length;
    const sx = (i) => pad.l + (n === 1 ? (W - pad.l - pad.r) / 2 : (i / (n - 1)) * (W - pad.l - pad.r));
    const sy = (v) => H - pad.b - ((v - lo) / (hi - lo)) * (H - pad.t - pad.b);
    const g = [];
    for (let v = lo; v <= hi + 1e-9; v += stepY) {
      const y = sy(v).toFixed(1);
      g.push(`<line x1="${pad.l}" x2="${W - pad.r}" y1="${y}" y2="${y}" stroke="#1b2838"/><text x="${pad.l - 8}" y="${(+y + 4).toFixed(1)}" class="kl-ax" text-anchor="end">${esc(num(v, 1))}</text>`);
    }
    labels.forEach((l, i) => g.push(`<text x="${sx(i).toFixed(1)}" y="${H - 6}" class="kl-ax" text-anchor="${n > 1 && i === 0 ? 'start' : n > 1 && i === n - 1 ? 'end' : 'middle'}">${esc(l)}</text>`));
    const paths = series.map((s) => {
      let d = ''; let pen = false; const dots = [];
      s.values.forEach((v, i) => {
        if (!isNum(v)) { pen = false; return; }
        d += `${pen ? 'L' : 'M'}${sx(i).toFixed(1)} ${sy(Number(v)).toFixed(1)}`; pen = true;
        dots.push(`<circle cx="${sx(i).toFixed(1)}" cy="${sy(Number(v)).toFixed(1)}" r="3" fill="${s.color}"><title>${esc(s.name)} · ${esc(labels[i])}: ${esc(num(v))}${unit ? ' ' + esc(unit) : ''}</title></circle>`);
      });
      return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>${dots.join('')}`;
    }).join('');
    const legend = series.map((s, i) => `<g transform="translate(${W - pad.r - (series.length - i) * 110},10)"><circle r="4" cx="4" cy="4" fill="${s.color}"/><text x="13" y="8" class="kl-leg">${esc(s.name)}</text></g>`).join('');
    return `<svg class="kl" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.map((s) => s.name).join(' y '))}">${g.join('')}${paths}${legend}</svg>`;
  }

  // ---------- métricas de telemetría ----------

  const isFlag = (m) => FLAG.test(m.key);
  /** Cómo se muestra una métrica cuando está en "auto". */
  function widgetOf(m) {
    if (m.widget && m.widget !== 'auto') return m.widget;
    if (isFlag(m)) return 'numero';
    if (m.unit === '%') return 'medidor';
    if (isNum(m.gaugeMin) && isNum(m.gaugeMax)) return 'medidor';
    if ([m.warnLow, m.warnHigh, m.critLow, m.critHigh].some(isNum)) return 'medidor';
    if (m.unit === 's' || /uptime|encendido/.test(m.key)) return 'numero';
    return 'grafica';
  }
  /** Rango del medidor: el configurado, 0–100 para %, o deducido de los umbrales y el valor. */
  function rangeOf(m) {
    const v = isNum(m.value) ? Number(m.value) : 0;
    let lo = isNum(m.gaugeMin) ? Number(m.gaugeMin) : null;
    let hi = isNum(m.gaugeMax) ? Number(m.gaugeMax) : null;
    if (m.unit === '%') { lo ??= 0; hi ??= 100; }
    if (lo == null) {
      const low = isNum(m.critLow) ? Number(m.critLow) : isNum(m.warnLow) ? Number(m.warnLow) : null;
      lo = low == null ? Math.min(0, v) : Math.min(low - Math.abs(low) * 0.1, v);
    }
    if (hi == null) {
      const high = isNum(m.critHigh) ? Number(m.critHigh) : isNum(m.warnHigh) ? Number(m.warnHigh) : null;
      const top = [m.warnLow, m.critLow].filter(isNum).map(Number);
      hi = high != null ? Math.max(high + Math.max(high - lo, 1) * 0.2, v) : Math.max(v * 1.15, ...top.map((x) => x * 1.15), lo + 1);
    }
    if (hi <= lo) hi = lo + 1;
    return [lo, hi];
  }
  /** Valor como texto (banderas SÍ/No, segundos como duración). */
  function metricText(m) {
    if (isFlag(m) && (m.value === 0 || m.value === 1)) return [m.value ? 'SÍ' : 'No', ''];
    if (m.unit === 's') return durParts(m.value);
    return [num(m.value), m.unit || ''];
  }

  /** Tarjeta KPI de una métrica (medidor o número grande). opts: {sub, prev (valor anterior), vs, foot} */
  function metricTile(m, opts = {}) {
    const w = widgetOf(m);
    const st = m.stale ? 'off' : m.status || 'ok';
    const [txt, unit] = metricText(m);
    const pill = m.stale ? '<span class="kpill off">sin datos</span>' : m.status === 'crit' ? '<span class="kpill crit">crítico</span>' : m.status === 'warn' ? '<span class="kpill warn">aviso</span>' : '';
    const head = `<div class="kt-head"><span class="kt-title">${esc(m.label)}</span><span class="kt-marks">${opts.marks || ''}${pill}</span></div>${opts.sub ? `<div class="kt-sub">${opts.sub}</div>` : ''}`;
    let body;
    if (w === 'medidor') {
      const [lo, hi] = rangeOf(m);
      body = gauge({ value: m.value, min: lo, max: hi, unit, text: txt, status: m.stale ? 'off' : m.status === 'ok' ? 'info' : m.status, label: m.label,
        thresholds: { warnLow: m.warnLow, warnHigh: m.warnHigh, critLow: m.critLow, critHigh: m.critHigh } });
    } else {
      const better = /bateria|battery|voltaje_entrada/.test(m.key) ? 'up' : 'none';
      const d = opts.prev !== undefined && !isFlag(m) && m.unit !== 's' ? delta(m.value, opts.prev, { better, mode: 'abs', unit: m.unit, vs: opts.vs || '' }) : '';
      body = `<div class="kt-big ${st}">${esc(txt)}${unit ? `<small>${esc(unit)}</small>` : ''}</div>${d ? `<div class="kt-delta">${d}</div>` : ''}`;
    }
    return `<div class="kt kt-${w} ${st}" ${opts.attrs || ''}>${head}${body}${opts.foot ? `<div class="kt-foot">${opts.foot}</div>` : ''}</div>`;
  }

  const api = { esc, num, dur, durParts, delta, gauge, zones, big, bars, lines, widgetOf, rangeOf, metricText, metricTile, isFlag, COLORS };
  if (typeof window !== 'undefined') window.IITKpi = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api; // pruebas unitarias en Node
}());
