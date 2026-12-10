'use strict';
// Barra de rango con zoom (v2.3), común a Telemetría, Datacenter y SNMP. Sin dependencias.
// Debajo de la gráfica dibuja una miniatura de todas las series y una ventana que se arrastra:
//   · los bordes cambian el inicio o el fin, el centro desplaza la ventana,
//   · arrastrar en una zona vacía marca un tramo nuevo, la rueda acerca/aleja donde está el mouse,
//   · doble clic o "Ver todo" vuelve al rango completo; con teclado, flechas sobre los bordes.
// Uso: const z = IITZoom.attach(el, { from, to, series: [{ color, pts: [[ts, v], …] }], onChange(a, b) })
//      IITZoom.filter(pts, a, b) deja los puntos del tramo visible.
(function () {
  const MIN_SPAN = 120; // segundos: no se acerca más de 2 minutos
  const NS = 'http://www.w3.org/2000/svg';

  const CSS = `
.iz { margin-top: 10px; user-select: none; -webkit-user-select: none; }
.iz-track { position: relative; height: 46px; border: 1px solid #1b2838; border-radius: 8px; background: #0b111a; overflow: hidden; cursor: crosshair; touch-action: none; }
.iz-track svg { position: absolute; inset: 0; width: 100%; height: 100%; }
.iz-shade { position: absolute; top: 0; bottom: 0; background: rgba(4, 7, 12, .72); pointer-events: none; }
.iz-shade.l { left: 0; } .iz-shade.r { right: 0; }
.iz-win { position: absolute; top: 0; bottom: 0; border: 1px solid rgba(34, 211, 238, .75); border-radius: 6px; background: rgba(34, 211, 238, .07); cursor: grab; box-sizing: border-box; }
.iz-win:active { cursor: grabbing; }
.iz-h { position: absolute; top: 50%; width: 10px; height: 26px; margin-top: -13px; border-radius: 4px; background: #22d3ee; box-shadow: 0 0 0 2px #0b111a; cursor: ew-resize; outline: none; }
.iz-h::after { content: ''; position: absolute; left: 4px; top: 7px; width: 2px; height: 12px; background: rgba(8, 11, 16, .55); border-radius: 1px; }
.iz-h.l { left: -6px; } .iz-h.r { right: -6px; }
.iz-h:focus-visible { box-shadow: 0 0 0 2px #0b111a, 0 0 0 4px #a78bfa; }
.iz-info { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-top: 6px; font-size: 12px; color: #6b7a90; font-family: 'DM Mono', 'Space Mono', monospace; }
.iz-info b { color: #c9d4e3; font-weight: 500; }
.iz-reset { background: none; border: 1px solid #1b2838; color: #22d3ee; border-radius: 6px; padding: 2px 10px; font: inherit; cursor: pointer; }
.iz-reset[hidden] { display: none; }
.iz-reset:hover { border-color: #22d3ee; }`;

  function injectCss() {
    if (document.getElementById('iz-css')) return;
    const s = document.createElement('style');
    s.id = 'iz-css'; s.textContent = CSS;
    document.head.appendChild(s);
  }

  /** Puntos con ts dentro de [a, b] (los que no son números se descartan). */
  function filter(pts, a, b) {
    return (pts || []).filter((p) => p && p[0] >= a && p[0] <= b);
  }

  function fmtSpan(s) {
    if (s >= 2 * 86400) return `${Math.round(s / 86400)} días`;
    if (s >= 2 * 3600) return `${Math.round(s / 3600)} h`;
    if (s >= 3600) return `${(s / 3600).toFixed(1).replace('.', ',')} h`;
    return `${Math.max(1, Math.round(s / 60))} min`;
  }

  function fmtTs(t, span) {
    const d = new Date(t * 1000);
    return span > 6 * 3600 // con más de 6 h el tramo puede cruzar la medianoche: lleva la fecha
      ? d.toLocaleString('es-CO', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
      : d.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  /** Miniatura: cada serie normalizada a su propio mín–máx para que todas se vean. */
  function overview(svg, series, from, to) {
    const W = 1000, H = 46;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    for (const s of series) {
      const pts = (s.pts || []).filter((p) => p[1] != null && isFinite(p[1]));
      if (!pts.length) continue;
      let lo = Infinity, hi = -Infinity;
      for (const p of pts) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; }
      if (lo === hi) { lo -= 1; hi += 1; }
      const x = (t) => ((t - from) / (to - from)) * W;
      const y = (v) => H - 5 - ((v - lo) / (hi - lo)) * (H - 10);
      let d = '', prev = null;
      const gap = (to - from) / 40; // un hueco grande se deja en blanco
      for (const p of pts) { d += `${prev == null || p[0] - prev > gap ? 'M' : 'L'}${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`; prev = p[0]; }
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', s.color || '#22d3ee');
      path.setAttribute('stroke-width', '1.4');
      path.setAttribute('vector-effect', 'non-scaling-stroke');
      path.setAttribute('opacity', '.8');
      svg.appendChild(path);
    }
  }

  function attach(el, { from, to, series = [], onChange = () => {} }) {
    injectCss();
    if (!(to > from)) { el.innerHTML = ''; return null; }
    el.innerHTML = `<div class="iz">
      <div class="iz-track" title="Arrastre para elegir un tramo · rueda para acercar · doble clic para ver todo">
        <svg aria-hidden="true"></svg>
        <div class="iz-shade l"></div><div class="iz-shade r"></div>
        <div class="iz-win">
          <span class="iz-h l" role="slider" tabindex="0" aria-label="Inicio del tramo visible"></span>
          <span class="iz-h r" role="slider" tabindex="0" aria-label="Fin del tramo visible"></span>
        </div>
      </div>
      <div class="iz-info"><span class="iz-label"></span><button type="button" class="iz-reset" hidden>Ver todo</button></div>
    </div>`;
    const track = el.querySelector('.iz-track');
    const win = el.querySelector('.iz-win');
    const shL = el.querySelector('.iz-shade.l'), shR = el.querySelector('.iz-shade.r');
    const hL = el.querySelector('.iz-h.l'), hR = el.querySelector('.iz-h.r');
    const label = el.querySelector('.iz-label'), reset = el.querySelector('.iz-reset');
    overview(el.querySelector('svg'), series, from, to);

    const full = to - from;
    const minSpan = Math.min(MIN_SPAN, full);
    let a = from, b = to, raf = 0, lastA = a, lastB = b;

    const frac = (t) => ((t - from) / full) * 100;
    const clamp = (na, nb) => {
      if (nb - na < minSpan) { const c = (na + nb) / 2; na = c - minSpan / 2; nb = c + minSpan / 2; }
      if (na < from) { nb += from - na; na = from; }
      if (nb > to) { na -= nb - to; nb = to; }
      return [Math.max(from, na), Math.min(to, nb)];
    };
    const paint = () => {
      win.style.left = `${frac(a)}%`;
      win.style.width = `${frac(b) - frac(a)}%`;
      shL.style.width = `${frac(a)}%`;
      shR.style.width = `${100 - frac(b)}%`;
      const zoomed = a > from || b < to;
      reset.hidden = !zoomed;
      label.innerHTML = `${zoomed ? '🔍 ' : ''}<b>${fmtTs(a, full)}</b> → <b>${fmtTs(b, full)}</b> · ${fmtSpan(b - a)}${zoomed ? ` de ${fmtSpan(full)}` : ''}`;
      hL.setAttribute('aria-valuetext', fmtTs(a, full));
      hR.setAttribute('aria-valuetext', fmtTs(b, full));
    };
    const emit = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (a === lastA && b === lastB) return;
        lastA = a; lastB = b;
        onChange(a, b);
      });
    };
    const set = (na, nb, notify = true) => { [a, b] = clamp(na, nb); paint(); if (notify) emit(); };
    const tAt = (clientX) => {
      const r = track.getBoundingClientRect();
      return from + Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * full;
    };

    let drag = null;
    track.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const t = tAt(e.clientX);
      if (e.target === hL) drag = { mode: 'l' };
      else if (e.target === hR) drag = { mode: 'r' };
      // A rango completo no hay nada que desplazar: arrastrar sobre la ventana marca un tramo nuevo
      else if (e.target === win && (a > from || b < to)) drag = { mode: 'move', t0: t, a0: a, b0: b };
      else drag = { mode: 'new', t0: t };
      track.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    track.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const t = tAt(e.clientX);
      if (drag.mode === 'l') set(Math.min(t, b - minSpan), b);
      else if (drag.mode === 'r') set(a, Math.max(t, a + minSpan));
      else if (drag.mode === 'move') { const d = t - drag.t0; set(drag.a0 + d, drag.b0 + d); }
      else if (Math.abs(t - drag.t0) > full / 200) set(Math.min(t, drag.t0), Math.max(t, drag.t0));
    });
    const end = () => { drag = null; };
    track.addEventListener('pointerup', end);
    track.addEventListener('pointercancel', end);
    track.addEventListener('dblclick', () => set(from, to));
    track.addEventListener('wheel', (e) => {
      e.preventDefault();
      const t = tAt(e.clientX);
      const k = e.deltaY > 0 ? 1.25 : 0.8; // abajo aleja, arriba acerca
      const span = Math.min(full, Math.max(minSpan, (b - a) * k));
      const p = (t - a) / (b - a || 1);
      set(t - span * p, t - span * p + span);
    }, { passive: false });
    reset.addEventListener('click', () => set(from, to));
    for (const [h, side] of [[hL, 'l'], [hR, 'r']]) {
      h.addEventListener('keydown', (e) => {
        const step = (b - a) * (e.shiftKey ? 0.25 : 0.05);
        const dir = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : 0;
        if (!dir) { if (e.key === 'Escape') set(from, to); return; }
        e.preventDefault();
        if (side === 'l') set(Math.min(a + dir * step, b - minSpan), b);
        else set(a, Math.max(b + dir * step, a + minSpan));
      });
    }
    paint();
    return {
      set: (na, nb) => set(na, nb),
      reset: () => set(from, to),
      get range() { return [a, b]; },
    };
  }

  const api = { attach, filter, fmtSpan };
  if (typeof window !== 'undefined') window.IITZoom = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
