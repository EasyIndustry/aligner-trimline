// La aplicación: el estado del trabajo y lo que hace cada gesto. El visor dibuja, el HUD
// muestra la línea de tiempo y los deslizadores, y el servidor resuelve las curvas.
import { Point3d } from '../vendor/threejs-cad-sdk/src/index.js';
import * as api from './api.js';
import { crearVisor } from './visor.js';
import { crearHud } from './hud.js';

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const MAXILARES = { sup: 'Superior', inf: 'Inferior' };
const MODOS = { v: 'vestibular', l: 'lingual', e: 'extremo', 1: 'marca láser 1', 2: 'marca láser 2' };
/** Los modos que ponen una marca láser (no un punto de la curva). */
const esLaser = (modo) => modo === '1' || modo === '2';
const DESLIZADORES = [
  { id: 'offset', titulo: 'Offset', min: -5, max: 5, paso: 0.05, unidad: 'mm' },
  { id: 'amplitud', titulo: 'Festoneado', min: -3, max: 6, paso: 0.05, unidad: 'mm' },
  // el largo de las tangentes Bézier: festones anchos y uniones afiladas, o al revés
  { id: 'ancho', titulo: 'Ancho de festón', min: 0.1, max: 0.7, paso: 0.01, sinSigno: true },
];

// inversas: lo que se corrió a mano cada punto intermedio, { 'c1|c2': [dx, dy, dz] }
const nuevoMaxilar = () => ({ offset: 0, amplitud: 0, ancho: 0.4, controladores: [], inversas: {}, laser: [] });
const estado = {
  /** @type {{ malla: string, nombre: string, maxilar: string | null, mov: string, usar: boolean, arriba: number[] }[]} */
  archivos: [],
  maxilares: { sup: nuevoMaxilar(), inf: nuevoMaxilar() },
  maxilar: /** @type {'sup' | 'inf' | null} */ (null),
  num: /** @type {string | null} */ (null),
  /** El modo de marcar puntos; null: apagado, los clics no agregan nada. */
  modo: /** @type {'v' | 'l' | 'e' | '1' | '2' | null} */ ('v'),
  /** El punto elegido: un controlador, o `i:<clave>` si es un punto intermedio. */
  seleccion: /** @type {string | null} */ (null),
  /** Los controladores elegidos (shift + clic suma): a ellos van las casillas de offset y festoneado. */
  elegidos: /** @type {Set<string>} */ (new Set()),
};
const esInversa = (id) => !!id?.startsWith('i:');
/** Lo que resolvió el servidor: curvas[maxilar][num]. */
const curvas = { sup: {}, inf: {} };
/** Los modelos de un trabajo abierto que no estaban en su ruta: se buscan en otra carpeta. */
let pendientes = /** @type {any[]} */ ([]);
/** Curvas de referencia importadas de un .pts, por 'maxilar|mov': [x, y, z, ...]. Solo se miran. */
let referencias = /** @type {Record<string, number[]>} */ ({});
// El archivo del proyecto. Ya guardado una vez, Guardar vuelve a escribir el mismo (si sigue
// siendo el mismo caso); "Guardar como…" pregunta dónde.
let rutaTrabajo = /** @type {string | null} */ (null);
let idTrabajo = '';
/** El nombre del último guardado o abierto (también sin ruta, si fue desde el navegador). */
let nombreTrabajo = '';
/** Cómo estaba el proyecto al guardarlo o abrirlo: si cambió, hay cambios sin guardar. */
let firmaGuardada = '';
/** El respaldo que se escribe solo (<ID>.trimline.bak): dónde y cómo estaba el proyecto. */
let rutaRespaldo = /** @type {string | null} */ (null);
let firmaRespaldo = '';
/** Con qué se escribió el último respaldo (su ruta, o su nombre si lo ubica el servidor). */
let claveRespaldo = '';
let esperaRespaldo = 0;

const visor = await crearVisor($('visor'));
const hud = crearHud(visor.motor, {
  alMovimiento: irA, alDeslizar: deslizar, alBoton: (id) => { if (id === 'candado') candado(); },
  // el ⋯ arriba del cursor: el mismo menú que el clic derecho (un segundo clic lo cierra)
  alMenu: (num, x, y) => {
    if (menuRecienCerrado === num) return;
    const r = visor.lienzo.getBoundingClientRect();
    abrirMenuMov(num, { clientX: r.left + x, clientY: r.top + y }, true);
  },
});

// ---------- avisos ----------
let borrarAviso = 0;
function avisar(texto, error = false) {
  const e = $('estado');
  e.textContent = texto; e.classList.toggle('error', error);
  clearTimeout(borrarAviso);
  if (texto) borrarAviso = setTimeout(() => { e.textContent = ''; }, error ? 8000 : 3500);
}

// ---------- el cartel de carga (abrir o crear un proyecto) ----------
const carga = /** @type {HTMLDialogElement} */ ($('carga'));
carga.addEventListener('cancel', (ev) => ev.preventDefault());   // Esc no lo cierra: termina solo
function mostrarCarga(titulo) {
  $('carga-titulo').textContent = titulo;
  progresoCarga('');
  if (!carga.open) carga.showModal();
}
/** Sin `total`, la barra va y viene (no se sabe cuánto falta). */
function progresoCarga(texto, hechos = 0, total = 0) {
  const barra = /** @type {HTMLProgressElement} */ (carga.querySelector('progress'));
  if (total) { barra.max = total; barra.value = hechos; } else barra.removeAttribute('value');
  $('carga-texto').textContent = texto;
}
function cerrarCarga() { if (carga.open) carga.close(); }

// ---------- lo que se deriva del estado ----------
/** Los movimientos elegidos de un maxilar, en orden: [{ num, malla, ruta }] (con la ruta, el servidor relee un modelo que soltó). */
function movimientos(maxilar) {
  return estado.archivos
    .filter((a) => a.usar && a.maxilar === maxilar && a.mov !== '')
    .sort((a, b) => a.mov.localeCompare(b.mov, undefined, { numeric: true }))
    .filter((a, i, t) => i === 0 || t[i - 1].mov !== a.mov)
    .map((a) => ({ num: a.mov, malla: a.malla, ruta: a.ruta ?? null }));
}
const base = (maxilar) => movimientos(maxilar)[0]?.num ?? null;
/** Lo que no lleva un movimiento del maxilar: { offset?: false, festoneado?: false }. */
const sinAjusteDe = (maxilar, num) => estado.maxilares[maxilar]?.sinAjuste?.[num] ?? {};
/** Pone o saca una excepción (corte seco) en unos movimientos. Los puntos no se tocan. */
function ponerAjuste(maxilar, nums, campo, lleva) {
  const max = estado.maxilares[maxilar];
  if (!max) return;
  recordar();
  const sa = { ...max.sinAjuste };
  for (const num of nums) {
    const e = { ...sa[num] };
    if (lleva) delete e[campo]; else e[campo] = false;
    if (Object.keys(e).length) sa[num] = e; else delete sa[num];
  }
  if (Object.keys(sa).length) max.sinAjuste = sa; else delete max.sinAjuste;
  pintarPanel();
  if (maxilar === estado.maxilar) resolverTodo();
}
// Curvas ADICIONALES: una curva de más sobre la malla de un movimiento (su origen), con sus
// propios puntos y deslizadores. Se llaman X + el origen (X18), van al final de la línea de
// tiempo y se exportan solas, en su archivo.
const esAdicional = (num) => typeof num === 'string' && num.startsWith('X');
/** Las adicionales del maxilar cuyo origen está elegido: [{ num, origen, malla }]. */
function adicionales(maxilar) {
  const movs = movimientos(maxilar);
  return Object.entries(estado.maxilares[maxilar]?.adicionales ?? {})
    .map(([num, ad]) => {
      const mov = movs.find((m) => m.num === ad.origen);
      return { num, origen: ad.origen, malla: mov?.malla, ruta: mov?.ruta ?? null };
    })
    .filter((a) => a.malla)
    .sort((a, b) => a.origen.localeCompare(b.origen, undefined, { numeric: true }));
}
/** Lo que muestra la línea de tiempo: los movimientos y, al final, las adicionales. */
const numsLinea = (maxilar) => [...movimientos(maxilar), ...adicionales(maxilar)];
/** Lo que se edita: el maxilar, o la adicional si se está mirando una. */
const actual = () => {
  if (!estado.maxilar) return null;
  const max = estado.maxilares[estado.maxilar];
  return esAdicional(estado.num) ? max.adicionales?.[estado.num] ?? null : max;
};
/** Los números donde viven los keyframes de lo que se edita. */
const numsEditables = () => (esAdicional(estado.num) ? [estado.num] : movimientos(estado.maxilar).map((m) => m.num));
/** El maxilar como lo entiende el servidor. */
const paraServidor = (maxilar) => ({ ...estado.maxilares[maxilar], movimientos: movimientos(maxilar) });
/** Una adicional como un maxilar de un solo movimiento, sobre la malla de su origen. */
const paraServidorAd = (maxilar, num) => ({
  ...estado.maxilares[maxilar].adicionales[num], movimientos: adicionales(maxilar).filter((a) => a.num === num).map(({ num: n, malla, ruta }) => ({ num: n, malla, ruta })),
});

// ---------- carga de modelos ----------
// Los modelos los lee siempre el servidor desde el disco: así el proyecto anota la ruta completa
// de cada uno. Se eligen al crear el proyecto (el asistente); después solo se buscan los que
// faltan al abrir uno.

/** Lo que se suelta sobre la página: los .pts de referencia. Los modelos van por Nuevo proyecto. */
async function soltarArchivos(lista) {
  const pts = [...lista].filter((a) => /\.pts$/i.test(a.name));
  if (pts.length) await cargarReferencias(pts);
  if ([...lista].some((a) => /\.(stl|ply|obj)$/i.test(a.name))) {
    avisar('Los modelos se eligen desde su carpeta, para que el proyecto sepa dónde están: Trabajo → Nuevo proyecto.', true);
  }
}

/**
 * Los modelos que no estaban donde decía el proyecto, desde otra carpeta: primero se lista qué hay, después se leen
 * de a uno con la ventana de carga (un STL grande tarda), y al final se dice cuántos se cargaron y cuáles faltan.
 */
async function buscarFaltantes() {
  let abierta = false;
  try {
    const { carpeta } = await api.elegirCarpeta(carpetaDe(rutaTrabajo) ?? carpetaDe(estado.archivos.find((a) => a.ruta)?.ruta), 'Carpeta con los modelos que faltan');
    if (!carpeta) return;
    mostrarCarga('Buscando los modelos que faltan'); abierta = true;
    progresoCarga(`Buscando en ${carpeta}…`);
    const lista = await api.modelosDeCarpeta(carpeta);
    const hay = new Map((Array.isArray(lista.nombres) ? lista.nombres : (lista.mallas ?? []).map((m) => m.nombre)).map((n) => [n.toLowerCase(), n]));
    const buscar = pendientes.map((p) => hay.get(p.nombre.toLowerCase())).filter(Boolean);
    if (!buscar.length) {
      cerrarCarga(); abierta = false;
      avisar(`En ${carpeta} no está ninguno de los ${pendientes.length} modelos que faltan.`, true);
      return;
    }
    const errores = [];
    let cargados = 0;
    for (const [i, nombre] of buscar.entries()) {
      progresoCarga(`Leyendo ${i + 1} de ${buscar.length}: ${nombre}`, i, buscar.length);
      const r = await api.mallasDeCarpeta(carpeta, [nombre]);
      errores.push(...(r.errores ?? []));
      for (const m of r.mallas) { await agregarMalla(m); cargados++; }
    }
    progresoCarga(`Listo: ${cargados} de ${buscar.length}`, buscar.length, buscar.length);
    cerrarCarga(); abierta = false;
    finCarga();
    const siguen = pendientes.map((p) => p.nombre);
    const resto = siguen.length ? ` Siguen faltando ${siguen.length}: ${siguen.slice(0, 5).join(', ')}${siguen.length > 5 ? '…' : ''}.` : ' Ya están todos los modelos.';
    avisar(`Se cargaron ${cargados} de ${buscar.length} modelos desde ${carpeta}.${resto}${errores.length ? ` Con error: ${errores.join('; ')}` : ''}`,
      siguen.length > 0 || errores.length > 0);
  } catch (e) { if (abierta) cerrarCarga(); avisar(e.message, true); }
}

async function agregarMalla(r) {
  if (!visor.tiene(r.id)) visor.registrar(r.id, await api.bajarMalla(r.id));
  if (estado.archivos.some((a) => a.malla === r.id && a.nombre === r.nombre)) return;
  const previo = pendientes.find((p) => p.malla === r.id && p.nombre === r.nombre) ?? pendientes.find((p) => p.nombre === r.nombre)
    ?? pendientes.find((p) => p.nombre.toLowerCase() === r.nombre.toLowerCase());   // Windows no distingue mayúsculas
  if (previo) pendientes = pendientes.filter((p) => p !== previo);
  estado.archivos.push({
    malla: r.id, nombre: r.nombre, arriba: r.arriba, ruta: r.ruta ?? previo?.ruta,
    maxilar: previo?.maxilar ?? r.archivo.maxilar, mov: previo?.mov ?? r.archivo.movimiento ?? '', usar: previo?.usar ?? true,
  });
  const caso = /** @type {HTMLInputElement} */ ($('caso'));
  if (!caso.value && r.archivo.id) caso.value = r.archivo.id;
}

function finCarga() {
  estado.archivos.sort((a, b) => (a.maxilar ?? 'z').localeCompare(b.maxilar ?? 'z') || a.mov.localeCompare(b.mov, undefined, { numeric: true }));
  avisar(pendientes.length ? `${estado.archivos.length} modelos cargados; faltan ${pendientes.length}` : `${estado.archivos.length} modelos cargados`);
  alCambiarArchivos();
}

/** Lee .pts y los deja de referencia; uno sin maxilar ni movimiento en el nombre va al que se mira. */
async function cargarReferencias(lista) {
  for (const archivo of lista) {
    try {
      const { curvas: cs } = await api.referencia(archivo);
      for (const c of cs) {
        const maxilar = c.maxilar ?? estado.maxilar, mov = c.mov ?? estado.num;
        if (!maxilar || !mov) throw new Error(`${archivo.name}: no dice de qué maxilar y movimiento es; abrí primero el modelo`);
        referencias[`${maxilar}|${mov}`] = c.puntos;
      }
      avisar(`Referencia: ${archivo.name}`);
    } catch (e) { avisar(String(e.message ?? e), true); }
  }
  pintarPanel(); mostrar();
}

/** Cuánto se separa la referencia de la curva: para cada punto de la referencia, la distancia a la curva. */
function separacion(clave) {
  const [maxilar, num] = clave.split('|');
  const ref = referencias[clave], r = curvas[maxilar]?.[num];
  if (!ref || !r) return null;
  const nuestra = r.tramos.flatMap((t) => t.puntos);
  if (nuestra.length < 6) return null;
  // distancia a cada segmento de nuestra curva (densa: 300 puntos), punto por punto de la referencia
  const ds = [];
  for (let i = 0; i < ref.length; i += 3) {
    let mejor = Infinity;
    for (let j = 0; j + 5 < nuestra.length; j += 3) {
      const ax = nuestra[j], ay = nuestra[j + 1], az = nuestra[j + 2];
      const bx = nuestra[j + 3] - ax, by = nuestra[j + 4] - ay, bz = nuestra[j + 5] - az;
      const px = ref[i] - ax, py = ref[i + 1] - ay, pz = ref[i + 2] - az;
      const t = Math.min(1, Math.max(0, (px * bx + py * by + pz * bz) / (bx * bx + by * by + bz * bz || 1)));
      mejor = Math.min(mejor, Math.hypot(px - t * bx, py - t * by, pz - t * bz));
    }
    ds.push(mejor);
  }
  return { media: ds.reduce((a, b) => a + b, 0) / ds.length, max: Math.max(...ds) };
}

/** Después de cargar o de tocar la tabla: qué maxilares hay y cuál se mira. */
function alCambiarArchivos() {
  const hay = Object.keys(MAXILARES).filter((m) => movimientos(m).length);
  if (!estado.maxilar || !hay.includes(estado.maxilar)) elegirMaxilar(hay[0] ?? null, true);
  else if (!numsLinea(estado.maxilar).some((m) => m.num === estado.num)) irA(base(estado.maxilar));
  pintarPanel();
  resolverTodo();
}

function elegirMaxilar(maxilar, encuadrar = false) {
  estado.maxilar = maxilar;
  estado.seleccion = null;
  estado.elegidos = new Set();
  estado.num = maxilar ? base(maxilar) : null;
  if (maxilar) {
    const m = movimientos(maxilar)[0];
    const archivo = estado.archivos.find((a) => a.malla === m.malla);
    visor.orientar(m.malla, archivo?.arriba ?? [0, 0, 1]);
  }
  mostrar();
  if (encuadrar || maxilar) visor.encuadrar();
  pintarPanel();
  resolverTodo();
}

/** Cambia el movimiento que se mira: otra malla y su curva. */
function irA(num) {
  if (!estado.maxilar || num === null) return;
  estado.num = num;
  mostrar();
  pintarPanel();
}

// ---------- curva automática: la vista previa del motor de curvas (solo se mira) ----------
const auto = {
  ver: false, haz: false, cl: false,
  porDefecto: /** @type {Record<string, any>} */ ({}),
  params: /** @type {Record<string, any>} */ ({}),
  /** La malla que se mira. */
  malla: /** @type {string | null} */ (null),
  /** 'malla|parámetros' de lo último pedido: si no cambia, no se vuelve a pedir. */
  clave: '',
  datos: /** @type {any} */ (null),
  /** El número del último pedido: las respuestas que llegan tarde se descartan. */
  pedido: 0,
  espera: /** @type {any} */ (0),
  /** Las curvas ya calculadas, por 'malla|parámetros': al volver a un movimiento se ven sin pedirlas. */
  hechas: /** @type {Map<string, any>} */ (new Map()),
  /** La tanda de "Generar todas" en curso, o null. */
  lote: /** @type {{ cancelado: boolean } | null} */ (null),
};
const claveAuto = (malla, params) => `${malla}|${JSON.stringify(params)}`;
function guardarHecha(clave, datos) {
  auto.hechas.delete(clave);
  auto.hechas.set(clave, datos);
  while (auto.hechas.size > 300) auto.hechas.delete(auto.hechas.keys().next().value);
}
/** Dibuja una curva que llegó del servidor (o ya estaba calculada) y dice cómo salió. */
function mostrarHecha(r, yaEstaba = false) {
  auto.datos = r;
  dibujarAuto();
  const { preparar, curva } = r.segundos;
  const tiempo = yaEstaba ? 'ya calculada' : preparar ? `preparado en ${preparar.toFixed(1)} s, curva en ${curva.toFixed(2)} s` : `curva en ${curva.toFixed(2)} s`;
  estadoAuto([`${r.set}: ${tiempo}.`, ...r.avisos].join(' '), r.avisos.length > 0);
}
const camposAuto = /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll('[data-param]')]);
function estadoAuto(texto, error = false) {
  const e = $('auto-estado');
  e.textContent = texto; e.classList.toggle('error', error);
}
const dibujarAuto = () => visor.automatica(auto.ver ? auto.datos : null, { haz: auto.haz, cl: auto.cl });

/** Pide la curva de `malla` con los parámetros del panel si cambió algo; los cambios de parámetro esperan un
 * poco, para no pedir una por cada tecla. */
function actualizarAuto(malla = auto.malla, inmediato = false) {
  auto.malla = malla;
  if (!auto.ver || !malla) {
    clearTimeout(auto.espera);
    auto.clave = ''; auto.datos = null; dibujarAuto();
    estadoAuto(auto.ver ? 'Abrí un modelo para ver su curva automática.' : '');
    return;
  }
  const malos = camposAuto.filter((c) => c.type !== 'checkbox' && !Number.isFinite(auto.params[c.dataset.param]));
  if (malos.length) { estadoAuto('Falta un valor en los parámetros.', true); return; }
  const clave = claveAuto(malla, auto.params);
  if (clave === auto.clave) return;                       // ya está dibujada o pedida
  clearTimeout(auto.espera);
  auto.clave = clave;
  const hecha = auto.hechas.get(clave);
  if (hecha) { auto.pedido++; mostrarHecha(hecha, true); return; }   // ya calculada: sin esperar
  if (auto.datos && auto.datos.malla !== malla) { auto.datos = null; dibujarAuto(); }   // era de otro modelo
  const params = { ...auto.params };
  auto.espera = setTimeout(() => pedirAuto(malla, params, clave), inmediato ? 0 : 300);
}

async function pedirAuto(malla, params, clave) {
  const n = ++auto.pedido;
  const lento = setTimeout(() => { if (n === auto.pedido) estadoAuto('Preparando el modelo (la primera vez tarda unos segundos)…'); }, 500);
  try {
    const r = { ...(await api.automatica(malla, params)), malla };
    guardarHecha(clave, r);
    if (n !== auto.pedido) return;                        // llegó tarde: ya se pidió otra
    mostrarHecha(r);
  } catch (e) {
    if (n !== auto.pedido) return;
    auto.datos = null; dibujarAuto();                     // la clave queda: no se reintenta hasta que algo cambie
    estadoAuto(e.message, true);
  } finally {
    clearTimeout(lento);
  }
}

function ponerCamposAuto() {
  for (const c of camposAuto) {
    const v = auto.params[c.dataset.param];
    if (c.type === 'checkbox') c.checked = !!v; else c.value = String(v);
  }
}
for (const c of camposAuto) {
  c.addEventListener('input', () => {
    const k = /** @type {string} */ (c.dataset.param);
    auto.params[k] = c.type === 'checkbox' ? c.checked : c.value === '' ? NaN : Number(c.value);
    if (k === 'smooth_times' && Number.isFinite(auto.params[k])) auto.params[k] = Math.round(auto.params[k]);
    actualizarAuto();
  });
}
/** "Generar todas las curvas": la curva de cada movimiento de los dos maxilares, de a dos pedidos (el servidor lee
 * dos modelos a la vez y prepara de a uno), con los parámetros de ahora. Se corta si se cancela o si cambian los
 * parámetros. */
async function generarTodas() {
  const nota = (texto, error = false) => { const e = $('auto-lote'); e.textContent = texto; e.classList.toggle('error', error); };
  const boton = /** @type {HTMLButtonElement} */ ($('auto-todas'));
  if (auto.lote) {                                         // corta entre un modelo y el siguiente
    auto.lote.cancelado = true;
    boton.disabled = true;
    nota('Cancelando: terminan los modelos que se están preparando…');
    return;
  }
  const items = [], vistas = new Set();
  for (const mx of estado.maxilar === 'sup' ? ['sup', 'inf'] : ['inf', 'sup']) {
    for (const m of numsLinea(mx)) {
      if (!m.malla || vistas.has(m.malla)) continue;    // una curva adicional usa la malla de su movimiento
      vistas.add(m.malla);
      items.push({ malla: m.malla, nombre: `${mx} ${m.num}` });
    }
  }
  if (!items.length) { nota('Primero creá o abrí un proyecto con modelos.', true); return; }
  if (camposAuto.some((c) => c.type !== 'checkbox' && !Number.isFinite(auto.params[c.dataset.param]))) { nota('Falta un valor en los parámetros.', true); return; }
  if (!auto.ver) {
    /** @type {HTMLInputElement} */ ($('auto-ver')).checked = true;
    auto.ver = true;
    try { localStorage.setItem('trimline.auto.ver', '1'); } catch { /* sin almacenamiento */ }
    auto.clave = ''; actualizarAuto(auto.malla, true);
  }
  const params = { ...auto.params }, firma = JSON.stringify(params);
  const lote = (auto.lote = { cancelado: false });
  boton.textContent = 'Cancelar';
  const t0 = performance.now(), segundos = () => Math.round((performance.now() - t0) / 1000);
  const fallas = /** @type {{ i: number, texto: string }[]} */ ([]);
  const enCurso = new Set();
  let siguiente = 0, terminadas = 0, listas = 0, corte = '';
  const avance = () => {
    if (!lote.cancelado) nota(`Generando… ${terminadas} de ${items.length} hechas${enCurso.size ? ` (ahora: ${[...enCurso].join(', ')})` : ''} · ${segundos()} s`);
  };
  // de a dos: mientras el servidor prepara uno, el siguiente se va leyendo de la carpeta
  const trabajar = async () => {
    while (siguiente < items.length) {
      if (lote.cancelado) { corte = 'Cancelado.'; return; }
      if (JSON.stringify(auto.params) !== firma) { corte = 'Se cambiaron los parámetros: generalas de nuevo.'; return; }
      const i = siguiente++, it = items[i];
      const clave = claveAuto(it.malla, params);
      enCurso.add(it.nombre); avance();
      try {
        if (!auto.hechas.has(clave)) guardarHecha(clave, { ...(await api.automatica(it.malla, params)), malla: it.malla });
        listas++;
        if (clave === auto.clave && !auto.datos) { auto.pedido++; mostrarHecha(auto.hechas.get(clave), true); }   // la que se mira
      } catch (e) {
        fallas.push({ i, texto: `${it.nombre}: ${e.message}` });
      }
      enCurso.delete(it.nombre); terminadas++; avance();
    }
  };
  await Promise.all([trabajar(), trabajar()]);
  auto.lote = null;
  boton.textContent = 'Generar todas las curvas';
  boton.disabled = false;
  const resumen = `${corte ? `${corte} ` : ''}Listas ${listas} de ${items.length} curvas (${segundos()} s).`;
  const no = fallas.sort((x, y) => x.i - y.i).map((f) => f.texto);
  nota(no.length ? `${resumen} No salieron ${no.length}: ${no.join(' · ')}` : resumen, no.length > 0 || !!corte);
}
$('auto-todas').addEventListener('click', generarTodas);
$('auto-restablecer').addEventListener('click', () => { auto.params = { ...auto.porDefecto }; ponerCamposAuto(); actualizarAuto(auto.malla, true); });
for (const [id, k] of /** @type {const} */ ([['auto-ver', 'ver'], ['auto-haz', 'haz'], ['auto-cl', 'cl']])) {
  const casilla = /** @type {HTMLInputElement} */ ($(id));
  try { casilla.checked = localStorage.getItem(`trimline.auto.${k}`) === '1'; } catch { /* sin almacenamiento */ }
  auto[k] = casilla.checked;
  casilla.addEventListener('change', () => {
    auto[k] = casilla.checked;
    try { localStorage.setItem(`trimline.auto.${k}`, casilla.checked ? '1' : '0'); } catch { /* sin almacenamiento */ }
    if (k === 'ver') { auto.clave = ''; actualizarAuto(auto.malla, true); } else dibujarAuto();
  });
}
api.parametrosAutomatica().then((p) => {
  auto.porDefecto = Object.fromEntries(camposAuto.map((c) => [c.dataset.param, p[/** @type {string} */ (c.dataset.param)]]));
  auto.params = { ...auto.porDefecto };
  ponerCamposAuto();
  actualizarAuto(auto.malla, true);
}).catch(() => estadoAuto('Este servidor no tiene la curva automática.', true));

function mostrar() {
  const mov = estado.maxilar ? numsLinea(estado.maxilar).find((m) => m.num === estado.num) : null;
  visor.mostrar(mov?.malla ?? null);
  visor.dibujar(mov ? curvas[estado.maxilar][estado.num] ?? null : null, estado.seleccion, estado.elegidos);
  visor.referencia(mov ? referencias[`${estado.maxilar}|${estado.num}`] ?? null : null);
  const marcas = mov && !esAdicional(estado.num) ? curvas[estado.maxilar][estado.num]?.laser ?? null : null;
  visor.laser(marcas);
  visor.logo(marcas, { ...logoDeEjemplo(), arriba: estado.archivos.find((a) => a.malla === mov?.malla)?.arriba ?? [0, 0, 1] });
  auto.malla = mov?.malla ?? null;
  // con la espera corta: recorrer la línea de tiempo no pide un modelo por cada movimiento que cruza
  if (auto.porDefecto.tool_radius !== undefined) actualizarAuto(auto.malla);
  const prop = mov ? propuestas[mov.malla] : null;
  visor.propuesta(prop?.propuesta ?? null, prop?.margen ?? null);
  pintarHud();
}

// ---------- puntos automáticos: los que propone la forma del modelo ----------
/** Lo que propuso el servidor, por malla: { propuesta: [{ id, tipo, pos }], margen: [{ tipo, pts }], dientes, cuerpos, metodo, segmentado }. */
const propuestas = /** @type {Record<string, any>} */ ({});
/** La malla donde se marcan los puntos: la del primer movimiento, o la de la curva adicional que se mira. */
function mallaDePuntos() {
  if (!estado.maxilar) return null;
  const num = esAdicional(estado.num) ? estado.num : base(estado.maxilar);
  const mov = numsLinea(estado.maxilar).find((m) => m.num === num);
  return mov ? { num, malla: mov.malla } : null;
}

async function proponerPuntos() {
  const donde = mallaDePuntos();
  if (!donde) { avisar('Primero creá o abrí un proyecto con modelos.', true); return; }
  if (estado.num !== donde.num) irA(donde.num);
  const nombre = estado.archivos.find((a) => a.malla === donde.malla)?.nombre ?? '';
  mostrarCarga('Segmentando…');
  progresoCarga(`Buscando el margen gingival y separando los dientes${nombre ? ` en ${nombre}` : ''}`);
  try {
    const r = await api.proponer(donde.malla);
    propuestas[donde.malla] = r;
    // segmentado por huella: el modelo se pinta por diente mientras se mira la propuesta
    visor.segmentacion(donde.malla, r.segmentado ? await api.etiquetas(donde.malla) : null);
    const cuenta = (t) => r.propuesta.filter((p) => p.tipo === t).length;
    avisar(`Propuestos: ${r.dientes} dientes, ${cuenta('v')} vestibulares, ${cuenta('l')} linguales y ${cuenta('e')} extremos`);
  } catch (e) {
    avisar(`No se pudieron proponer los puntos: ${e.message}`, true);
  } finally {
    cerrarCarga();
  }
  mostrar(); pintarPanel();
}

/** Reemplaza los puntos del maxilar (o de la curva adicional) por los propuestos. */
function usarPropuesta() {
  const donde = mallaDePuntos(), max = actual();
  const prop = donde && propuestas[donde.malla];
  if (!max || !prop) return;
  if (max.controladores.length && !confirm(`Se reemplazan los ${max.controladores.length} puntos por los ${prop.propuesta.length} propuestos. ¿Seguir? (Ctrl+Z lo deshace)`)) return;
  recordar();
  const sello = Date.now().toString(36);
  max.controladores = prop.propuesta.map((p) => ({ id: `c${sello}${p.id}`, tipo: p.tipo, claves: { [donde.num]: p.pos } }));
  max.inversas = {};
  delete propuestas[donde.malla];
  visor.segmentacion(donde.malla, null);
  estado.seleccion = null; estado.elegidos = new Set();
  if (estado.num !== donde.num) irA(donde.num);
  mostrar(); pintarPanel(); resolverTodo();
  avisar('Puntos propuestos aplicados: revisalos y ajustá la curva (Ctrl+Z vuelve atrás)');
}

function descartarPropuesta() {
  const donde = mallaDePuntos();
  if (donde) { delete propuestas[donde.malla]; visor.segmentacion(donde.malla, null); }
  mostrar(); pintarPanel();
}

// ---------- el servidor resuelve las curvas ----------
let turno = 0, espera = 0;
/** Pide la curva del movimiento que se mira ya, y la del resto un momento después. */
function resolverTodo({ soloActual = false } = {}) {
  const maxilar = estado.maxilar;
  if (!maxilar || !estado.num) return;
  if (esAdicional(estado.num) && !adicionales(maxilar).some((a) => a.num === estado.num)) return;
  const cuerpo = paraServidor(maxilar);
  const mio = ++turno;
  const recibir = (r) => {
    if (mio !== turno && soloActual) return;                 // llegó tarde: ya hay algo más nuevo
    Object.assign(curvas[maxilar], r.movimientos);
    if (Object.keys(referencias).length) pintarReferencias();
    if (maxilar === estado.maxilar && !arrastre) mostrar();
    else if (maxilar === estado.maxilar) visor.dibujar(curvas[maxilar][estado.num] ?? null, estado.seleccion, estado.elegidos);
  };
  const ya = esAdicional(estado.num) ? paraServidorAd(maxilar, estado.num) : cuerpo;
  api.resolver(ya, [estado.num]).then(recibir).catch((e) => avisar(e.message, true));
  clearTimeout(espera);
  if (soloActual) return;
  espera = setTimeout(() => {
    if (mio !== turno) return;
    const todo = (c) => api.resolver(c, null).then((r) => { if (mio === turno) recibir(r); }).catch((e) => avisar(e.message, true));
    todo(cuerpo);
    for (const a of adicionales(maxilar)) if (estado.maxilares[maxilar].adicionales[a.num].controladores.length) todo(paraServidorAd(maxilar, a.num));
  }, 120);
}

// ---------- deshacer y rehacer ----------
// Se guardan fotos de los maxilares (puntos, keyframes, manijas, deslizadores). Un arrastre
// entero es un solo paso: la foto se toma al empezar y se apila al soltar si algo cambió.
const historial = { atras: /** @type {string[]} */ ([]), adelante: /** @type {string[]} */ ([]) };
const foto = () => JSON.stringify(estado.maxilares);
/** Apila cómo estaba todo antes de un cambio (por defecto, ahora mismo). */
function recordar(antes = foto()) {
  if (historial.atras.at(-1) === antes) return;
  historial.atras.push(antes);
  if (historial.atras.length > 200) historial.atras.shift();
  historial.adelante.length = 0;
}
function olvidarHistorial() { historial.atras.length = 0; historial.adelante.length = 0; }
/** Deshace (desde = atras) o rehace (desde = adelante) un paso. */
function viajar(desde, hacia, texto) {
  const ahora = foto();
  while (desde.length && desde.at(-1) === ahora) desde.pop();          // pasos que no cambiaron nada
  if (!desde.length) { avisar(`No hay nada para ${texto}.`); return; }
  hacia.push(ahora);
  estado.maxilares = JSON.parse(/** @type {string} */ (desde.pop()));
  if (esAdicional(estado.num) && !actual()) estado.num = base(estado.maxilar);
  const max = actual();
  const ids = new Set(max?.controladores.map((c) => c.id) ?? []);
  if (estado.seleccion && !esInversa(estado.seleccion) && !ids.has(estado.seleccion)) estado.seleccion = null;
  estado.elegidos = new Set([...estado.elegidos].filter((id) => ids.has(id)));
  for (const m of Object.keys(MAXILARES)) curvas[m] = {};
  pintarPanel(); resolverTodo();
}
const deshacer = () => viajar(historial.atras, historial.adelante, 'deshacer');
const rehacer = () => viajar(historial.adelante, historial.atras, 'rehacer');

// ---------- curvas adicionales ----------
/**
 * Crea la adicional X<origen>: arranca como copia de ese movimiento (los puntos donde están ahí,
 * los mismos ajustes) y desde ahí se ajusta sola. Si ya existe, va a ella.
 */
async function crearAdicional(origen) {
  const maxilar = estado.maxilar;
  if (!maxilar || esAdicional(origen)) return;
  const max = estado.maxilares[maxilar], num = `X${origen}`;
  if (max.adicionales?.[num]) { irA(num); return; }
  try {
    // las posiciones de los puntos en el origen (con sus keyframes interpolados, sobre la malla)
    const r = curvas[maxilar][origen] ?? (await api.resolver(paraServidor(maxilar), [origen])).movimientos[origen];
    const pos = Object.fromEntries(r.controladores.map((c) => [c.id, c.pos]));
    const sin = sinAjusteDe(maxilar, origen);
    const copia = JSON.parse(JSON.stringify(max));
    recordar();
    max.adicionales = {
      ...max.adicionales,
      [num]: {
        origen, offset: copia.offset, amplitud: copia.amplitud, ancho: copia.ancho, inversas: copia.inversas ?? {},
        ...(copia.lingual ? { lingual: copia.lingual } : {}),
        controladores: copia.controladores.filter((c) => pos[c.id]).map((c) => ({
          ...c, claves: { [num]: pos[c.id] },
          // si el origen iba sin offset o sin festoneado, la copia también (en sus puntos)
          ...(sin.offset === false ? { offset: false } : {}), ...(sin.festoneado === false ? { festoneado: false } : {}),
        })),
      },
    };
    irA(num);
    pintarPanel(); resolverTodo();
    avisar(`Curva adicional ${num}: copia del ${origen}. Ajustala acá; se exporta sola, en su archivo.`);
  } catch (e) { avisar(e.message, true); }
}

function borrarAdicional(num) {
  const max = estado.maxilar ? estado.maxilares[estado.maxilar] : null;
  if (!max?.adicionales?.[num] || !confirm(`¿Borrar la curva adicional ${num}?`)) return;
  recordar();
  const origen = max.adicionales[num].origen;
  const { [num]: _, ...resto } = max.adicionales;
  if (Object.keys(resto).length) max.adicionales = resto; else delete max.adicionales;
  delete curvas[estado.maxilar][num];
  if (estado.num === num) { estado.seleccion = null; estado.elegidos = new Set(); irA(movimientos(estado.maxilar).some((m) => m.num === origen) ? origen : base(estado.maxilar)); }
  pintarPanel(); resolverTodo();
}

// ---------- gestos sobre el visor ----------
let arrastre = /** @type {{ id: string, movio: boolean, antes?: string, manija?: { lado: string, clave: number[], pos: number[] }, inversa?: { clave: string, desde: number[], previo: number[] } } | null} */ (null);
let ultimoPedido = 0;
/** Shift + arrastrar en un lugar vacío: el rectángulo que elige muchos puntos de una. */
let caja = /** @type {{ x0: number, y0: number } | null} */ (null);
function pintarCaja(x, y) {
  const e = $('caja');
  e.hidden = !caja;
  if (!caja) return;
  Object.assign(e.style, {
    left: `${Math.min(caja.x0, x)}px`, top: `${Math.min(caja.y0, y)}px`,
    width: `${Math.abs(x - caja.x0)}px`, height: `${Math.abs(y - caja.y0)}px`,
  });
}
const enLienzo = (ev) => { const r = visor.lienzo.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };

visor.lienzo.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return;                               // el derecho es de la cámara
  const [x, y] = enLienzo(ev);
  visor.lienzo.setPointerCapture(ev.pointerId);
  if (hud.bajar(x, y)) return;
  const max = actual();
  if (!max || !estado.num) return;
  // con una marca láser elegida, el clic la pone ahí aunque haya un punto de la curva cerca (los molares están
  // cerca de la encía): para mover los puntos, se apaga el modo
  if (esLaser(estado.modo) && !ev.shiftKey) {
    const golpe = visor.picar(x, y);
    if (golpe) ponerLaser(estado.modo, golpe.pos);
    return;
  }
  // primero las manijas del punto elegido: agarrarlas ajusta ese festón a mano
  const manija = estado.seleccion ? visor.manijaEn(x, y) : null;
  if (manija) {
    arrastre = { id: estado.seleccion, movio: false, manija, antes: foto() };
    return;
  }
  const id = visor.controladorEn(x, y);
  if (id && ev.shiftKey && !esInversa(id)) {
    // shift suma o saca el punto de la selección, sin arrastrar
    if (estado.elegidos.has(id)) {
      estado.elegidos.delete(id);
      estado.seleccion = [...estado.elegidos].at(-1) ?? null;
    } else {
      estado.elegidos.add(id);
      estado.seleccion = id;
    }
    mostrar(); pintarPanel();
    return;
  }
  if (id) {
    // agarrar uno que ya estaba elegido no deshace la selección
    if (!estado.elegidos.has(id)) estado.elegidos = esInversa(id) ? new Set() : new Set([id]);
    estado.seleccion = id;
    arrastre = { id, movio: false, antes: foto() };
    if (esInversa(id)) {
      const clave = id.slice(2);
      arrastre.inversa = { clave, desde: visor.posicion(id) ?? [0, 0, 0], previo: max.inversas?.[clave] ?? [0, 0, 0] };
    }
    mostrar(); pintarPanel();
    return;
  }
  if (ev.shiftKey) {
    caja = { x0: x, y0: y };
    pintarCaja(x, y);
    return;
  }
  if (!estado.modo) {
    // sin modo de marcar, un clic afuera de los puntos suelta la selección
    if (estado.seleccion || estado.elegidos.size) {
      estado.seleccion = null; estado.elegidos = new Set();
      mostrar(); pintarPanel();
    }
    return;
  }
  const golpe = visor.picar(x, y);
  if (!golpe) return;
  if (!esAdicional(estado.num) && estado.num !== base(estado.maxilar)) {
    avisar(`Los puntos se marcan en el primer movimiento (${base(estado.maxilar)}). Acá se mueven los que ya están.`, true);
    return;
  }
  if (estado.modo === 'e' && max.controladores.filter((c) => c.tipo === 'e').length >= 2) {
    avisar('Ya están los dos extremos: movelos o borrá uno.', true);
    return;
  }
  const aca = Point3d.from(golpe.pos);
  if (max.controladores.some((c) => c.claves[estado.num] && aca.distanceTo(c.claves[estado.num]) < 0.3)) return;
  const nuevo = { id: `c${Date.now().toString(36)}${Math.floor(Math.random() * 1e3)}`, tipo: estado.modo, claves: { [estado.num]: golpe.pos } };
  recordar();
  max.controladores.push(nuevo);
  estado.seleccion = nuevo.id;
  estado.elegidos = new Set([nuevo.id]);
  pintarPanel();
  resolverTodo();
});

visor.lienzo.addEventListener('pointermove', (ev) => {
  const [x, y] = enLienzo(ev);
  if (hud.arrastrando) { hud.mover(x); visor.lienzo.style.cursor = 'grabbing'; return; }
  if (caja) { pintarCaja(x, y); return; }
  if (!arrastre) {
    // sobre un control del visor (línea de tiempo, deslizadores, ⋯): la mano o el dedo
    const mano = ev.buttons === 0 ? hud.encima(x, y) : null;
    if (mano) { visor.resaltar(null); visor.lienzo.style.cursor = mano; return; }
    // sin arrastrar: el punto cercano se agranda, para saber que el clic lo agarra
    if (ev.buttons === 0) {
      const manija = estado.seleccion ? visor.manijaEn(x, y) : null;
      visor.resaltar(manija ? null : visor.controladorEn(x, y), !!manija || undefined);
    }
    return;
  }
  if (arrastre.inversa) {
    // el punto intermedio guarda cuánto se corrió de donde lo pone la curva: sigue a sus dientes
    const golpe = visor.picar(x, y);
    if (!golpe) return;
    const { clave, desde, previo } = arrastre.inversa;
    const max = actual();
    max.inversas = { ...max.inversas, [clave]: previo.map((v, k) => v + golpe.pos[k] - desde[k]) };
    arrastre.movio = true;
    visor.moverPunto(arrastre.id, golpe.pos);
    const ahora = performance.now();
    if (ahora - ultimoPedido > 60) { ultimoPedido = ahora; resolverTodo({ soloActual: true }); }
    return;
  }
  const c = actual().controladores.find((k) => k.id === arrastre.id);
  if (!c) return;
  if (arrastre.manija) {
    // la manija se guarda como vector desde su cresta: vale para todos los movimientos
    const { lado, clave } = arrastre.manija;
    const p = visor.enPlano(x, y, arrastre.manija.pos);
    c.manijas = { ...c.manijas, [lado]: [p[0] - clave[0], p[1] - clave[1], p[2] - clave[2]] };
    arrastre.movio = true;
    visor.moverManija(lado, p);
    const ahora = performance.now();
    if (ahora - ultimoPedido > 60) { ultimoPedido = ahora; resolverTodo({ soloActual: true }); }
    return;
  }
  const golpe = visor.picar(x, y);
  if (!golpe) return;
  // mover un punto en un movimiento le deja un keyframe ahí; los demás keyframes no se tocan
  c.claves[estado.num] = golpe.pos;
  arrastre.movio = true;
  visor.moverPunto(c.id, golpe.pos);
  const ahora = performance.now();
  if (ahora - ultimoPedido > 60) { ultimoPedido = ahora; resolverTodo({ soloActual: true }); }
});

function soltar(ev) {
  const [x, y] = enLienzo(ev);
  if (hud.arrastrando) { hud.soltar(x); visor.lienzo.style.cursor = hud.encima(x, y) ?? ''; return; }
  if (caja) {
    // los de adentro se suman a la selección
    const ids = visor.controladoresEn(caja.x0, caja.y0, x, y);
    caja = null;
    pintarCaja(x, y);
    if (!ids.length) return;
    if (esInversa(estado.seleccion)) estado.seleccion = null;
    for (const id of ids) estado.elegidos.add(id);
    estado.seleccion ??= ids.at(-1) ?? null;
    mostrar(); pintarPanel();
    avisar(`${estado.elegidos.size} puntos elegidos`);
    return;
  }
  if (!arrastre) return;
  const { movio, antes } = arrastre;
  arrastre = null;
  if (movio && antes) recordar(antes);
  if (movio) resolverTodo(); else mostrar();
  pintarPanel();
}
visor.lienzo.addEventListener('pointerup', soltar);
visor.lienzo.addEventListener('pointercancel', soltar);
visor.lienzo.addEventListener('pointerleave', () => { hud.encima(-1e4, -1e4); visor.lienzo.style.cursor = ''; });
// el menú del navegador no: en Windows el clic derecho llega al soltar, y para entonces el
// mouse ya está sobre nuestro menú (no sobre el lienzo)
document.querySelector('main')?.addEventListener('contextmenu', (ev) => ev.preventDefault());

// clic derecho sobre un movimiento de la línea de tiempo: si lleva offset y festoneado. Se
// atrapa antes que la cámara (que orbita con el derecho).
const menuMov = $('menu-mov');
let menuNum = /** @type {string | null} */ (null);
/** El movimiento cuyo menú se cerró con este mismo clic (para que el ⋯ abra y cierre). */
let menuRecienCerrado = /** @type {string | null} */ (null);
/** `arriba`: desde el ⋯ (en `ev`, su borde de abajo): el menú va encima, sin taparlo. */
function abrirMenuMov(num, ev, arriba = false) {
  menuNum = num;
  pintarMenuMov();
  const caja = $('visor').getBoundingClientRect();
  menuMov.hidden = false;
  const x = Math.min(ev.clientX - caja.left - (arriba ? menuMov.offsetWidth / 2 : 0), caja.width - menuMov.offsetWidth - 8);
  const y = arriba ? ev.clientY - caja.top - 30 - menuMov.offsetHeight
    : Math.min(ev.clientY - caja.top, caja.height - menuMov.offsetHeight - 8);
  Object.assign(menuMov.style, { left: `${Math.max(8, x)}px`, top: `${Math.max(8, y)}px` });
}
function cerrarMenuMov() { menuMov.hidden = true; menuNum = null; }
function pintarMenuMov() {
  if (!menuNum || !estado.maxilar) return;
  const ad = esAdicional(menuNum);
  for (const e of /** @type {NodeListOf<HTMLElement>} */ (menuMov.querySelectorAll('.solo-mov'))) e.hidden = ad;
  /** @type {HTMLElement} */ ($('menu-borrar-adicional')).hidden = !ad;
  const crear = /** @type {HTMLButtonElement} */ ($('menu-adicional'));
  crear.hidden = ad;
  crear.textContent = estado.maxilares[estado.maxilar].adicionales?.[`X${menuNum}`] ? `Ir a la curva adicional X${menuNum}` : `Crear curva adicional (X${menuNum})`;
  const s = sinAjusteDe(estado.maxilar, menuNum);
  /** @type {HTMLElement} */ (menuMov.querySelector('.titulo-menu')).textContent = ad
    ? `${MAXILARES[estado.maxilar]} · curva adicional ${menuNum}` : `${MAXILARES[estado.maxilar]} · movimiento ${menuNum}`;
  for (const caja of /** @type {NodeListOf<HTMLInputElement>} */ (menuMov.querySelectorAll('input[data-campo]'))) {
    caja.checked = s[/** @type {string} */ (caja.dataset.campo)] !== false;
  }
  const nums = movimientos(estado.maxilar).map((m) => m.num);
  const despues = nums.slice(nums.indexOf(menuNum) + 1);
  const hasta = /** @type {HTMLSelectElement} */ ($('menu-hasta'));
  hasta.replaceChildren(new Option('—', ''), ...despues.map((n) => new Option(n, n)));
  /** @type {HTMLElement} */ (hasta.closest('label')).hidden = !despues.length || ad;
}
$('menu-adicional').addEventListener('click', () => { const num = menuNum; cerrarMenuMov(); if (num) crearAdicional(num); });
$('menu-borrar-adicional').addEventListener('click', () => { const num = menuNum; cerrarMenuMov(); if (num) borrarAdicional(num); });
$('visor').addEventListener('pointerdown', (ev) => {
  menuRecienCerrado = null;
  if (!menuMov.hidden && !menuMov.contains(/** @type {Node} */ (ev.target))) { menuRecienCerrado = menuNum; cerrarMenuMov(); }
  if (ev.button !== 2 || !estado.maxilar) return;
  const [x, y] = enLienzo(ev);
  const num = hud.movimientoEn(x, y);
  if (!num) return;
  ev.stopPropagation();                                       // que no orbite
  abrirMenuMov(num, ev);
}, { capture: true });
for (const caja of /** @type {NodeListOf<HTMLInputElement>} */ (menuMov.querySelectorAll('input[data-campo]'))) {
  caja.addEventListener('change', () => {
    if (menuNum && estado.maxilar) ponerAjuste(estado.maxilar, [menuNum], /** @type {string} */ (caja.dataset.campo), caja.checked);
    pintarMenuMov();
  });
}
// "igual hasta el": copia lo de este movimiento a los siguientes, hasta el elegido
$('menu-hasta').addEventListener('change', (ev) => {
  const hasta = /** @type {HTMLSelectElement} */ (ev.target).value;
  if (!hasta || !menuNum || !estado.maxilar) return;
  const nums = movimientos(estado.maxilar).map((m) => m.num);
  const tramo = nums.slice(nums.indexOf(menuNum), nums.indexOf(hasta) + 1);
  const s = sinAjusteDe(estado.maxilar, menuNum);
  const max = estado.maxilares[estado.maxilar];
  recordar();
  const sa = { ...max.sinAjuste };
  for (const n of tramo) { if (Object.keys(s).length) sa[n] = { ...s }; else delete sa[n]; }
  if (Object.keys(sa).length) max.sinAjuste = sa; else delete max.sinAjuste;
  avisar(`Movimientos ${menuNum} a ${hasta}: ${s.offset === false || s.festoneado === false ? `sin ${[s.offset === false && 'offset', s.festoneado === false && 'festoneado'].filter(Boolean).join(' ni ')}` : 'con offset y festoneado'}.`);
  cerrarMenuMov();
  pintarPanel(); resolverTodo();
});

let antesDeDeslizar = /** @type {string | null} */ (null);
function deslizar(id, valor, final) {
  const max = actual();
  if (!max) return;
  antesDeDeslizar ??= foto();
  // 'l.<campo>': el del lado lingual (con el candado abierto); si no, el general / vestibular
  if (id.startsWith('l.')) { if (max.lingual) max.lingual[id.slice(2)] = valor; } else max[id] = valor;
  if (final) { recordar(antesDeDeslizar); antesDeDeslizar = null; }
  pintarHud();
  const ahora = performance.now();
  if (final) resolverTodo();
  else if (ahora - ultimoPedido > 60) { ultimoPedido = ahora; resolverTodo({ soloActual: true }); }
}

/**
 * El candado de los deslizadores: cerrado, offset, festoneado y ancho valen igual para vestibular
 * y lingual; abierto, el lingual tiene los suyos (arrancan iguales). Al cerrarlo quedan los vestibulares.
 */
function candado() {
  const max = actual();
  if (!max) return;
  recordar();
  if (max.lingual) delete max.lingual;
  else max.lingual = { offset: max.offset, amplitud: max.amplitud, ancho: max.ancho };
  pintarHud(); resolverTodo();
}

/** Saca lo que se le hizo a mano a un punto intermedio: vuelve adonde lo pone la curva. */
function restablecerInversa() {
  const max = actual();
  const clave = estado.seleccion?.slice(2);
  if (!max || !clave || !max.inversas?.[clave]) return;
  recordar();
  const { [clave]: _, ...resto } = max.inversas;
  max.inversas = resto;
  pintarPanel(); resolverTodo();
}

function borrarPunto() {
  const max = actual();
  if (!max || !estado.seleccion) return;
  if (esInversa(estado.seleccion)) { restablecerInversa(); return; }
  recordar();
  const borrar = new Set([...estado.elegidos, estado.seleccion]);
  max.controladores = max.controladores.filter((c) => !borrar.has(c.id));
  // los ajustes de los puntos intermedios de esos dientes ya no tienen a quién seguir
  max.inversas = Object.fromEntries(Object.entries(max.inversas ?? {}).filter(([k]) => !k.split('|').some((id) => borrar.has(id))));
  estado.seleccion = null;
  estado.elegidos = new Set();
  curvas[estado.maxilar] = {};
  pintarPanel(); resolverTodo();
}

function restablecerFeston() {
  if (esInversa(estado.seleccion)) { restablecerInversa(); return; }
  const c = actual()?.controladores.find((k) => k.id === estado.seleccion);
  if (!c?.manijas) return;
  recordar();
  delete c.manijas;
  pintarPanel(); resolverTodo();
}

function quitarClave() {
  const max = actual();
  const c = max?.controladores.find((k) => k.id === estado.seleccion);
  if (!c || !estado.num) return;
  if (!c.claves[estado.num]) { avisar('Ese punto no tiene keyframe en este movimiento.'); return; }
  if (Object.keys(c.claves).filter((k) => numsEditables().includes(k)).length <= 1) {
    avisar('Es el único keyframe del punto: para sacarlo, borrá el punto.', true);
    return;
  }
  recordar();
  delete c.claves[estado.num];
  pintarPanel(); resolverTodo();
}

window.addEventListener('keydown', (ev) => {
  const ctrl = ev.ctrlKey || ev.metaKey, tecla = ev.key.toLowerCase();
  if (asistente.open) { if (ctrl && tecla === 's') ev.preventDefault(); return; }
  if (ctrl && tecla === 's') { ev.preventDefault(); guardar(ev.shiftKey); return; }
  if (/** @type {HTMLElement} */ (ev.target).matches('input, select, textarea')) return;
  if (ctrl && (tecla === 'z' || tecla === 'y')) {
    ev.preventDefault();
    if (tecla === 'y' || ev.shiftKey) rehacer(); else deshacer();
    return;
  }
  if (ctrl) return;
  const nums = estado.maxilar ? numsLinea(estado.maxilar).map((m) => m.num) : [];
  const i = nums.indexOf(estado.num ?? '');
  if (ev.key === 'ArrowRight' && i >= 0 && i < nums.length - 1) irA(nums[i + 1]);
  else if (ev.key === 'ArrowLeft' && i > 0) irA(nums[i - 1]);
  else if (ev.key === 'Delete' || ev.key === 'Backspace') borrarPunto();
  else if (ev.key === 'k' || ev.key === 'K') quitarClave();
  else if (ev.key === '1') elegirModo('v');
  else if (ev.key === '2') elegirModo('l');
  else if (ev.key === '3') elegirModo('e');
  else if (ev.key === '4') elegirModo('1');
  else if (ev.key === '5') elegirModo('2');
  else if (ev.key === 'Escape') { if (!menuMov.hidden) cerrarMenuMov(); else { estado.modo = null; pintarPanel(); } }
  else return;
  ev.preventDefault();
});

// ---------- marcas láser: punto 1 y 2, aparte de la curva ----------
// Tienen keyframes como los puntos de la curva: se ponen en un movimiento y en los demás quedan donde estaban
// (o a mitad de camino entre dos keyframes), apoyadas sobre cada modelo. Un clic en otro movimiento las corre
// solo desde ahí. Se exportan en <ID> LASER.pts.
/** Pone (o corre) la marca láser `id` en el movimiento que se mira. */
function ponerLaser(id, pos) {
  if (esAdicional(estado.num)) { avisar('Las marcas láser van en los movimientos, no en las curvas adicionales.', true); return; }
  const max = estado.maxilares[estado.maxilar];
  recordar();
  const lista = max.laser ?? (max.laser = []);
  const marca = lista.find((m) => m.id === id);
  if (marca) marca.claves = { ...marca.claves, [estado.num]: pos };
  else lista.push({ id, claves: { [estado.num]: pos } });
  pintarPanel();
  resolverTodo();
}

/** El logo que se muestra proyectado en cada marca: solo de ejemplo (el real lo pone la celda), queda en el navegador. */
function logoDeEjemplo() {
  const texto = /** @type {HTMLInputElement} */ ($('logo-texto')).value;
  const alto = Number(/** @type {HTMLInputElement} */ ($('logo-alto')).value);
  return { texto, alto };
}
for (const [id, clave] of [['logo-texto', 'trimline.logo.texto'], ['logo-alto', 'trimline.logo.alto']]) {
  const campo = /** @type {HTMLInputElement} */ ($(id));
  const guardado = localStorage.getItem(clave);
  if (guardado !== null) campo.value = guardado;
  campo.addEventListener('input', () => { localStorage.setItem(clave, campo.value); mostrar(); });
}

function borrarLaser() {
  const max = estado.maxilar ? estado.maxilares[estado.maxilar] : null;
  if (!max?.laser?.length) return;
  recordar();
  max.laser = [];
  if (esLaser(estado.modo)) estado.modo = null;
  pintarPanel();
  resolverTodo();
  avisar('Marcas láser borradas en todos los movimientos (Ctrl+Z para volver).');
}

function pintarLaser() {
  const max = estado.maxilar ? estado.maxilares[estado.maxilar] : null;
  const lista = max?.laser ?? [];
  /** @type {HTMLButtonElement} */ ($('borrar-laser')).disabled = !lista.length;
  if (!max) { $('cuenta-laser').textContent = ''; return; }
  const estadoDe = (id) => {
    const claves = Object.keys(lista.find((m) => m.id === id)?.claves ?? {}).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return claves.length ? `puesto (keyframe en ${claves.join(', ')})` : 'falta';
  };
  const puestas = lista.filter((m) => Object.keys(m.claves ?? {}).length).length;
  $('cuenta-laser').textContent = `Punto 1: ${estadoDe('1')} · punto 2: ${estadoDe('2')}.`
    + (puestas === 2 ? ` Se exportan aparte, en ${idCaso()} LASER.pts.` : puestas === 1 ? ' Para exportar hacen falta las dos.' : ' Opcional: sobre los molares, para el marcado láser.');
}

/** Los modos son interruptores: elegir el que ya está prendido lo apaga. */
function elegirModo(modo) { estado.modo = estado.modo === modo ? null : modo; pintarPanel(); }

// ---------- el HUD ----------
function pintarHud() {
  const max = actual();
  if (!max || !estado.maxilar) { hud.definir(null); pintarProyecto(); return; }
  const nums = numsLinea(estado.maxilar).map((m) => m.num);
  const claves = new Set(max.controladores.flatMap((c) => Object.keys(c.claves)));
  const ad = esAdicional(estado.num) ? max : null;
  const sel = max.controladores.find((c) => c.id === estado.seleccion);
  // los movimientos que van sin offset (o) o sin festoneado (f)
  const marcas = Object.fromEntries(nums.map((n) => {
    const s = sinAjusteDe(estado.maxilar, n);
    return [n, `${s.offset === false ? 'o' : ''}${s.festoneado === false ? 'f' : ''}`];
  }).filter(([, m]) => m));
  const aca = sinAjusteDe(estado.maxilar, estado.num);
  const sinAca = [aca.offset === false && 'offset', aca.festoneado === false && 'festoneado'].filter(Boolean);
  const apagado = (id) => (id === 'offset' && aca.offset === false) || (id === 'amplitud' && aca.festoneado === false);
  hud.definir({
    linea: {
      titulo: ad ? `${MAXILARES[estado.maxilar]} · curva adicional ${estado.num} (sobre el ${ad.origen}, se exporta aparte)`
        : `${MAXILARES[estado.maxilar]} · movimiento ${estado.num}${estado.num === nums[0] ? ' (base)' : ''}${sinAca.length ? ` · sin ${sinAca.join(' ni ')}` : ''}`,
      nums, actual: estado.num, claves, clavesSel: new Set(sel ? Object.keys(sel.claves) : []), marcas,
      extra: new Set(nums.filter(esAdicional)),
    },
    deslizadores: max.lingual
      ? [...DESLIZADORES.map((d) => ({ ...d, titulo: `${d.titulo} V`, valor: max[d.id], fila: 1, apagado: apagado(d.id) })),
         ...DESLIZADORES.map((d) => ({ ...d, id: `l.${d.id}`, titulo: `${d.titulo} L`, valor: max.lingual[d.id] ?? max[d.id], fila: 0, apagado: apagado(d.id) }))]
      : DESLIZADORES.map((d) => ({ ...d, valor: max[d.id], apagado: apagado(d.id) })),
    botones: [{
      id: 'candado', texto: max.lingual ? '🔓' : '🔒', activo: !max.lingual,
      leyenda: max.lingual ? 'V ≠ L' : 'V = L',
    }],
  });
  pintarProyecto();
}

// ---------- el panel ----------
function pintarPanel() {
  const cuerpo = /** @type {HTMLElement} */ (document.querySelector('#tabla tbody'));
  cuerpo.replaceChildren(...estado.archivos.map((a, i) => {
    const tr = document.createElement('tr');
    tr.className = [a.usar ? '' : 'sin', a.usar && a.maxilar && base(a.maxilar) === a.mov ? 'base' : ''].join(' ').trim();
    tr.innerHTML = `<td><input type="checkbox" data-i="${i}" data-campo="usar" ${a.usar ? 'checked' : ''}></td>
      <td class="nombre"></td>
      <td><select data-i="${i}" data-campo="maxilar"><option value="">?</option>${Object.entries(MAXILARES).map(([k, t]) => `<option value="${k}" ${a.maxilar === k ? 'selected' : ''}>${t.slice(0, 3)}</option>`).join('')}</select></td>
      <td><input type="text" data-i="${i}" data-campo="mov" value="${a.mov}" maxlength="3"></td>
      ${['offset', 'festoneado'].map((campo) => {
        const sin = a.maxilar && a.mov ? sinAjusteDe(a.maxilar, a.mov)[campo] === false : false;
        return `<td class="aj"><input type="checkbox" data-i="${i}" data-campo="aj-${campo}" ${sin ? '' : 'checked'} ${a.usar && a.maxilar && a.mov ? '' : 'disabled'}></td>`;
      }).join('')}`;
    const nombre = /** @type {HTMLElement} */ (tr.querySelector('.nombre'));
    nombre.textContent = a.nombre; nombre.title = a.nombre;
    return tr;
  }));

  $('maxilares').replaceChildren(...Object.entries(MAXILARES).filter(([k]) => movimientos(k).length).map(([k, titulo]) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = `${titulo} (${movimientos(k).length} mov.)`;
    b.classList.toggle('activo', k === estado.maxilar);
    b.addEventListener('click', () => elegirMaxilar(k));
    return b;
  }));

  for (const b of document.querySelectorAll('#modos button, #modos-laser button[data-modo]')) b.classList.toggle('activo', /** @type {HTMLElement} */ (b).dataset.modo === estado.modo);
  pintarLaser();
  const max = actual();
  const cuenta = (t) => max?.controladores.filter((c) => c.tipo === t).length ?? 0;
  $('cuenta').textContent = max
    ? `Vestibulares ${cuenta('v')} · linguales ${cuenta('l')} · extremos ${cuenta('e')}/2. ${estado.modo ? `Marcando: ${MODOS[estado.modo]}.` : 'Sin marcar: prendé un modo para agregar puntos.'}`
    : 'Cargá los modelos para empezar.';
  /** @type {HTMLButtonElement} */ ($('borrar-punto')).disabled = !estado.seleccion;
  const sel = max?.controladores.find((c) => c.id === estado.seleccion);
  /** @type {HTMLButtonElement} */ ($('borrar-clave')).disabled = !(sel && estado.num && sel.claves[estado.num] && estado.num !== base(estado.maxilar) && !esAdicional(estado.num));
  const inversa = esInversa(estado.seleccion) ? max?.inversas?.[estado.seleccion.slice(2)] : null;
  /** @type {HTMLButtonElement} */ ($('restablecer')).disabled = !(sel?.manijas || inversa);
  const donde = mallaDePuntos();
  const prop = donde ? propuestas[donde.malla] : null;
  /** @type {HTMLButtonElement} */ ($('proponer')).disabled = !donde;
  /** @type {HTMLButtonElement} */ ($('usar-propuesta')).disabled = !prop;
  /** @type {HTMLButtonElement} */ ($('descartar-propuesta')).disabled = !prop;
  $('info-propuesta').textContent = prop
    ? `${prop.dientes} dientes, por ${prop.metodo}${prop.segmentado ? ' (cada diente pintado de un color)' : ''}${prop.cuerpos > 1 && !prop.segmentado ? `; el archivo trae ${prop.cuerpos} mallas: se usó la más grande` : ''}.`
    : '';
  // las casillas muestran a los elegidos: tildada si todos siguen, a medias si algunos
  const elegidos = max?.controladores.filter((c) => estado.elegidos.has(c.id)) ?? [];
  // en un movimiento que va sin offset o sin festoneado, ningún punto lo sigue ahí: la casilla
  // se ve destildada y no se toca (cambiarla acá cambiaría esos puntos en todos los movimientos)
  const sinAca = estado.maxilar && !esAdicional(estado.num) ? sinAjusteDe(estado.maxilar, estado.num) : {};
  for (const campo of ['offset', 'festoneado']) {
    const caja = /** @type {HTMLInputElement} */ ($(`usa-${campo}`));
    const sinEste = sinAca[campo] === false;
    const siguen = elegidos.filter((c) => c[campo] !== false).length;
    caja.disabled = !elegidos.length || sinEste;
    caja.checked = !sinEste && elegidos.length > 0 && siguen === elegidos.length;
    caja.indeterminate = !sinEste && siguen > 0 && siguen < elegidos.length;
    /** @type {HTMLElement} */ (caja.parentElement).title = sinEste
      ? `El movimiento ${estado.num} va sin ${campo}: se cambia con ⋯ en la línea de tiempo (o en Modelos)`
      : `Si los puntos elegidos siguen al ${campo}, en todos los movimientos`;
  }
  const notaSin = [sinAca.offset === false && 'offset', sinAca.festoneado === false && 'festoneado'].filter(Boolean);
  $('nota-sin').hidden = !notaSin.length;
  $('nota-sin').textContent = notaSin.length
    ? `El movimiento ${estado.num} va sin ${notaSin.join(' ni ')}: ahí ningún punto lo sigue. Se cambia con ⋯ en la línea de tiempo.` : '';
  $('sin-modelos').hidden = estado.archivos.length > 0;
  $('faltantes').hidden = !pendientes.length;
  $('faltan-texto').textContent = pendientes.length
    ? `Faltan ${pendientes.length} modelos (no estaban en su ruta): ${pendientes.map((p) => p.nombre).join(', ')}.` : '';
  pintarReferencias();
  pintarHud();
}

function pintarReferencias() {
  $('referencias').replaceChildren(...Object.keys(referencias).sort().map((clave) => {
    const li = document.createElement('li');
    const [maxilar, mov] = clave.split('|'), sep = separacion(clave);
    li.textContent = `${MAXILARES[maxilar] ?? maxilar} ${mov}: ${sep ? `separación media ${sep.media.toFixed(2)} mm, máxima ${sep.max.toFixed(2)} mm` : 'todavía sin curva para comparar'}`;
    return li;
  }));
  /** @type {HTMLButtonElement} */ ($('quitar-referencias')).disabled = !Object.keys(referencias).length;
}

$('tabla').addEventListener('change', (ev) => {
  const el = /** @type {HTMLInputElement} */ (ev.target);
  const a = estado.archivos[Number(el.dataset.i)];
  if (!a) return;
  if (el.dataset.campo?.startsWith('aj-')) {
    if (a.maxilar && a.mov) ponerAjuste(a.maxilar, [a.mov], el.dataset.campo.slice(3), el.checked);
    return;
  }
  if (el.dataset.campo === 'usar') a.usar = el.checked;
  else if (el.dataset.campo === 'maxilar') a.maxilar = el.value || null;
  else if (el.dataset.campo === 'mov') a.mov = el.value.trim() === '' ? '' : el.value.trim().padStart(2, '0');
  curvas.sup = {}; curvas.inf = {};
  alCambiarArchivos();
});

for (const b of document.querySelectorAll('#modos button, #modos-laser button[data-modo]')) b.addEventListener('click', () => elegirModo(/** @type {HTMLElement} */ (b).dataset.modo));
$('borrar-laser').addEventListener('click', borrarLaser);
$('borrar-punto').addEventListener('click', borrarPunto);
$('borrar-clave').addEventListener('click', quitarClave);
$('restablecer').addEventListener('click', restablecerFeston);
$('proponer').addEventListener('click', proponerPuntos);
$('usar-propuesta').addEventListener('click', usarPropuesta);
$('descartar-propuesta').addEventListener('click', descartarPropuesta);
for (const campo of ['offset', 'festoneado']) {
  $(`usa-${campo}`).addEventListener('change', (ev) => {
    const sigue = /** @type {HTMLInputElement} */ (ev.target).checked;
    recordar();
    for (const c of actual()?.controladores ?? []) {
      if (!estado.elegidos.has(c.id)) continue;
      if (sigue) delete c[campo]; else c[campo] = false;
    }
    pintarPanel(); resolverTodo();
  });
}

// ---------- el panel: un paso por vez, con pestañas y anterior / siguiente ----------
const guardado = (clave, valor) => {
  try { if (valor === undefined) return localStorage.getItem(clave); localStorage.setItem(clave, valor); } catch { /* sin almacenamiento */ }
  return null;
};
const pasos = /** @type {HTMLElement[]} */ ([...document.querySelectorAll('#pasos section')]);
const pestanas = /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll('#pestanas button')]);
function irAPaso(nombre) {
  const i = Math.max(0, pasos.findIndex((p) => p.dataset.paso === nombre));
  pasos.forEach((p, k) => { p.hidden = k !== i; });
  pestanas.forEach((b) => b.setAttribute('aria-selected', String(b.dataset.paso === pasos[i].dataset.paso)));
  pestanas.find((b) => b.dataset.paso === pasos[i].dataset.paso)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  /** @type {HTMLButtonElement} */ ($('anterior')).disabled = i === 0;
  /** @type {HTMLButtonElement} */ ($('siguiente')).disabled = i === pasos.length - 1;
  $('paso-actual').textContent = `${i + 1} de ${pasos.length} · ${pasos[i].dataset.titulo}`;
  $('pasos').scrollTop = 0;
  guardado('trimline.paso', pasos[i].dataset.paso);
}
const pasoActual = () => pasos.findIndex((p) => !p.hidden);
for (const b of pestanas) b.addEventListener('click', () => irAPaso(b.dataset.paso));
$('anterior').addEventListener('click', () => irAPaso(pasos[Math.max(0, pasoActual() - 1)].dataset.paso));
$('siguiente').addEventListener('click', () => irAPaso(pasos[Math.min(pasos.length - 1, pasoActual() + 1)].dataset.paso));
irAPaso(guardado('trimline.paso') ?? pasos[0].dataset.paso);

// el ancho del panel se cambia arrastrando el borde, y se puede esconder del todo
const ANCHO_PANEL = [320, 720];
function anchoPanel(px) {
  const w = Math.round(Math.min(ANCHO_PANEL[1], Math.max(ANCHO_PANEL[0], px)));
  document.documentElement.style.setProperty('--panel', `${w}px`);
  return w;
}
anchoPanel(Number(guardado('trimline.panel')) || 340);
const borde = $('borde');
borde.addEventListener('pointerdown', (ev) => {
  borde.setPointerCapture(ev.pointerId);
  borde.classList.add('arrastrando');
});
borde.addEventListener('pointermove', (ev) => {
  if (borde.classList.contains('arrastrando')) anchoPanel(window.innerWidth - ev.clientX);
});
borde.addEventListener('pointerup', (ev) => {
  borde.classList.remove('arrastrando');
  guardado('trimline.panel', String(anchoPanel(window.innerWidth - ev.clientX)));
});
borde.addEventListener('dblclick', () => guardado('trimline.panel', String(anchoPanel(340))));
function verPanel(ver) {
  document.body.classList.toggle('sin-panel', !ver);
  $('mostrar-panel').hidden = ver;
  guardado('trimline.sin-panel', ver ? '0' : '1');
}
$('esconder-panel').addEventListener('click', () => verPanel(false));
$('mostrar-panel').addEventListener('click', () => verPanel(true));
verPanel(guardado('trimline.sin-panel') !== '1');

// la transparencia del modelo, por si la curva queda detrás
const opacidad = /** @type {HTMLInputElement} */ ($('opacidad-modelo'));
function ponerOpacidad(v) {
  opacidad.value = String(v);
  $('opacidad-valor').textContent = `${Math.round(v * 100)}%`;
  visor.opacidad(v);
}
opacidad.addEventListener('input', () => { ponerOpacidad(Number(opacidad.value)); guardado('trimline.opacidad', opacidad.value); });
ponerOpacidad(Number(guardado('trimline.opacidad')) || 1);

$('elegir-referencia').addEventListener('click', () => $('archivo-referencia').click());
$('archivo-referencia').addEventListener('change', (ev) => { const el = /** @type {HTMLInputElement} */ (ev.target); cargarReferencias([...(el.files ?? [])]); el.value = ''; });
$('quitar-referencias').addEventListener('click', () => { referencias = {}; pintarPanel(); mostrar(); });
$('buscar-faltantes').addEventListener('click', buscarFaltantes);
for (const tipo of ['dragenter', 'dragover', 'dragleave']) document.addEventListener(tipo, (ev) => ev.preventDefault());
document.addEventListener('drop', (ev) => {
  ev.preventDefault();
  $('asistente-soltar').classList.remove('encima');
  // con el asistente abierto, lo que se suelta (en cualquier parte) son los modelos del proyecto nuevo
  if (asistente.open) soltarEnAsistente(ev.dataTransfer?.files ?? []);
  else soltarArchivos(ev.dataTransfer?.files ?? []);
});
document.addEventListener('dragover', () => $('asistente-soltar').classList.toggle('encima', asistente.open));
document.addEventListener('dragleave', (ev) => { if (!ev.relatedTarget) $('asistente-soltar').classList.remove('encima'); });

// ---------- exportar, guardar y abrir ----------
/** Descarga común, para los navegadores que no dejan elegir dónde guardar. */
function bajar(nombre, contenido, tipo = 'text/plain') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(contenido instanceof Blob ? contenido : new Blob([contenido], { type: tipo }));
  a.download = nombre;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const idCaso = () => /** @type {HTMLInputElement} */ ($('caso')).value.trim() || 'caso';
const elegirDonde = 'showSaveFilePicker' in window;

// Exportar: los .pts para la máquina. Los escribe el servidor en la carpeta elegida: el
// selector del navegador no deja elegir carpetas "del sistema" (Escritorio, Descargas...).
// Por defecto se exporta en <caso>\Curvas, la estructura de la celda KUKA: <caso>\Impresos\ los STL impresos (los que
// salen de LargeMeshFab) y <caso>\Curvas\ las curvas dibujadas sobre ellos, con el mismo nombre. Si no existe, el
// servidor la crea. Si para un proyecto se elige otra, esa queda guardada en el .trimline (exportar.propia); la
// última que se usó solo sirve si los modelos no tienen carpeta (se arrastraron al programa).
const campoCarpeta = /** @type {HTMLInputElement} */ ($('carpeta'));
let carpetaPropia = false;
try { campoCarpeta.value = localStorage.getItem('trimline.carpeta') ?? ''; } catch { /* sin almacenamiento */ }
function ponerCarpeta(carpeta, propia = true) {
  campoCarpeta.value = carpeta ?? '';
  campoCarpeta.title = campoCarpeta.value;
  carpetaPropia = propia;
  try { localStorage.setItem('trimline.carpeta', campoCarpeta.value); } catch { /* idem */ }
  if (propia) pintarProyecto();                             // queda con el proyecto: hay que guardarlo
}
const IMPRESOS = 'Impresos', CURVAS = 'Curvas';
/** La carpeta de los modelos: la del primer modelo que se sabe de dónde vino. */
const carpetaDeModelos = () => carpetaDe(estado.archivos.find((a) => a.ruta)?.ruta);
/** La carpeta del caso si se reconoce la estructura: la de más arriba que se llama como el ID
 * (`XX000 Apellido Nombre`), si no la que tiene los modelos en Impresos. null si no se reconoce. */
function casoReconocido(carpeta) {
  if (!carpeta) return null;
  const sep = carpeta.includes('\\') ? '\\' : '/';
  const partes = carpeta.split(/[\\/]/);
  const id = idCaso().toUpperCase();
  const delId = (p) => id !== 'CASO' && p.toUpperCase().startsWith(id) && !/[A-Za-z0-9]/.test(p.charAt(id.length));
  let hasta = partes.findIndex((p, i) => i > 0 && delId(p)) + 1;
  if (!hasta && partes.at(-1)?.toLowerCase() === IMPRESOS.toLowerCase()) hasta = partes.length - 1;
  return hasta ? partes.slice(0, hasta).join(sep) : null;
}
/** La carpeta del caso: la reconocida, si no la de los modelos. */
const carpetaDelCaso = (modelos = carpetaDeModelos()) => (modelos ? casoReconocido(modelos) ?? modelos : null);
/**
 * Al crear o abrir un proyecto: si se exporta en la carpeta por defecto y se reconoce el caso (por los modelos o,
 * si no se sabe de dónde vinieron, por dónde está el .trimline), deja <caso>\\Curvas puesta y creada. Devuelve un
 * texto para sumar al aviso.
 */
async function prepararCurvas(otraCarpeta = null) {
  if (carpetaPropia) return '';
  const caso = casoReconocido(carpetaDeModelos()) ?? casoReconocido(otraCarpeta);
  if (!caso) return '';
  const destino = enCarpeta(caso, CURVAS);
  if (campoCarpeta.value.trim() !== destino) ponerCarpeta(destino, false);
  try {
    const r = await api.crearCarpeta(destino);
    return r.creada ? ` Se creó la carpeta «${CURVAS}» del caso: ${destino}.` : '';
  } catch (e) { return ` No se pudo crear la carpeta ${destino}: ${e.message}.`; }
}
/** Donde se exporta por defecto: <caso>\Curvas. */
const carpetaDeCurvas = () => carpetaDelCaso() && enCarpeta(carpetaDelCaso(), CURVAS);
/** Aviso si los modelos no son los impresos: la celda compara cada curva con <caso>\Impresos\<mismo nombre>.stl. */
function avisoImpresos() {
  const modelos = carpetaDeModelos();
  if (!modelos || modelos.split(/[\\/]/).at(-1)?.toLowerCase() === IMPRESOS.toLowerCase()) return '';
  return `Ojo: los modelos no están en una carpeta «${IMPRESOS}». Para la celda KUKA las curvas se dibujan sobre los STL `
    + `impresos (los que salen de LargeMeshFab, con la base en z 0 y el frente en +X), en <caso>\\${IMPRESOS}\\.`;
}
/** Al crear o abrir un proyecto: la que se eligió para él, si no la del caso, si no la de antes. */
function carpetaDelProyecto(guardada) {
  if (guardada?.carpeta && guardada.propia) ponerCarpeta(guardada.carpeta, true);
  else if (carpetaDeCurvas()) ponerCarpeta(carpetaDeCurvas(), false);
  else if (guardada?.carpeta) ponerCarpeta(guardada.carpeta, false);
}
campoCarpeta.addEventListener('change', () => ponerCarpeta(campoCarpeta.value.trim()));
campoCarpeta.title = campoCarpeta.value;

async function elegirCarpeta() {
  avisar('Elegí la carpeta en la ventana que se abrió…');
  try {
    const { carpeta } = await api.elegirCarpeta(campoCarpeta.value.trim() || null, 'Carpeta donde exportar');
    avisar('');
    if (carpeta) ponerCarpeta(carpeta);
    return carpeta;
  } catch (e) { avisar(e.message, true); return null; }
}
$('elegir-carpeta').addEventListener('click', elegirCarpeta);

/** De dónde salen las curvas que se exportan: 'puntos' (a mano) o 'automatica' (las de la pestaña Auto). */
const campoOrigen = /** @type {HTMLSelectElement} */ ($('origen'));
/** Al crear o abrir: la guardada; si no hay, las automáticas cuando ningún maxilar tiene puntos. */
function ponerOrigen(guardado) {
  const conPuntos = Object.values(estado.maxilares).some((m) => m.controladores.length);
  campoOrigen.value = guardado === 'puntos' || guardado === 'automatica' ? guardado : conPuntos ? 'puntos' : 'automatica';
}

/**
 * Las curvas automáticas de todos los movimientos, con los parámetros de Auto: { maxilar: { num: [x, y, z, …] } }.
 * Las que todavía no se calcularon se generan antes (Generar todas, con su avance). Si alguna no sale, error.
 */
async function curvasAutomaticas(maxs) {
  const falta = () => maxs.flatMap((mx) => movimientos(mx).filter((m) => !auto.hechas.has(claveAuto(m.malla, auto.params))).map((m) => `${mx} ${m.num}`));
  if (falta().length && auto.lote) throw new Error('En Auto se están generando las curvas: esperá que termine y exportá de nuevo.');
  if (falta().length) {
    avisar(`Generando ${falta().length} curvas automáticas antes de exportar (pestaña Auto)…`);
    await generarTodas();
  }
  const no = falta();
  if (no.length) throw new Error(`No salió la curva automática de ${no.length}: ${no.slice(0, 8).join(', ')}${no.length > 8 ? '…' : ''}. Mirá en Auto por qué (o exportá las de los puntos).`);
  return Object.fromEntries(maxs.map((mx) => [mx, Object.fromEntries(movimientos(mx).map((m) => [m.num, auto.hechas.get(claveAuto(m.malla, auto.params)).contacto]))]));
}

$('exportar').addEventListener('click', async () => {
  const carpeta = campoCarpeta.value.trim() || await elegirCarpeta();
  if (!carpeta) return;
  const origen = campoOrigen.value;
  const maxs = Object.keys(MAXILARES).filter((m) => movimientos(m).length && (origen === 'automatica' || estado.maxilares[m].controladores.length));
  const pedido = {
    id: idCaso(), formato: /** @type {HTMLSelectElement} */ ($('formato')).value, origen,
    n: Number(/** @type {HTMLInputElement} */ ($('puntos')).value) || 300, carpeta,
    maxilares: Object.fromEntries(maxs.map((m) => [m, paraServidor(m)])),
  };
  try {
    if (origen === 'automatica') {
      const autos = await curvasAutomaticas(maxs);
      for (const m of maxs) pedido.maxilares[m] = { ...pedido.maxilares[m], automatica: autos[m] };
    }
    avisar('Exportando…');
    let r;
    try { r = await api.exportar(pedido); } catch (e) {
      if (e.status !== 409) throw e;
      // lo que la celda KUKA rechazaría y las curvas que ya había, en una sola pregunta
      if (!confirm(`${e.message}\n\n¿Exportar igual?`)) { avisar(''); return; }
      r = await api.exportar({ ...pedido, mover: true, aun_asi: true });
    }
    const antes = r.anteriores ? ` Las ${r.anteriores.archivos.length} de antes quedaron en ${r.anteriores.carpeta}` : '';
    avisar(`Exportado en ${r.carpeta}: ${r.archivos.map((f) => f.nombre).join(', ')}.${antes}`);
  } catch (e) { avisar(e.message, true); }
});

// Guardar: una foto del trabajo en un .trimline. Las mallas no van: solo la ruta de cada STL.
// La primera vez, Guardar pregunta el nombre y dónde; después vuelve a escribir ese archivo (si
// sigue siendo el mismo caso). Aparte, un respaldo se escribe solo (ver más abajo).
const carpetaDe = (ruta) => ruta?.replace(/[\\/][^\\/]*$/, '') || null;
const enCarpeta = (carpeta, nombre) => `${carpeta}${carpeta.includes('\\') ? '\\' : '/'}${nombre}`;
const hayProyecto = () => estado.archivos.length > 0 || pendientes.length > 0;
/** Lo que cuenta como cambio: el caso, los modelos elegidos y los maxilares (no la vista). */
const firma = () => JSON.stringify({
  id: idCaso(), archivos: estado.archivos.map(({ malla, maxilar, mov, usar }) => [malla, maxilar, mov, usar]), maxilares: estado.maxilares,
  exportar: carpetaPropia ? campoCarpeta.value.trim() : '',   // elegir otra carpeta para el proyecto es un cambio
});
const hayCambios = () => hayProyecto() && firma() !== firmaGuardada;

function marcarGuardado(ruta, nombre = ruta?.split(/[\\/]/).pop() ?? '') {
  rutaTrabajo = ruta; idTrabajo = idCaso(); nombreTrabajo = nombre;
  firmaGuardada = firma();
  pintarProyecto();
}

/** Abajo del panel: qué proyecto es y si tiene cambios sin guardar. */
function pintarProyecto() {
  const e = $('nombre-proyecto');
  const cambios = hayCambios();
  e.textContent = !hayProyecto() ? 'Sin proyecto'
    : nombreTrabajo ? `${cambios ? '● ' : ''}${nombreTrabajo}` : `${idCaso()} · sin guardar`;
  e.title = [rutaTrabajo ?? nombreTrabajo, cambios ? 'Hay cambios sin guardar' : '', rutaRespaldo ? `Respaldo: ${rutaRespaldo}` : '']
    .filter(Boolean).join('\n');
  e.classList.toggle('cambios', cambios);
  /** @type {HTMLButtonElement} */ ($('guardar')).disabled = !hayProyecto();
  /** @type {HTMLButtonElement} */ ($('guardar-como')).disabled = !hayProyecto();
  $('vacio').hidden = hayProyecto();
  if (hayProyecto() && firma() !== firmaRespaldo) programarRespaldo();
}

/** Antes de cambiar de proyecto: true si se puede seguir (no hay cambios, o se descartan). */
const descartarCambios = (que) => !hayCambios() || confirm(`El proyecto tiene cambios sin guardar. ¿Descartarlos y ${que}?`);

/** Suelta las mallas que ya no usa el proyecto, en el visor y en el servidor. */
function soltarMallasSobrantes(conservar = [...estado.archivos, ...pendientes].map((a) => a.malla)) {
  visor.olvidar(conservar);
  api.olvidarMallas(conservar).catch(() => {});
}

/** Empieza de cero. `conservar`: mallas ya leídas que van a ser del proyecto nuevo. */
function nuevoProyecto(conservar = []) {
  turno++;                                                    // las curvas que estén en camino no sirven
  clearTimeout(esperaRespaldo);
  Object.assign(estado, {
    archivos: [], maxilares: { sup: nuevoMaxilar(), inf: nuevoMaxilar() }, maxilar: null, num: null, seleccion: null, elegidos: new Set(),
  });
  curvas.sup = {}; curvas.inf = {};
  pendientes = []; referencias = {};
  /** @type {HTMLInputElement} */ ($('caso')).value = '';
  rutaTrabajo = null; idTrabajo = ''; nombreTrabajo = ''; firmaGuardada = '';
  rutaRespaldo = null; firmaRespaldo = ''; claveRespaldo = '';
  olvidarHistorial();
  soltarMallasSobrantes(conservar);
  mostrar(); pintarPanel();
}

// ---------- el respaldo ----------
// <ID>.trimline.bak en la carpeta de los modelos: se escribe solo al crear el proyecto y un
// momento después de cada cambio. No es guardar: el proyecto sigue "sin guardar" hasta que se
// usa Guardar. Si algo se cierra mal, el .bak se puede abrir con Abrir…
function programarRespaldo() {
  clearTimeout(esperaRespaldo);
  esperaRespaldo = setTimeout(respaldar, 2000);
}
async function respaldar() {
  clearTimeout(esperaRespaldo);
  if (!hayProyecto()) return;
  // sin ningún modelo con carpeta conocida (se arrastraron), lo ubica el servidor en sus datos
  const carpeta = carpetaDe(estado.archivos.find((a) => a.ruta)?.ruta);
  const nombre = `${idCaso()}.trimline.bak`, ruta = carpeta ? enCarpeta(carpeta, nombre) : null, ahora = firma();
  if (ahora === firmaRespaldo && (ruta ?? nombre) === claveRespaldo) return;
  try {
    const r = await api.guardarEn({ trabajo: datosTrabajo(), ruta, nombre, respaldo: true });
    rutaRespaldo = r.ruta; claveRespaldo = ruta ?? nombre; firmaRespaldo = ahora;
    pintarProyecto();
  } catch (e) { avisar(`No se pudo escribir el respaldo ${ruta ?? nombre}: ${e.message}`, true); }
}

// ---------- el asistente de proyecto nuevo ----------
// Se eligen las carpetas con los modelos, se tildan los que usa el caso y se crea el proyecto
// solo con esos. El servidor los lee del disco: cada uno queda con su ruta completa.
const asistente = /** @type {HTMLDialogElement} */ ($('asistente'));
/** Lo que se leyó de las carpetas: resumen de la malla + { maxilar, mov, usar }. */
let propuestos = /** @type {any[]} */ ([]);
const PARTE_DEL_SET = /-(gum|tooth|att)\.(stl|ply)$/i;
let carpetasElegidas = /** @type {string[]} */ ([]);
/** Mientras se lee una carpeta: cuántos hay, cuántos van y cuál se está leyendo. */
let leyendo = /** @type {{ total: number, hechos: number, nombre: string } | null} */ (null);
/** Cada vez que se abre el asistente: una lectura de antes que siga en camino se descarta. */
let vezAsistente = 0;
const NOTA_ASISTENTE = $('asistente-nota').textContent;
const campoCasoNuevo = /** @type {HTMLInputElement} */ ($('asistente-caso'));

function notaAsistente(texto = NOTA_ASISTENTE, error = false) {
  $('asistente-nota').textContent = texto;
  $('asistente-nota').classList.toggle('error', error);
}

function abrirAsistente() {
  if (!descartarCambios('empezar un proyecto nuevo')) return;
  propuestos = []; carpetasElegidas = []; leyendo = null; vezAsistente++;
  campoCasoNuevo.value = '';
  notaAsistente();
  pintarAsistente();
  asistente.showModal();
}

async function elegirCarpetaAsistente() {
  const inicial = carpetaDe(carpetasElegidas.at(-1) ? `${carpetasElegidas.at(-1)}/x` : estado.archivos.find((a) => a.ruta)?.ruta);
  try {
    const { carpeta } = await api.elegirCarpeta(inicial, 'Carpeta con los modelos del caso');
    if (!carpeta) return;
    const vez = vezAsistente;
    const lista = await api.modelosDeCarpeta(carpeta);
    if (!carpetasElegidas.includes(carpeta)) carpetasElegidas.push(carpeta);
    // un servidor de antes no sabe listar: ya leyó toda la carpeta
    const todos = Array.isArray(lista.nombres) ? lista.nombres : (lista.mallas ?? []).map((m) => m.nombre);
    // la encía y los dientes por separado (-gum, -tooth, -att) son para la curva automática, no modelos
    const nombres = todos.filter((n) => !PARTE_DEL_SET.test(n));
    const leer = Array.isArray(lista.nombres) ? (nombre) => api.mallasDeCarpeta(carpeta, [nombre])
      : (nombre) => ({ mallas: lista.mallas.filter((m) => m.nombre === nombre), errores: [] });
    await leerModelos(nombres, nombres, leer, vez);
    if (!nombres.length) notaAsistente(`No hay modelos (.stl, .ply, .obj) en ${carpeta}.`, true);
    else if (nombres.length < todos.length && !$('asistente-nota').classList.contains('error')) notaAsistente(`No se listan ${todos.length - nombres.length} archivos de encía y dientes por separado (-gum, -tooth, -att): los usa la curva automática.`);
  } catch (e) { notaAsistente(e.message, true); leyendo = null; pintarAsistente(); }
}

/** Los arrastrados (o elegidos con el selector del navegador): se suben y quedan sin ruta. */
async function soltarEnAsistente(lista) {
  const archivos = [...lista].filter((a) => /\.(stl|ply|obj)$/i.test(a.name));
  if (!archivos.length) { notaAsistente('Ahí no hay modelos (.stl, .ply, .obj).', true); return; }
  if (leyendo) return;
  const subir = async (archivo) => {
    try { return { mallas: [await api.subirMalla(archivo)], errores: [] }; } catch (e) { return { mallas: [], errores: [`${archivo.name}: ${e.message}`] }; }
  };
  await leerModelos(archivos, archivos.map((a) => a.name), subir, vezAsistente);
}

/**
 * Lee los modelos de a uno, para mostrar cuál se está leyendo (un STL grande tarda unos
 * segundos), y los suma a la lista del asistente.
 */
async function leerModelos(items, nombres, leer, vez) {
  const errores = [];
  leyendo = { total: items.length, hechos: 0, nombre: '' };
  for (const [i, item] of items.entries()) {
    if (!asistente.open || vez !== vezAsistente) return;     // se canceló mientras leía
    leyendo.nombre = nombres[i];
    pintarAsistente();
    const r = await leer(item);
    if (vez !== vezAsistente) return;
    errores.push(...r.errores);
    for (const m of r.mallas) {
      const nombre = m.nombre ?? nombres[i];
      if (propuestos.some((p) => (m.ruta ? p.ruta === m.ruta : p.id === m.id && p.nombre === nombre))) continue;
      const maxilar = m.archivo.maxilar ?? null, mov = m.archivo.movimiento ?? '';
      propuestos.push({ ...m, nombre, maxilar, mov, usar: !!(maxilar && mov) });
    }
    leyendo.hechos++;
  }
  propuestos.sort((a, b) => (a.maxilar ?? 'z').localeCompare(b.maxilar ?? 'z') || a.mov.localeCompare(b.mov, undefined, { numeric: true }) || a.nombre.localeCompare(b.nombre));
  if (!campoCasoNuevo.value) campoCasoNuevo.value = propuestos.find((p) => p.archivo.id)?.archivo.id ?? '';
  notaAsistente(...(errores.length ? [`No se pudieron leer: ${errores.join('; ')}`, true] : []));
  leyendo = null;
  pintarAsistente();
}

function pintarAsistente() {
  $('asistente-carpetas').replaceChildren(...carpetasElegidas.map((c) => Object.assign(document.createElement('li'), { textContent: c })));
  $('asistente-carpeta').textContent = carpetasElegidas.length ? 'Sumar otra carpeta…' : 'Elegir carpeta…';
  // mientras lee: la barra y el archivo que está leyendo; solo se puede cancelar
  const progreso = $('asistente-progreso');
  progreso.hidden = !leyendo;
  if (leyendo) {
    const barra = /** @type {HTMLProgressElement} */ (progreso.querySelector('progress'));
    barra.max = leyendo.total || 1; barra.value = leyendo.hechos;
    /** @type {HTMLElement} */ (progreso.querySelector('span')).textContent = `Leyendo ${leyendo.hechos + 1} de ${leyendo.total}: ${leyendo.nombre}`;
  }
  /** @type {HTMLButtonElement} */ ($('asistente-carpeta')).disabled = !!leyendo;
  $('asistente-soltar').classList.toggle('apagado', !!leyendo);
  /** @type {HTMLButtonElement} */ ($('asistente-quitar')).disabled = !propuestos.length || !!leyendo;
  $('asistente-lista').hidden = !propuestos.length;
  const cuerpo = /** @type {HTMLElement} */ (document.querySelector('#asistente-tabla tbody'));
  cuerpo.replaceChildren(...propuestos.map((a, i) => {
    const tr = document.createElement('tr');
    tr.className = a.usar ? '' : 'sin';
    tr.innerHTML = `<td><input type="checkbox" data-i="${i}" data-campo="usar" ${a.usar ? 'checked' : ''}></td>
      <td class="nombre"></td>
      <td><select data-i="${i}" data-campo="maxilar"><option value="">?</option>${Object.entries(MAXILARES).map(([k, t]) => `<option value="${k}" ${a.maxilar === k ? 'selected' : ''}>${t.slice(0, 3)}</option>`).join('')}</select></td>
      <td><input type="text" data-i="${i}" data-campo="mov" value="${a.mov}" maxlength="3"></td>`;
    const nombre = /** @type {HTMLElement} */ (tr.querySelector('.nombre'));
    nombre.textContent = a.nombre;
    nombre.title = a.ruta ?? `${a.nombre}: se arrastró, no se sabe su carpeta`;
    if (!a.ruta) nombre.append(Object.assign(document.createElement('span'), { className: 'sin-ruta', textContent: 'sin ruta' }));
    return tr;
  }));
  const usados = propuestos.filter((p) => p.usar);
  const ok = /** @type {HTMLButtonElement} */ ($('asistente-ok'));
  ok.disabled = !usados.some((p) => p.maxilar && p.mov) || !!leyendo;
  ok.textContent = usados.length ? `Crear proyecto (${usados.length} modelos)` : 'Crear proyecto';
}

$('asistente-tabla').addEventListener('change', (ev) => {
  const el = /** @type {HTMLInputElement} */ (ev.target);
  const a = propuestos[Number(el.dataset.i)];
  if (!a) return;
  if (el.dataset.campo === 'usar') a.usar = el.checked;
  else if (el.dataset.campo === 'maxilar') a.maxilar = el.value || null;
  else if (el.dataset.campo === 'mov') a.mov = el.value.trim() === '' ? '' : el.value.trim().padStart(2, '0');
  pintarAsistente();
});
$('asistente-carpeta').addEventListener('click', elegirCarpetaAsistente);
$('asistente-soltar').addEventListener('click', () => $('asistente-archivos').click());
$('asistente-soltar').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); $('asistente-archivos').click(); } });
$('asistente-archivos').addEventListener('change', (ev) => { const el = /** @type {HTMLInputElement} */ (ev.target); soltarEnAsistente([...(el.files ?? [])]); el.value = ''; });
campoCasoNuevo.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ev.preventDefault(); });
$('asistente-quitar').addEventListener('click', () => {
  propuestos = []; carpetasElegidas = [];
  soltarMallasSobrantes();
  notaAsistente(); pintarAsistente();
});
asistente.addEventListener('close', () => {
  if (asistente.returnValue === 'ok') crearProyecto();
  else soltarMallasSobrantes();                               // las que se leyeron y no se usaron
  asistente.returnValue = '';
});

/** Arma el proyecto con los modelos tildados y escribe el primer respaldo. */
async function crearProyecto() {
  const usados = propuestos.filter((p) => p.usar);
  const caso = campoCasoNuevo.value.trim();
  propuestos = []; carpetasElegidas = [];
  nuevoProyecto(usados.map((p) => p.id));
  /** @type {HTMLInputElement} */ ($('caso')).value = caso;
  mostrarCarga(`Creando el proyecto ${caso}`.trim());
  let hechos = 0;
  for (const p of usados) {
    progresoCarga(`Preparando ${++hechos} de ${usados.length}: ${p.nombre}`, hechos - 1, usados.length);
    try {
      if (!visor.tiene(p.id)) visor.registrar(p.id, await api.bajarMalla(p.id));
    } catch (e) { avisar(e.message, true); continue; }
    estado.archivos.push({ malla: p.id, nombre: p.nombre, arriba: p.arriba, ruta: p.ruta, maxilar: p.maxilar, mov: p.mov, usar: true });
  }
  carpetaDelProyecto(null);                                 // exportar en <caso>\Curvas
  ponerOrigen(null);
  cerrarCarga();
  finCarga();
  irAPaso('puntos');
  await respaldar();
  const creado = (rutaRespaldo ? `Proyecto creado. Respaldo en ${rutaRespaldo}; Guardar (abajo) para elegir nombre y lugar.` : 'Proyecto creado.')
    + await prepararCurvas();
  // si los modelos no son los impresos, el aviso queda (en rojo, más tiempo) junto con el de proyecto creado
  avisar(avisoImpresos() ? `${avisoImpresos()} ${creado}` : creado, Boolean(avisoImpresos()));
}

$('nuevo').addEventListener('click', abrirAsistente);
$('vacio-nuevo').addEventListener('click', abrirAsistente);

function datosTrabajo() {
  return {
    id: idCaso(),
    // los que no se encontraron al abrir también: así no se pierde dónde estaban
    archivos: [...estado.archivos, ...pendientes].map(({ malla, nombre, maxilar, mov, usar, ruta }) => ({ malla, nombre, maxilar, mov, usar, ruta })),
    maxilares: estado.maxilares,
    vista: { maxilar: estado.maxilar, num: estado.num, modo: estado.modo },
    exportar: { formato: /** @type {HTMLSelectElement} */ ($('formato')).value, n: Number(/** @type {HTMLInputElement} */ ($('puntos')).value) || 300, carpeta: campoCarpeta.value.trim(), propia: carpetaPropia, origen: campoOrigen.value },
  };
}

function avisarGuardado(nombre, sinRuta) {
  avisar(sinRuta
    ? `Guardado: ${nombre}. De ${sinRuta} modelos no se sabe la carpeta: al abrirlo se buscan junto al .trimline.`
    : `Guardado: ${nombre}`);
}

async function guardar(como = false) {
  if (!hayProyecto()) { avisar('No hay nada para guardar: cargá los modelos.'); return; }
  try {
    avisar('Guardando…');
    const inicial = carpetaDe(rutaTrabajo) ?? carpetaDe(estado.archivos.find((a) => a.ruta)?.ruta) ?? (campoCarpeta.value.trim() || null);
    const mismo = !como && rutaTrabajo && idTrabajo === idCaso();
    const r = await api.guardarEn({ trabajo: datosTrabajo(), ruta: mismo ? rutaTrabajo : null, inicial, nombre: `${idCaso()}.trimline` });
    if (!r.ruta) { avisar(''); return; }
    // los arrastrados que se encontraron junto al .trimline ya tienen ruta (y el respaldo, carpeta)
    for (const x of estado.archivos) x.ruta ??= r.rutas?.[x.malla];
    marcarGuardado(r.ruta);
    avisarGuardado(r.ruta, r.sin_ruta.length);
  } catch (e) {
    if (e.status === 501) await guardarConElNavegador();
    else avisar(`No se pudo guardar: ${e.message}`, true);
  }
}

/** Sin diálogos en el sistema: el selector del navegador (o una descarga). */
async function guardarConElNavegador() {
  let destino = null;
  if (elegirDonde) {
    try {
      destino = await /** @type {any} */ (window).showSaveFilePicker({
        id: 'trabajo', suggestedName: `${idCaso()}.trimline`,
        types: [{ description: 'Trabajo de línea de recorte', accept: { 'application/json': ['.trimline'] } }],
      });
    } catch (e) { if (e.name === 'AbortError') return; }
  }
  try {
    const { blob, sinRuta } = await api.guardarTrabajo(datosTrabajo());
    if (destino) {
      const w = await destino.createWritable();
      await w.write(blob); await w.close();
    } else bajar(`${idCaso()}.trimline`, blob);
    marcarGuardado(null, destino?.name ?? `${idCaso()}.trimline`);
    avisarGuardado(destino?.name ?? `${idCaso()}.trimline`, sinRuta);
  } catch (e) { avisar(`No se pudo guardar: ${e.message}`, true); }
}

$('guardar').addEventListener('click', () => guardar());
$('guardar-como').addEventListener('click', () => guardar(true));

/** Un trabajo viejo (.trimline.json): trae los puntos, pero las mallas hay que arrastrarlas. */
function abrirJson(t) {
  if (t.formato !== 'aligner-trimline') throw new Error('no es un trabajo de aligner-trimline');
  estado.maxilares = { sup: { ...nuevoMaxilar(), ...t.maxilares?.sup }, inf: { ...nuevoMaxilar(), ...t.maxilares?.inf } };
  pendientes = t.archivos ?? [];
  /** @type {HTMLInputElement} */ ($('caso')).value = t.id ?? '';
  for (const a of estado.archivos) {
    const p = pendientes.find((q) => q.nombre === a.nombre);
    if (p) Object.assign(a, { maxilar: p.maxilar, mov: p.mov, usar: p.usar });
  }
  curvas.sup = {}; curvas.inf = {};
  alCambiarArchivos();
  const faltan = pendientes.filter((p) => !estado.archivos.some((a) => a.nombre === p.nombre)).length;
  avisar(faltan ? `Trabajo abierto. Faltan ${faltan} modelos: buscalos en Modelos.` : 'Trabajo abierto.');
}

/** Un .trimline: queda todo como estaba al guardarlo. Los modelos se leen de donde estaban. */
async function abrirTrabajo(archivo) {
  mostrarCarga(`Abriendo ${archivo.name}`);
  progresoCarga('Leyendo los modelos…');
  try { await aplicarTrabajo(await api.abrirTrabajo(archivo), archivo.name); } finally { cerrarCarga(); }
  marcarGuardado(null, archivo.name);
  firmaRespaldo = firma();
}

async function aplicarTrabajo({ trabajo: t, mallas, faltan }, nombre) {
  const arriba = Object.fromEntries(mallas.map((m) => [m.id, m.arriba]));
  let hechas = 0;
  for (const id of Object.keys(arriba)) {
    progresoCarga(`Preparando la vista: ${++hechas} de ${mallas.length}`, hechas - 1, mallas.length);
    if (!visor.tiene(id)) visor.registrar(id, await api.bajarMalla(id));
  }
  const rutas = Object.fromEntries(mallas.map((m) => [m.id, m.ruta]));
  estado.archivos = (t.archivos ?? []).map((a) => ({ ...a, arriba: arriba[a.malla] ?? [0, 0, 1], ruta: rutas[a.malla] ?? a.ruta }));
  estado.maxilares = { sup: { ...nuevoMaxilar(), ...t.maxilares?.sup }, inf: { ...nuevoMaxilar(), ...t.maxilares?.inf } };
  pendientes = faltan ?? [];
  /** @type {HTMLInputElement} */ ($('caso')).value = t.id ?? '';
  if (t.exportar?.n) /** @type {HTMLInputElement} */ ($('puntos')).value = String(t.exportar.n);
  carpetaDelProyecto(t.exportar);
  ponerOrigen(t.exportar?.origen);
  if (t.exportar?.formato && [...$('formato').querySelectorAll('option')].some((o) => o.value === t.exportar.formato)) {
    /** @type {HTMLSelectElement} */ ($('formato')).value = t.exportar.formato;
  }
  if (t.vista && 'modo' in t.vista) estado.modo = t.vista.modo;
  curvas.sup = {}; curvas.inf = {};
  referencias = {};
  estado.maxilar = null;
  soltarMallasSobrantes();                                    // las del proyecto anterior
  alCambiarArchivos();
  if (t.vista?.maxilar && movimientos(t.vista.maxilar).length) {
    if (t.vista.maxilar !== estado.maxilar) elegirMaxilar(t.vista.maxilar, true);
    irA(numsLinea(t.vista.maxilar).some((m) => m.num === t.vista.num) ? t.vista.num : base(t.vista.maxilar));
  }
  // la carpeta Curvas del caso; si los modelos no dicen de dónde vinieron, se mira dónde está el .trimline
  const nota = await prepararCurvas(/[\\/]/.test(nombre) ? carpetaDe(nombre) : null);
  if (pendientes.length) {
    const donde = [...new Set(pendientes.map((p) => p.ruta?.replace(/[\\/][^\\/]*$/, '')).filter(Boolean))];
    avisar(`Trabajo abierto, pero faltan ${pendientes.length} modelos${donde.length ? ` (no están en ${donde.join(', ')})` : ''}: buscalos en Modelos → «Buscar en otra carpeta…».${nota}`, true);
  } else avisar(`Trabajo abierto: ${nombre}.${nota}`);
}

/** Abre un .trimline del disco; sin `ruta`, con el diálogo del sistema. */
async function abrirRuta(ruta = null, preguntar = true) {
  if (preguntar && !descartarCambios('abrir otro')) return;
  try {
    const lista = await api.abrirDe({ ruta, inicial: carpetaDe(rutaTrabajo) ?? carpetaDe(estado.archivos.find((a) => a.ruta)?.ruta), listar: true });
    if (!lista.ruta) return;
    // de a uno, para mostrar cuál se está leyendo; al final se abre todo junto (ya leído)
    mostrarCarga(`Abriendo ${lista.ruta.split(/[\\/]/).pop()}`);
    let r = lista;
    // un servidor de antes no sabe listar: ya contestó con todo abierto
    if (Array.isArray(lista.nombres)) {
      const total = lista.nombres.length;
      for (const [i, nombre] of lista.nombres.entries()) {
        progresoCarga(`Leyendo ${i + 1} de ${total}: ${nombre}`, i, total);
        await api.abrirDe({ ruta: lista.ruta, solo: i });
      }
      progresoCarga('Armando el proyecto…');
      r = await api.abrirDe({ ruta: lista.ruta });
    }
    await aplicarTrabajo(r, r.ruta);
    if (/\.bak$/i.test(r.ruta)) {
      marcarGuardado(null, '');
      firmaGuardada = '';                                     // un respaldo no es el proyecto guardado
      rutaRespaldo = r.ruta; claveRespaldo = r.ruta;
    } else marcarGuardado(r.ruta);
    firmaRespaldo = firma();
    olvidarHistorial();
    pintarProyecto();
  } catch (e) {
    if (e.status === 501 && !ruta) $('trabajo').click();     // sin diálogos: el del navegador
    else avisar(`No se pudo abrir: ${e.message}`, true);
  } finally { cerrarCarga(); }
}
$('abrir').addEventListener('click', () => abrirRuta());
$('vacio-abrir').addEventListener('click', () => abrirRuta());
$('trabajo').addEventListener('change', async (ev) => {
  const el = /** @type {HTMLInputElement} */ (ev.target);
  const archivo = el.files?.[0];
  el.value = '';
  if (!archivo || !descartarCambios('abrir otro')) return;
  try {
    if (/\.curva$/i.test(archivo.name)) throw new Error('ese .curva son los datos del caso que salen al exportar; el trabajo se guarda en un .trimline');
    if (/\.json$/i.test(archivo.name)) abrirJson(JSON.parse(await archivo.text()));
    else await abrirTrabajo(archivo);
    olvidarHistorial();
  } catch (e) { avisar(`No se pudo abrir: ${e.message}`, true); }
});

$('salir').addEventListener('click', async () => {
  if (!confirm('¿Cerrar el programa? Lo que no guardaste se pierde.')) return;
  await api.cerrar().catch(() => {});
  document.body.innerHTML = '<p style="padding:20px">El programa se cerró. Ya podés cerrar esta pestaña.</p>';
});

// ---------- actualizaciones ----------
async function pintarVersion(buscar = false) {
  const lista = $('versiones');
  try {
    const a = await api.actualizacion(buscar);
    $('version').textContent = a.instalada
      ? `Versión instalada: ${a.tag ?? a.version}.`
      : `Versión ${a.version} (copia de desarrollo: se actualiza con git).`;
    if (a.ultimo && !a.ultimo.ok) {
      $('version').textContent += ` El último cambio de versión (${a.ultimo.cuando?.replace('T', ' ')}) no se pudo hacer: ${a.ultimo.error}. Si vuelve a pasar, instalá con el instalador (.exe).`;
    }
    const volver = /** @type {HTMLButtonElement} */ ($('volver-version'));
    volver.hidden = !a.anterior;
    volver.textContent = `Volver a ${a.anterior ?? 'la anterior'}`;
    if (!buscar) return;
    if (a.error) { lista.textContent = a.error; return; }
    if (!a.releases.length) { lista.textContent = 'Todavía no hay versiones publicadas.'; return; }
    lista.replaceChildren(...a.releases.slice(0, 6).map((r) => {
      const fila = document.createElement('div');
      fila.className = 'fila';
      const texto = document.createElement('span');
      texto.textContent = `${r.tag} · ${r.fecha}${r.prerelease ? ' · prueba' : ''}`;
      texto.title = r.notas;
      const boton = document.createElement('button');
      boton.type = 'button';
      boton.textContent = r.tag === a.tag ? 'Instalada' : 'Instalar';
      boton.disabled = r.tag === a.tag || !a.instalada;
      boton.addEventListener('click', () => cambiarVersion(() => api.instalarVersion(r.tag), `¿Instalar ${r.tag}? El programa se reinicia; guardá el trabajo antes.`));
      fila.append(texto, boton);
      return fila;
    }));
  } catch (e) { lista.textContent = e.message; }
}

async function cambiarVersion(accion, pregunta) {
  if (!confirm(pregunta)) return;
  try {
    avisar('Instalando…');
    const cual = async () => { const a = await api.actualizacion(); return `${a.version}|${a.tag}`; };
    const antes = await cual();
    await accion();
    // el servidor se reinicia: recargar recién cuando responde la versión nueva (si se recarga
    // antes, puede contestar todavía el proceso viejo y la página queda con el código de antes)
    avisar('Reiniciando con la versión nueva…');
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try { if ((await cual()) !== antes) { location.reload(); return; } } catch { /* reiniciando */ }
    }
    avisar('El programa no terminó de reiniciarse: cerralo desde el ícono de la bandeja (abajo a la derecha) y abrilo de nuevo.', true);
    return;
  } catch (e) { avisar(e.message, true); }
}
$('buscar-version').addEventListener('click', () => pintarVersion(true));
$('volver-version').addEventListener('click', () => cambiarVersion(api.revertirVersion, '¿Volver a la versión anterior? El programa se reinicia.'));
pintarVersion();

// ---------- arranque ----------
api.exportadores().then(({ exportadores }) => {
  $('formato').replaceChildren(...exportadores.map((e) => new Option(e.titulo, e.clave)));
}).catch((e) => avisar(e.message, true));
setInterval(api.latido, 5000);
api.latido();
// si el código del servidor cambió desde que arrancó (se actualizó con el programa abierto), avisar
async function revisarServidor() {
  try { $('aviso-reinicio').hidden = !(await api.version()).reiniciar; } catch { /* se está reiniciando */ }
}
revisarServidor();
setInterval(revisarServidor, 20000);
window.addEventListener('focus', revisarServidor);
pintarPanel();
// para probar y depurar desde la consola
Object.assign(window, { trimline: { estado, curvas, visor, hud, irA, elegirMaxilar, movimientos } });
