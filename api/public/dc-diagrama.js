'use strict';
// Diagrama del Datacenter (v2.6): sala de cómputo + unifilar eléctrico de un centro de datos Tier I
// (una sola ruta de energía y refrigeración). Cada equipo del dibujo se pinta con el estado de sus
// fuentes en vivo (sensores, cámaras, métricas de Telemetría, GPIO de Control) y se vincula desde aquí.
// Usa api(), esc(), $, DATA, site y openChart() de datacenter.js.

const DD = { data: null, sel: null, sources: null, timer: null, tab: 'diagrama' };
const ST_TXT = { ok: 'Normal', warn: 'Aviso', crit: 'Crítico', sin_datos: 'Sin datos', info: 'Cámara', none: 'Sin vincular' };
const TYPE_TXT = { dc: 'Sensor', cam: 'Cámara', tm: 'Telemetría', gpio: 'GPIO' };

// ---------- íconos (SVG propio, centrados en 0,0, ~44 px) ----------
const ICONS = {
  acometida: '<path d="M0-20 L-10 18 M0-20 L10 18 M-14-10 H14 M-11 2 H11 M-6 18 H6" /><circle cx="-14" cy="-10" r="2"/><circle cx="14" cy="-10" r="2"/>',
  tablero: '<rect x="-16" y="-20" width="32" height="40" rx="3"/><path d="M-9-12 V-4 M0-12 V-4 M9-12 V-4 M-9 4 V12 M0 4 V12 M9 4 V12"/><path d="M-12-8 H-6 M-3-8 H3 M6-8 H12" class="t"/>',
  ups: '<rect x="-17" y="-20" width="34" height="40" rx="4"/><rect x="-9" y="-12" width="18" height="10" rx="1.5"/><path d="M9-9 h3 v4 h-3"/><path d="M-10 6 q5-6 10 0 t10 0" /><text x="0" y="17" class="ico-t">UPS</text>',
  bypass: '<circle cx="-14" cy="6" r="3"/><circle cx="14" cy="6" r="3"/><path d="M-11 5 L11-8"/><path d="M-22 6 H-17 M17 6 H22"/>',
  pdu: '<rect x="-7" y="-20" width="14" height="40" rx="3"/><circle cx="0" cy="-12" r="2.3"/><circle cx="0" cy="-3" r="2.3"/><circle cx="0" cy="6" r="2.3"/><circle cx="0" cy="15" r="2.3"/>',
  aire: '<rect x="-18" y="-20" width="36" height="40" rx="4"/><circle cx="0" cy="-3" r="9"/><path d="M0-3 L0-11 M0-3 L7 1 M0-3 L-7 1"/><path d="M-11 13 H11"/>',
  fuego: '<rect x="-8" y="-14" width="16" height="32" rx="7"/><path d="M-4-14 V-19 H4 V-14 M4-17 H11 V-12"/><path d="M-3 2 q3-8 3-10 q4 5 3 10 q-1 4-3 4 q-3 0-3-4z" class="f"/>',
  acceso: '<rect x="-12" y="-20" width="24" height="40" rx="4"/><rect x="-7" y="-14" width="14" height="9" rx="1.5"/><circle cx="0" cy="8" r="6"/><path d="M-3 8 q3-5 6 0 M-2 11 q2-3 4 0"/>',
  camara: '<rect x="-16" y="-8" width="24" height="16" rx="3"/><path d="M8-4 L17-9 V9 L8 4z"/><circle cx="-4" cy="0" r="4"/><path d="M-10 8 V16 H-2"/>',
  temp: '<path d="M-3-18 a3 3 0 0 1 6 0 V5 a7 7 0 1 1 -6 0z"/><circle cx="0" cy="11" r="3.5" class="f"/><path d="M0 8 V-10" /><path d="M6-14 h4 M6-8 h4 M6-2 h4"/>',
};

function node(el, x, y, { w = 64, h = 64, label = true, small = false } = {}) {
  if (!el || el.hidden) return '';
  const first = el.links.find((l) => l.text && l.text !== '—');
  const val = first ? first.text : el.status === 'none' ? 'sin vincular' : '—';
  return `<g class="dd-el st-${el.status} ${DD.sel === el.id ? 'sel' : ''}" data-el="${el.id}" tabindex="0" role="button"
      aria-label="${esc(el.label)}: ${esc(ST_TXT[el.status])}${first ? ', ' + esc(first.text) : ''}" transform="translate(${x} ${y})">
    <rect class="dd-box" x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" rx="12"/>
    <g class="dd-ico" transform="scale(${small ? 0.8 : 1})">${ICONS[el.kind] || ''}</g>
    <circle class="dd-dot" cx="${w / 2 - 6}" cy="${-h / 2 + 6}" r="6"/>
    ${label ? `<text class="dd-lbl" x="0" y="${h / 2 + 15}">${esc(cut(el.label, 30))}</text>
    <text class="dd-val" x="0" y="${h / 2 + 29}">${esc(cut(val, 28))}</text>` : ''}
  </g>`;
}
const cut = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));
const E = (id) => DD.data?.elements.find((e) => e.id === id);

// ---------- sala de cómputo (vista superior) ----------
function svgSala() {
  const racks = [1, 2, 3].filter((n) => !E(`pdu_${n}`)?.hidden);
  const rw = 92, gap = 22, total = Math.max(1, racks.length) * rw + Math.max(0, racks.length - 1) * gap;
  const x0 = 470 - total / 2;
  const rackSvg = racks.map((n, i) => {
    const x = x0 + i * (rw + gap);
    return `<g class="dd-rack"><rect x="${x}" y="215" width="${rw}" height="120" rx="6"/>
      ${[0, 1, 2, 3, 4, 5].map((k) => `<rect class="u" x="${x + 10}" y="${230 + k * 16}" width="${rw - 40}" height="10" rx="2"/>`).join('')}
      <text class="dd-rack-t" x="${x + 10}" y="226">RACK ${n}</text></g>
      ${node(E(`pdu_${n}`), x + rw - 15, 283, { w: 30, h: 92, label: false, small: true })}`;
  }).join('');
  const xr = x0 + total;
  return `<svg viewBox="0 0 900 600" class="dd-svg" role="img" aria-label="Plano de la sala de cómputo">
    <defs>
      <marker id="dd-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10z" class="dd-arrowhead"/></marker>
      <marker id="dd-arrow-h" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10z" class="dd-arrowhead hot"/></marker>
    </defs>
    <rect class="dd-room" x="20" y="20" width="860" height="560" rx="8"/>
    <path class="dd-door" d="M40 580 H120"/><path class="dd-door-arc" d="M40 580 A80 80 0 0 1 120 500"/>
    <text class="dd-zone" x="50" y="566">Puerta</text>
    <rect class="dd-cold" x="${x0 - 20}" y="150" width="${total + 40}" height="56" rx="6"/>
    <text class="dd-zone cold" x="${x0 - 10}" y="168">Pasillo frío</text>
    <rect class="dd-hot" x="${x0 - 20}" y="344" width="${total + 40}" height="56" rx="6"/>
    <text class="dd-zone hot" x="${x0 - 10}" y="392">Pasillo caliente</text>
    <path class="dd-air" d="M150 250 C 220 250, 240 178, ${x0 - 26} 178" marker-end="url(#dd-arrow)"/>
    <path class="dd-air hot" d="M${xr + 22} 386 C ${xr + 60} 440, ${xr} 450, 600 450 L 160 450 C 120 450, 100 420, 100 342" marker-end="url(#dd-arrow-h)"/>
    <text class="dd-zone" x="360" y="444">retorno de aire caliente</text>
    ${rackSvg}
    ${node(E('aire'), 100, 262, { w: 76, h: 96 })}
    ${node(E('temp_frio'), xr + 80, 178, { w: 52, h: 52 })}
    ${node(E('temp_caliente'), xr + 80, 372, { w: 52, h: 52 })}
    ${node(E('temp_ambiente'), 470, 76, { w: 52, h: 52 })}
    ${node(E('contraincendio'), 800, 90, { w: 60, h: 72 })}
    ${node(E('camara_1'), 90, 72, { w: 56, h: 52 })}
    ${node(E('camara_2'), 800, 510, { w: 56, h: 52 })}
    ${node(E('acceso'), 210, 512, { w: 52, h: 60 })}
  </svg>`;
}

// ---------- unifilar eléctrico ----------
function svgUnifilar() {
  const pdus = [1, 2, 3].filter((n) => !E(`pdu_${n}`)?.hidden);
  const ys = pdus.length === 1 ? [170] : pdus.length === 2 ? [120, 220] : [80, 170, 260];
  const bypass = E('bypass');
  const live = (id) => { const s = E(id)?.status; return s === 'ok' ? 'on' : s === 'crit' ? 'bad' : ''; };
  const X = { acometida: 100, entrada: 300, ups: 505, salida: 710, bar: 815, pdu: 870 };
  const val = (el) => el.links.find((l) => l.text && l.text !== '—')?.text || (el.status === 'none' ? 'sin vincular' : '—');
  return `<svg viewBox="0 0 1080 360" class="dd-svg" role="img" aria-label="Diagrama unifilar eléctrico">
    <path class="dd-bus ${live('acometida')}" d="M${X.acometida + 32} 170 H${X.entrada - 35}"/>
    <path class="dd-bus ${live('tablero_entrada')}" d="M${X.entrada + 35} 170 H${X.ups - 35}"/>
    <path class="dd-bus ${live('ups')}" d="M${X.ups + 35} 170 H${X.salida - 35}"/>
    ${bypass && !bypass.hidden ? `<path class="dd-bus bypass" d="M${X.entrada} 132 V50 H${X.salida} V132"/>${node(bypass, X.ups, 50, { w: 64, h: 46 })}` : ''}
    <path class="dd-bus ${live('tablero_salida')}" d="M${X.salida + 35} 170 H${X.bar}"/>
    ${pdus.length > 1 ? `<path class="dd-bus ${live('tablero_salida')}" d="M${X.bar} ${ys[0]} V${ys[ys.length - 1]}"/>` : ''}
    ${pdus.map((n, i) => { const el = E(`pdu_${n}`); return `<path class="dd-bus ${live(`pdu_${n}`)}" d="M${X.bar} ${ys[i]} H${X.pdu - 22}"/>${node(el, X.pdu, ys[i], { w: 44, h: 56, label: false, small: true })}
      <text class="dd-lbl start" x="${X.pdu + 32}" y="${ys[i] - 3}">${esc(cut(el.label, 22))}</text>
      <text class="dd-val start" x="${X.pdu + 32}" y="${ys[i] + 13}">${esc(cut(val(el), 24))}</text>`; }).join('')}
    ${node(E('acometida'), X.acometida, 170, { w: 64, h: 70 })}
    ${node(E('tablero_entrada'), X.entrada, 170, { w: 70, h: 76 })}
    ${node(E('ups'), X.ups, 170, { w: 70, h: 76 })}
    ${node(E('tablero_salida'), X.salida, 170, { w: 70, h: 76 })}
    <text class="dd-zone" x="505" y="334" text-anchor="middle">Tier I · una sola ruta de energía (N), sin redundancia · bypass manual para mantenimiento de la UPS</text>
  </svg>`;
}

// ---------- panel lateral ----------
function renderSide() {
  const el = E(DD.sel);
  if (!el) { $('#dd-side').innerHTML = '<div class="dd-hint">Toque un equipo del diagrama para ver su estado y sus fuentes.</div>'; return; }
  const links = el.links.map((l) => {
    const act = l.chart ? `<button class="btn small" data-dd-chart="${esc(l.chart.sensor)}">Gráfica</button>`
      : l.telemetry ? `<a class="btn small" target="_blank" rel="noopener" href="telemetria.html?m=${encodeURIComponent(l.telemetry.machineId)}">Telemetría</a>`
      : l.type === 'gpio' ? `<a class="btn small" target="_blank" rel="noopener" href="control.html?m=${encodeURIComponent(l.machineId)}">Control</a>` : '';
    const cam = l.camera?.snapshot ? `<img class="dd-shot" alt="Instantánea de ${esc(l.label)}" src="/api/dc/cameras/${encodeURIComponent(l.camera.id)}/snapshot?t=${Date.now()}">` : '';
    return `<div class="dd-link st-${l.status}">
      <div class="dd-link-h"><span class="dd-chip">${TYPE_TXT[l.type]}</span><b>${esc(l.label)}</b></div>
      <div class="dd-link-v">${esc(l.text)}</div>
      <div class="dd-link-f"><span>${ST_TXT[l.status]}${l.ts ? ' · ' + rel(l.ts) : ''}${l.machineId !== DD.data.machineId ? ' · ' + esc(l.machineId) : ''}</span>${act}</div>${cam}
    </div>`;
  }).join('') || '<div class="dd-hint">Este equipo no tiene fuentes vinculadas todavía.</div>';
  $('#dd-side').innerHTML = `<div class="dd-side-h"><div><div class="dd-side-k">${esc(el.defaultLabel)}</div><h3>${esc(el.label)}</h3></div>
      <span class="dd-badge st-${el.status}">${ST_TXT[el.status]}</span></div>
    ${links}
    ${DD.data.canEdit ? `<button class="btn small primary dd-edit" data-dd-edit>Vincular fuentes…</button>` : ''}
    <div id="dd-editor"></div>`;
}

async function openEditor() {
  const el = E(DD.sel);
  if (!DD.sources) {
    try { DD.sources = await api('GET', `/dc/diagram/${encodeURIComponent(DD.data.machineId)}/sources`); }
    catch (e) { $('#dd-editor').innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
  }
  const opts = (cur) => {
    const groups = {};
    for (const s of DD.sources.sources) (groups[`${s.machine} · ${TYPE_TXT[s.type]}`] ||= []).push(s);
    return '<option value="">— quitar —</option>' + Object.entries(groups).map(([g, list]) => `<optgroup label="${esc(g)}">${list.map((s) => {
      const v = `${s.type}|${s.machineId}|${s.ref}`;
      return `<option value="${esc(v)}" ${cur === v ? 'selected' : ''}>${esc(s.label)}</option>`;
    }).join('')}</optgroup>`).join('');
  };
  const rows = [...el.links.map((l) => `${l.type}|${l.machineId}|${l.ref}`)];
  while (rows.length < DD.sources.maxLinks) rows.push('');
  $('#dd-editor').innerHTML = `<form class="dd-form" id="dd-form">
    <div class="field"><label>Nombre en el diagrama</label><input name="label" maxlength="60" value="${esc(el.label === el.defaultLabel ? '' : el.label)}" placeholder="${esc(el.defaultLabel)}"></div>
    <label>Fuentes (el estado del equipo es el peor de ellas)</label>
    ${rows.map((v, i) => `<select name="src${i}" aria-label="Fuente ${i + 1}">${opts(v)}</select>`).join('')}
    ${DD.sources.sources.length ? '' : '<div class="hint">No hay sensores, cámaras, métricas ni GPIO en esta sede ni en las de su cliente.</div>'}
    <label class="tm-check"><input type="checkbox" name="hidden" ${el.hidden ? 'checked' : ''}> Ocultar en el diagrama (no existe en esta sede)</label>
    <div class="error" id="dd-err"></div>
    <div class="dd-form-a"><button type="button" class="btn small" data-dd-cancel>Cancelar</button><button class="btn small primary">Guardar</button></div>
  </form>`;
}

async function saveEditor(f) {
  const links = [];
  for (let i = 0; i < DD.sources.maxLinks; i++) {
    const v = f[`src${i}`].value;
    if (!v) continue;
    const [type, machineId, ...ref] = v.split('|');
    links.push({ type, machineId, ref: ref.join('|') });
  }
  try {
    await api('PUT', `/dc/diagram/${encodeURIComponent(DD.data.machineId)}/elements/${DD.sel}`, { label: f.label.value.trim(), hidden: f.hidden.checked, links });
    await loadDiagram(true);
  } catch (e) { $('#dd-err').textContent = e.message; }
}

// ---------- carga ----------
function diagramSite() {
  if (site) return site;
  const ids = Object.keys(DATA.machines || {});
  const withData = ids.find((id) => DATA.sensors.some((s) => s.machineId === id) || DATA.cameras.some((c) => c.machineId === id));
  return withData || ids[0] || '';
}

async function loadDiagram(force = false) {
  const id = diagramSite();
  if (!id) { $('#dd-sala').innerHTML = '<div class="chat-empty">No hay sedes visibles.</div>'; $('#dd-unifilar').innerHTML = ''; return; }
  try {
    const d = await api('GET', `/dc/diagram/${encodeURIComponent(id)}`);
    if (DD.data?.machineId !== d.machineId) { DD.sources = null; DD.sel = null; }
    DD.data = d;
  } catch (e) { $('#dd-sala').innerHTML = `<div class="chat-empty">${esc(e.message)}</div>`; return; }
  const d = DD.data;
  $('#dd-title').textContent = `${d.name} · Datacenter Tier I`;
  $('#dd-sub').innerHTML = site ? esc(d.client || '') : `${esc(d.client || '')} · <span class="dd-pick">elija la sede en el selector de arriba</span>`;
  const s = d.summary;
  $('#dd-summary').innerHTML = [['crit', s.crit, 'críticos'], ['warn', s.warn, 'en aviso'], ['sin_datos', s.sinDatos, 'sin datos'], ['ok', s.ok, 'normales'], ['none', s.sinVincular, 'sin vincular']]
    .filter(([, n]) => n).map(([k, n, t]) => `<span class="dd-sum st-${k}"><b>${n}</b> ${t}</span>`).join('');
  $('#dd-sala').innerHTML = svgSala();
  $('#dd-unifilar').innerHTML = svgUnifilar();
  // el refresco automático no pisa un formulario abierto; al guardar se redibuja
  if (force || !document.querySelector('#dd-form')) renderSide();
}

// ---------- eventos ----------
function selectEl(id) {
  DD.sel = id;
  document.querySelectorAll('.dd-el').forEach((g) => g.classList.toggle('sel', g.dataset.el === id));
  renderSide();
}

document.addEventListener('click', (e) => {
  const g = e.target.closest('.dd-el');
  if (g) return selectEl(g.dataset.el);
  if (e.target.closest('[data-dd-edit]')) return openEditor();
  if (e.target.closest('[data-dd-cancel]')) { $('#dd-editor').innerHTML = ''; return; }
  const ch = e.target.closest('[data-dd-chart]');
  if (ch) return openChart(ch.dataset.ddChart);
  const tab = e.target.closest('.dc-tab');
  if (tab) {
    DD.tab = tab.dataset.tab;
    document.querySelectorAll('.dc-tab').forEach((b) => b.classList.toggle('active', b === tab));
    $('#dc-tab-diagrama').classList.toggle('hidden', DD.tab !== 'diagrama');
    $('#dc-tab-equipos').classList.toggle('hidden', DD.tab !== 'equipos');
    if (DD.tab === 'diagrama') loadDiagram();
  }
});
document.addEventListener('keydown', (e) => {
  const g = e.target.closest?.('.dd-el');
  if (g && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); selectEl(g.dataset.el); }
});
document.addEventListener('submit', (e) => { if (e.target.id === 'dd-form') { e.preventDefault(); saveEditor(e.target); } });
$('#dc-site').addEventListener('change', () => { if (DD.tab === 'diagrama') loadDiagram(); });

(async function startDiagram() {
  // espera la primera carga de datacenter.js (sedes)
  for (let i = 0; i < 40 && !Object.keys(DATA.machines || {}).length; i++) await new Promise((r) => setTimeout(r, 150));
  await loadDiagram();
  DD.timer = setInterval(() => { if (!document.hidden && DD.tab === 'diagrama') loadDiagram(); }, 10000);
})();
