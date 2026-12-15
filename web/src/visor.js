// El visor 3D: el motor de render vendorizado, la malla del movimiento que se mira, los
// controladores y la curva. De acá sale también el rayo del mouse contra la malla.
import * as THREE from 'three';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { createEngine } from '../vendor/threejs-render-engine/src/index.js';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

export const COLORES = { v: 0x1f6fd0, l: 0xd9741a, e: 0x1e9a4a, inversa: 0x666666, seleccion: 0xffd400, curva: 0xff3b4e, manija: 0x7df9ff, referencia: 0x2fe39a, automatica: 0xa45cff, laser: 0xff2fd0 };
const RADIO_PX = 6;

/** El matcap del modelo: un yeso gris claro, con el brillo arriba a la izquierda y bordes más oscuros. */
function matcapYeso() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));
  const r = g.createRadialGradient(104, 92, 4, 128, 128, 168);
  r.addColorStop(0, '#cdc9c3'); r.addColorStop(0.35, '#a29d96'); r.addColorStop(0.7, '#625e58'); r.addColorStop(1, '#2c2a27');
  g.fillStyle = r; g.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
/** El matcap del modelo pintado por diente: casi blanco, así el color de cada diente se ve tal cual. */
function matcapClaro() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));
  const r = g.createRadialGradient(104, 92, 4, 128, 128, 168);
  r.addColorStop(0, '#ffffff'); r.addColorStop(0.4, '#e2e2e2'); r.addColorStop(0.75, '#9a9a9a'); r.addColorStop(1, '#4a4a4a');
  g.fillStyle = r; g.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
/** El color de una cara segmentada: cada diente (0..) un tono saturado y distinto del vecino; la encía rosada, los attachments oscuros y la base gris. */
function colorDeSegmento(k, c) {
  if (k >= 0) return c.setHSL(((k + 1) * 0.381966) % 1, 0.8, 0.55);
  return c.set(k === -1 ? 0xd9a0a6 : k === -2 ? 0x333333 : 0x8a8a8a);
}

/** A cuánto (mm) del mouse un punto ya se agranda y se deja agarrar. */
const CERCA_MM = 0.5;

export async function crearVisor(contenedor) {
  const motor = createEngine(contenedor, { preset: 'studio', area: 90, quality: 'media' });
  motor.show({ grid: false, floor: false, shadows: false, fog: false });
  // fondo gris oscuro: el yeso, gris claro, resalta sin quemarse; y la cámara sin inercia: se
  // queda quieta apenas se suelta el mouse
  motor.tweak({ background: '#3b3b3b', camera: { damping: 0 } });
  // clic derecho orbita, shift + clic derecho desplaza, la rueda hace zoom; el izquierdo queda
  // libre para marcar y mover puntos (shift + derecho va primero: gana la primera regla)
  motor.view.input({
    scheme: {
      mouse: [{ button: 2, shift: true, action: 'pan' }, { button: 2, action: 'orbit' }],
      wheel: 'zoom',
      touch: { 1: 'orbit', 2: 'pan-zoom' },
    },
    zoomToCursor: true,
  });

  // todo lo del modelo cuelga de acá, en las coordenadas del archivo; el grupo lo para con la
  // base hacia abajo (el motor tiene +Y arriba)
  const lienzo = motor.renderer.domElement;
  const raiz = new THREE.Group();
  motor.content.add(raiz);

  // MATCAP: la luz va pegada a la cámara (una textura que dice qué tono tiene cada dirección de
  // la normal), sin sol ni sombras. Se ve parejo desde cualquier lado y el yeso no se quema. El
  // modo 'matcap' del motor no sirve acá: pisa el material de todas las mallas, puntos incluidos.
  const material = new THREE.MeshMatcapMaterial({ matcap: matcapYeso() });
  // la malla un pelo hacia atrás en profundidad, para que la curva apoyada encima se vea entera
  material.polygonOffset = true; material.polygonOffsetFactor = 1; material.polygonOffsetUnits = 2;

  const malla = new THREE.Mesh(new THREE.BufferGeometry(), material);
  malla.visible = false;
  raiz.add(malla);

  const geometrias = new Map();
  /** Los índices como vinieron del servidor: computeBoundsTree reordena los de la geometría. */
  const indicesOriginales = new Map();
  /** @param {string} id @param {{ posiciones: Float32Array, indices: Uint32Array }} datos */
  function registrar(id, datos) {
    if (geometrias.has(id)) return;
    indicesOriginales.set(id, datos.indices.slice());
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(datos.posiciones, 3));
    g.setIndex(new THREE.BufferAttribute(datos.indices, 1));
    g.computeVertexNormals();
    g.computeBoundsTree();
    geometrias.set(id, g);
  }

  /** Proyecto nuevo: suelta las geometrías de antes (menos las de `conservar`). */
  function olvidar(conservar = []) {
    for (const [id, g] of geometrias) {
      if (conservar.includes(id)) continue;
      if (malla.geometry === g || malla.geometry === pintadas.get(id)) { malla.visible = false; malla.geometry = new THREE.BufferGeometry(); }
      pintadas.get(id)?.disposeBoundsTree();
      pintadas.get(id)?.dispose();
      pintadas.delete(id);
      g.disposeBoundsTree?.();
      g.dispose();
      geometrias.delete(id);
      indicesOriginales.delete(id);
    }
  }

  /** Para el maxilar con `arriba` hacia +Y, centrado y con la base en el piso. */
  function orientar(id, arriba) {
    const g = geometrias.get(id);
    if (!g) return;
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(...arriba).normalize(), new THREE.Vector3(0, 1, 0));
    const caja = new THREE.Box3(), p = new THREE.Vector3(), pos = g.getAttribute('position');
    for (let i = 0; i < pos.count; i++) caja.expandByPoint(p.fromBufferAttribute(pos, i).applyQuaternion(q));
    const c = caja.getCenter(new THREE.Vector3());
    raiz.quaternion.copy(q);
    raiz.position.set(-c.x, -caja.min.y, -c.z);
    raiz.updateMatrixWorld(true);
  }

  // ---------- segmentación: el modelo pintado con un color por diente ----------
  // Una copia sin índices (cada cara con sus tres vértices) para poder pintar por cara; tiene las
  // caras en el mismo orden, así el rayo del mouse da la misma cara que en la original.
  const matSegmentos = new THREE.MeshMatcapMaterial({ matcap: matcapClaro(), vertexColors: true });
  matSegmentos.polygonOffset = true; matSegmentos.polygonOffsetFactor = 1; matSegmentos.polygonOffsetUnits = 2;
  const pintadas = new Map();
  let actual = /** @type {string | null} */ (null);
  /** Pinta la malla `id` según el segmento de cada cara (Int16Array), o le saca la pintura (null). */
  function segmentacion(id, etiquetas) {
    pintadas.get(id)?.disposeBoundsTree();
    pintadas.get(id)?.dispose();
    pintadas.delete(id);
    const g = geometrias.get(id), indices = indicesOriginales.get(id);
    if (g && indices && etiquetas) {
      // cara f = la f-ésima del servidor: se arma con los índices originales, no con los de g
      const pos = g.getAttribute('position').array, nor = g.getAttribute('normal').array;
      const p = new THREE.BufferGeometry();
      const P = new Float32Array(indices.length * 3), N = new Float32Array(indices.length * 3);
      const col = new Float32Array(indices.length * 3);
      const c = new THREE.Color();
      for (let i = 0; i < indices.length; i++) {
        const v = indices[i] * 3;
        P[i * 3] = pos[v]; P[i * 3 + 1] = pos[v + 1]; P[i * 3 + 2] = pos[v + 2];
        N[i * 3] = nor[v]; N[i * 3 + 1] = nor[v + 1]; N[i * 3 + 2] = nor[v + 2];
        colorDeSegmento(etiquetas[Math.floor(i / 3)] ?? -1, c);
        c.toArray(col, i * 3);
      }
      p.setAttribute('position', new THREE.BufferAttribute(P, 3));
      p.setAttribute('normal', new THREE.BufferAttribute(N, 3));
      p.setAttribute('color', new THREE.BufferAttribute(col, 3));
      p.computeBoundsTree();
      pintadas.set(id, p);
    }
    mostrar(actual);
  }

  function mostrar(id) {
    actual = id;
    const pintada = id ? pintadas.get(id) : null;
    const g = pintada ?? (id && geometrias.get(id));
    malla.visible = !!g;
    if (g) malla.geometry = g;
    malla.material = pintada ? matSegmentos : material;
  }

  function encuadrar() {
    if (malla.visible) motor.view.go('iso', { fit: [malla], margin: 1.25, animate: false });
  }

  // ---------- controladores y curva ----------
  const esfera = new THREE.SphereGeometry(1, 16, 12);
  const matPunto = Object.fromEntries(Object.entries(COLORES).map(([k, color]) => [k, new THREE.MeshBasicMaterial({ color, depthTest: k !== 'manija' })]));
  const puntos = new THREE.Group();
  raiz.add(puntos);
  const matCurva = new LineMaterial({ color: COLORES.curva, linewidth: 2.5 });
  // la misma curva sin prueba de profundidad, punteada y tenue: se ve aunque el modelo la tape
  const matOculta = new LineMaterial({ color: COLORES.curva, linewidth: 1.6, depthTest: false, depthWrite: false,
    transparent: true, opacity: 0.55, dashed: true, dashSize: 0.8, gapSize: 0.6 });
  const matManija = new LineMaterial({ color: COLORES.manija, linewidth: 1.5, depthTest: false });
  const cubo = new THREE.BoxGeometry(1.6, 1.6, 1.6);
  let lineas = /** @type {Line2[]} */ ([]);
  /** Las manijas del punto elegido: [{ lado: 'a' | 'b', malla, clave }] */
  let manijas = /** @type {{ lado: string, malla: THREE.Mesh, clave: number[] }[]} */ ([]);
  /** @type {Map<string, THREE.Mesh>} */ const porId = new Map();

  function punto(pos, mat, radio, id) {
    const m = new THREE.Mesh(esfera, mat);
    m.position.set(pos[0], pos[1], pos[2]);
    m.userData = { radio, noEdge: true, noAO: true, id };
    puntos.add(m);
    return m;
  }

  /**
   * Dibuja lo que resolvió el servidor para el movimiento que se mira.
   * Los puntos intermedios (crestas inversas) se agarran como los demás, con id `i:<clave>`.
   * @param {any} r { cerrada, tramos: [{ puntos, claves, info }], controladores } o null
   * @param {string | null} seleccion el punto elegido, el que muestra sus manijas
   * @param {Set<string>} [elegidos] los demás que se marcan como elegidos
   */
  function dibujar(r, seleccion, elegidos = new Set()) {
    puntos.clear();
    porId.clear();
    manijas = [];
    for (const l of new Set(lineas)) { raiz.remove(l); l.geometry.dispose(); }
    lineas = [];
    if (!r) return;
    for (const c of r.controladores) {
      const sel = c.id === seleccion || elegidos.has(c.id);
      // con keyframe en este movimiento se ve lleno y más grande; sin él, es una posición interpolada
      porId.set(c.id, punto(c.pos, sel ? matPunto.seleccion : matPunto[c.tipo], (c.clave ? RADIO_PX : RADIO_PX * 0.65) * (sel ? 1.25 : 1), c.id));
    }
    for (const t of r.tramos) {
      t.info.forEach((info, i) => {
        if (info.clase !== 'inversa') return;
        const id = `i:${info.clave}`;
        porId.set(id, punto(t.claves.slice(i * 3, i * 3 + 3), id === seleccion ? matPunto.seleccion : matPunto.inversa, id === seleccion ? 4.5 : 3.5, id));
      });
      // las manijas Bézier del punto elegido: una línea a cada lado y un cuadradito para agarrar
      const i = t.info.findIndex((info) => info.clase === 'cresta' && info.id === seleccion);
      if (i >= 0) {
        const k = t.claves.slice(i * 3, i * 3 + 3);
        for (const lado of [0, 1]) {
          const h = t.manijas.slice(i * 6 + lado * 3, i * 6 + lado * 3 + 3);
          const guia = new Line2(new LineGeometry().setPositions([...k, ...h]), matManija);
          guia.userData = { noEdge: true, noAO: true };
          guia.frustumCulled = false;
          raiz.add(guia);
          lineas.push(guia);
          const m = punto(h, matPunto.manija, 4.5, null);
          m.geometry = cubo;
          manijas.push({ lado: lado ? 'b' : 'a', malla: m, clave: k });
        }
      }
      const pts = t.puntos.slice();
      if (r.cerrada) pts.push(pts[0], pts[1], pts[2]);
      if (pts.length < 6) continue;
      const geo = new LineGeometry().setPositions(pts);
      const oculta = new Line2(geo, matOculta);
      oculta.computeLineDistances();
      oculta.renderOrder = 10;                          // encima de todo, debajo de la que se ve
      const linea = new Line2(geo, matCurva);
      linea.renderOrder = 11;
      for (const l of [oculta, linea]) {
        l.userData = { noEdge: true, noAO: true };
        l.frustumCulled = false;
        raiz.add(l);
        lineas.push(l);
      }
    }
  }

  /** Dónde está dibujado un punto (coordenadas del archivo), o null. */
  const posicion = (id) => porId.get(id)?.position.toArray() ?? null;

  /** Mueve un controlador ya dibujado, sin esperar al servidor (mientras se arrastra). */
  function moverPunto(id, pos) {
    porId.get(id)?.position.set(pos[0], pos[1], pos[2]);
  }

  // los puntos miden lo mismo en pantalla a cualquier distancia; el que está bajo el mouse, algo más
  const mundo = new THREE.Vector3();
  let resaltado = /** @type {string | null} */ (null);
  motor.onFrame(() => {
    for (const m of [...puntos.children, ...previa.children, ...auto.children, ...marcasLaser.children]) {
      if (!m.userData.radio) continue;                        // las líneas del margen no se escalan
      m.getWorldPosition(mundo);
      const grande = m.userData.id && m.userData.id === resaltado ? 1.45 : 1;
      m.scale.setScalar(motor.view.worldPerPixel([mundo.x, mundo.y, mundo.z]) * m.userData.radio * grande);
    }
  });
  /** Agranda el punto `id` (o ninguno) y cambia el cursor si hay algo para agarrar. */
  function resaltar(id, agarrable = !!id) {
    resaltado = id;
    lienzo.style.cursor = agarrable ? 'pointer' : '';
  }

  // ---------- el rayo del mouse ----------
  const rayo = new THREE.Raycaster();
  rayo.firstHitOnly = true;
  /** Dónde pega el mouse en la malla: [x, y, z] en coordenadas del archivo, o null. */
  function picar(x, y) {
    if (!malla.visible) return null;
    const { origin, dir } = motor.view.ray([x, y]);
    rayo.set(new THREE.Vector3(...origin), new THREE.Vector3(...dir));
    const [golpe] = rayo.intersectObject(malla, false);
    if (!golpe) return null;
    const p = raiz.worldToLocal(golpe.point.clone());
    return { pos: [p.x, p.y, p.z], cara: golpe.faceIndex };
  }

  /** Dónde se ve un punto dibujado: [x, y] en píxeles, o null si queda detrás de la cámara o tapado. */
  function enPantalla(m, x = null, y = null, tol = Infinity) {
    m.getWorldPosition(mundo);
    const [px, py, prof] = motor.view.project([mundo.x, mundo.y, mundo.z]);
    if (prof < 0 || prof > 1) return null;
    if (x !== null && Math.hypot(px - x, py - (y ?? 0)) >= tol) return null;     // lejos: ni se mira si está tapado
    // un punto tapado por el modelo no se agarra: el rayo tiene que llegar hasta él
    const golpe = picar(px, py);
    if (golpe && m.position.distanceTo(new THREE.Vector3(...golpe.pos)) > 1.5) return null;
    return [px, py];
  }

  /**
   * El punto que está bajo el mouse, o null: a menos de `tol` píxeles o de CERCA_MM milímetros
   * (lo que dé más), así de cerca o de lejos siempre hay un margen para agarrarlo.
   */
  function controladorEn(x, y, tol = 11) {
    let mejor = null, dist = Infinity;
    for (const [id, m] of porId) {
      m.getWorldPosition(mundo);
      const margen = Math.max(tol, CERCA_MM / motor.view.worldPerPixel([mundo.x, mundo.y, mundo.z]));
      const p = enPantalla(m, x, y, margen);
      const d = p ? Math.hypot(p[0] - x, p[1] - y) : Infinity;
      if (d < dist) { dist = d; mejor = id; }
    }
    return mejor;
  }

  /** Los controladores (no los puntos intermedios) que se ven dentro del rectángulo, en píxeles. */
  function controladoresEn(x0, y0, x1, y1) {
    const [xa, xb, ya, yb] = [Math.min(x0, x1), Math.max(x0, x1), Math.min(y0, y1), Math.max(y0, y1)];
    return [...porId].filter(([id, m]) => {
      if (id.startsWith('i:')) return false;
      const p = enPantalla(m);
      return p && p[0] >= xa && p[0] <= xb && p[1] >= ya && p[1] <= yb;
    }).map(([id]) => id);
  }

  /** La manija que está bajo el mouse: { lado, clave } o null. */
  function manijaEn(x, y, tol = 10) {
    for (const h of manijas) {
      h.malla.getWorldPosition(mundo);
      const [px, py] = motor.view.project([mundo.x, mundo.y, mundo.z]);
      if (Math.hypot(px - x, py - y) < tol) return { lado: h.lado, clave: h.clave, pos: h.malla.position.toArray() };
    }
    return null;
  }

  /** El punto bajo el mouse sobre el plano que pasa por `pos` y mira a la cámara (coordenadas del archivo). */
  function enPlano(x, y, pos) {
    const { origin, dir } = motor.view.ray([x, y]);
    const o = new THREE.Vector3(...origin), d = new THREE.Vector3(...dir);
    const p = raiz.localToWorld(new THREE.Vector3(...pos));
    const normal = motor.camera.getWorldDirection(new THREE.Vector3());
    const den = d.dot(normal);
    if (Math.abs(den) < 1e-9) return pos;
    const q = raiz.worldToLocal(o.addScaledVector(d, p.sub(o).dot(normal) / den));
    return [q.x, q.y, q.z];
  }

  /** Mueve una manija ya dibujada, sin esperar al servidor. */
  function moverManija(lado, pos) {
    manijas.find((h) => h.lado === lado)?.malla.position.set(pos[0], pos[1], pos[2]);
  }

  // ---------- curva de referencia (un .pts importado, solo para mirar) ----------
  const matRef = new LineMaterial({ color: COLORES.referencia, linewidth: 2 });
  const matRefOculta = new LineMaterial({ color: COLORES.referencia, linewidth: 1.3, depthTest: false, depthWrite: false,
    transparent: true, opacity: 0.5, dashed: true, dashSize: 0.8, gapSize: 0.6 });
  let refLineas = /** @type {Line2[]} */ ([]);
  /** Dibuja la curva de referencia ([x, y, z, ...] en coordenadas del archivo) o la saca (null). */
  function referencia(pts) {
    for (const l of refLineas) raiz.remove(l);
    refLineas[0]?.geometry.dispose();
    refLineas = [];
    if (!pts || pts.length < 6) return;
    const geo = new LineGeometry().setPositions([...pts, pts[0], pts[1], pts[2]]);   // cerrada
    const oculta = new Line2(geo, matRefOculta);
    oculta.computeLineDistances();
    oculta.renderOrder = 8;
    const linea = new Line2(geo, matRef);
    linea.renderOrder = 9;
    for (const l of [oculta, linea]) {
      l.userData = { noEdge: true, noAO: true };
      l.frustumCulled = false;
      raiz.add(l);
      refLineas.push(l);
    }
  }

  // ---------- curva automática (vista previa del motor de curvas: solo se mira) ----------
  const auto = new THREE.Group();
  raiz.add(auto);
  const matAuto = new LineMaterial({ color: COLORES.automatica, linewidth: 2.5 });
  const matAutoOculta = new LineMaterial({ color: COLORES.automatica, linewidth: 1.3, depthTest: false, depthWrite: false,
    transparent: true, opacity: 0.5, dashed: true, dashSize: 0.8, gapSize: 0.6 });
  const matAutoCl = new LineMaterial({ color: COLORES.automatica, linewidth: 1, transparent: true, opacity: 0.55, dashed: true, dashSize: 0.4, gapSize: 0.4 });
  const matHaz = new THREE.LineBasicMaterial({ color: COLORES.automatica, transparent: true, opacity: 0.5 });
  const matMarca = new THREE.MeshBasicMaterial({ color: COLORES.automatica, depthTest: false });
  /**
   * Dibuja la curva automática o la saca (null). `datos`: { contacto, cl, vectores } aplanados [x, y, z, …] en
   * coordenadas del archivo y marcas [[x, y, z, ángulo]]. Con `haz`, el eje de la herramienta cada pocos puntos
   * (4 mm desde afuera hasta la línea); con `cl`, la línea de los puntos CL (donde corta, un poco más allá).
   */
  function automatica(datos, { haz = false, cl = false } = {}) {
    for (const o of [...auto.children]) {
      if (o.geometry !== esfera) o.geometry.dispose();           // las marcas comparten la esfera
      auto.remove(o);
    }
    if (!datos || datos.contacto.length < 6) return;
    const cerrada = (p) => [...p, p[0], p[1], p[2]];
    const agregar = (o, orden) => {
      o.userData = { ...o.userData, noEdge: true, noAO: true };
      o.frustumCulled = false;
      o.renderOrder = orden;
      auto.add(o);
    };
    const geo = new LineGeometry().setPositions(cerrada(datos.contacto));
    const oculta = new Line2(geo, matAutoOculta);
    oculta.computeLineDistances();
    agregar(oculta, 8);
    agregar(new Line2(geo.clone(), matAuto), 9);
    if (cl && datos.cl.length >= 6) {
      const l = new Line2(new LineGeometry().setPositions(cerrada(datos.cl)), matAutoCl);
      l.computeLineDistances();
      agregar(l, 7);
    }
    if (haz) {
      const s = datos.contacto, v = datos.vectores, seg = [];
      for (let i = 0; i + 2 < s.length; i += 3 * 5) {
        seg.push(s[i] - 4 * v[i], s[i + 1] - 4 * v[i + 1], s[i + 2] - 4 * v[i + 2], s[i], s[i + 1], s[i + 2]);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(seg, 3));
      agregar(new THREE.LineSegments(g, matHaz), 7);
    }
    for (const m of datos.marcas ?? []) {
      const e = new THREE.Mesh(esfera, matMarca);
      e.position.set(m[0], m[1], m[2]);
      e.userData = { radio: RADIO_PX * 0.8 };
      agregar(e, 10);
    }
  }

  // ---------- puntos propuestos y el margen que encontró (solo se miran, no se agarran) ----------
  const previa = new THREE.Group();
  raiz.add(previa);
  const matPrevia = Object.fromEntries(['v', 'l', 'e'].map((k) => [k, new THREE.MeshBasicMaterial({ color: COLORES[k], transparent: true, opacity: 0.55, depthTest: false })]));
  const matMargen = Object.fromEntries(['v', 'l', 'limite'].map((k) => [k, new LineMaterial({ color: COLORES[k] ?? 0xffffff, linewidth: 1.5, transparent: true, opacity: 0.85 })]));
  /** Dibuja los puntos propuestos ([{ tipo, pos }]) y las líneas del margen ([{ tipo, pts: [[x, y, z]] }]), o los saca (null). */
  function propuesta(lista, margen = null) {
    for (const o of [...previa.children]) { if (o instanceof Line2) o.geometry.dispose(); previa.remove(o); }
    for (const p of lista ?? []) {
      const m = new THREE.Mesh(esfera, matPrevia[p.tipo]);
      m.position.set(p.pos[0], p.pos[1], p.pos[2]);
      m.userData = { radio: RADIO_PX * 0.9, noEdge: true, noAO: true };
      m.renderOrder = 5;
      previa.add(m);
    }
    for (const { tipo, pts } of margen ?? []) {
      if (pts.length < 2) continue;
      const l = new Line2(new LineGeometry().setPositions(pts.flat()), matMargen[tipo] ?? matMargen.limite);
      l.userData = { noEdge: true, noAO: true };
      l.frustumCulled = false;
      l.renderOrder = 4;
      previa.add(l);
    }
  }

  // ---------- marcas láser (punto 1 y 2): se ven a través del modelo, con su número ----------
  const marcasLaser = new THREE.Group();
  raiz.add(marcasLaser);
  const matLaser = new THREE.MeshBasicMaterial({ color: COLORES.laser, depthTest: false });
  const matLaserClave = new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false });
  /** @type {Record<string, THREE.SpriteMaterial>} */
  const rotulos = {};
  function rotulo(texto) {
    if (!rotulos[texto]) {
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const g = /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));
      g.font = 'bold 44px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.lineWidth = 8; g.strokeStyle = '#000'; g.strokeText(texto, 32, 34);
      g.fillStyle = '#ff7be8'; g.fillText(texto, 32, 34);
      rotulos[texto] = new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false });
    }
    return rotulos[texto];
  }
  /** Dibuja las marcas láser ([{ id: '1' | '2', pos, clave }]) o las saca (null). Con keyframe acá, un anillo blanco. */
  function laser(lista) {
    for (const o of [...marcasLaser.children]) marcasLaser.remove(o);
    for (const m of lista ?? []) {
      if (m.clave) {
        const borde = new THREE.Mesh(esfera, matLaserClave);
        borde.position.set(m.pos[0], m.pos[1], m.pos[2]);
        borde.userData = { radio: RADIO_PX * 1.35, noEdge: true, noAO: true };
        borde.renderOrder = 11;
        marcasLaser.add(borde);
      }
      const e = new THREE.Mesh(esfera, matLaser);
      e.position.set(m.pos[0], m.pos[1], m.pos[2]);
      e.userData = { radio: RADIO_PX * 1.1, noEdge: true, noAO: true };
      e.renderOrder = 12;
      marcasLaser.add(e);
      const r = new THREE.Sprite(rotulo(m.id));
      r.position.set(m.pos[0], m.pos[1], m.pos[2]);
      r.center.set(-0.15, -0.15);                              // arriba a la derecha del punto
      r.userData = { radio: RADIO_PX * 4.5, noEdge: true, noAO: true };
      r.renderOrder = 13;
      marcasLaser.add(r);
    }
  }

  // ---------- vista previa del logo: el texto en un plano horizontal sobre la marca, proyectado hacia abajo ----------
  // Como lo graba el láser de fibra: el haz baja vertical (la pieza va con los dientes arriba) y el galvo rellena el
  // logo; donde la superficie está más abajo o inclinada, la proyección se deforma igual que la marca real.
  const logos = new THREE.Group();
  raiz.add(logos);
  const matLogo = new THREE.PointsMaterial({ color: 0xffe14d, size: 2, sizeAttenuation: false });
  const sonda = new THREE.Mesh();                 // la malla que se mira, sin transformar: rayos en coordenadas del archivo
  const rayoLogo = new THREE.Raycaster();
  rayoLogo.firstHitOnly = true;
  let firmaLogos = '';
  /** Muestras del texto en mm, centradas: [[a, b], ...] con a hacia la derecha de la lectura y b hacia arriba. */
  const mascaras = new Map();
  function muestras(texto, alto, paso = 0.05) {
    const clave = `${texto}|${alto}|${paso}`;
    if (mascaras.has(clave)) return mascaras.get(clave);
    const px = 160, c = document.createElement('canvas');
    const g = /** @type {CanvasRenderingContext2D} */ (c.getContext('2d', { willReadFrequently: true }));
    g.font = `${px}px Arial, "Liberation Sans", Helvetica, sans-serif`;
    c.width = Math.ceil(g.measureText(texto).width) + 40; c.height = Math.ceil(px * 1.4);
    g.font = `${px}px Arial, "Liberation Sans", Helvetica, sans-serif`;
    g.textBaseline = 'middle'; g.fillStyle = '#fff';
    g.fillText(texto, 20, c.height / 2);
    const { data, width, height } = g.getImageData(0, 0, c.width, c.height);
    let x0 = width, x1 = -1, y0 = height, y1 = -1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] < 128) continue;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    const out = [];
    if (x1 >= 0) {
      const mm = alto / (y1 - y0 + 1), cx = (x0 + x1 + 1) / 2, cy = (y0 + y1 + 1) / 2, salto = Math.max(1, paso / mm);
      for (let y = y0; y <= y1; y += salto) for (let x = x0; x <= x1; x += salto) {
        if (data[(Math.round(y) * width + Math.round(x)) * 4 + 3] >= 128) out.push([(x - cx) * mm, (cy - y) * mm]);
      }
    }
    mascaras.set(clave, out);
    return out;
  }
  /**
   * Dibuja el logo de ejemplo proyectado sobre la malla que se mira, en cada marca ([{ pos }]), o lo saca (null).
   * `arriba`: la vertical del modelo (de la base a los dientes); el «arriba» del logo es el frente de la arcada (+X)
   * puesto horizontal, igual que el que se exporta (ux uy uz).
   */
  function logo(marcas, { texto = 'KS', alto = 3, arriba = [0, 0, 1] } = {}) {
    const firma = JSON.stringify([actual, marcas?.map((m) => m.pos), texto, alto, arriba]);
    if (firma === firmaLogos) return;
    firmaLogos = firma;
    for (const o of [...logos.children]) { o.geometry.dispose(); logos.remove(o); }
    if (!marcas?.length || !malla.visible || !texto.trim() || !(alto > 0)) return;
    const z = new THREE.Vector3(...arriba).normalize();
    const u = new THREE.Vector3(1, 0, 0).addScaledVector(z, -z.x);
    if (u.length() < 0.2) u.set(0, 1, 0).addScaledVector(z, -z.y);
    u.normalize();
    const r = new THREE.Vector3().crossVectors(u, z);          // hacia la derecha, mirando desde el haz
    sonda.geometry = malla.geometry;
    const abajo = z.clone().negate(), o = new THREE.Vector3(), pos = [];
    const lista = muestras(texto, alto);
    for (const m of marcas) {
      const centro = new THREE.Vector3(...m.pos).addScaledVector(z, 15);
      for (const [a, b] of lista) {
        o.copy(centro).addScaledVector(r, a).addScaledVector(u, b);
        rayoLogo.set(o, abajo);
        const [golpe] = rayoLogo.intersectObject(sonda, false);
        if (golpe) pos.push(golpe.point.x + z.x * 0.03, golpe.point.y + z.y * 0.03, golpe.point.z + z.z * 0.03);
      }
    }
    if (!pos.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const puntosLogo = new THREE.Points(g, matLogo);
    puntosLogo.userData = { noEdge: true, noAO: true };
    puntosLogo.renderOrder = 10;
    puntosLogo.frustumCulled = false;
    logos.add(puntosLogo);
  }

  /** La opacidad del modelo (1 = sólido). Transparente, la curva y los puntos de atrás se ven. */
  function opacidad(v) {
    const transparente = v < 0.999;
    for (const mat of [material, matSegmentos]) {
      mat.transparent = transparente;
      mat.opacity = v;
      mat.depthWrite = !transparente;         // si escribe profundidad, lo de atrás igual no se ve
      mat.needsUpdate = true;
    }
  }

  /** Dónde cae en el visor un punto dado en coordenadas del archivo: [x, y] en píxeles. */
  function aPantalla(pos) {
    const p = raiz.localToWorld(new THREE.Vector3(pos[0], pos[1], pos[2]));
    return motor.view.project([p.x, p.y, p.z]);
  }

  return { segmentacion, propuesta, referencia, automatica, laser, logo, opacidad, aPantalla, resaltar, posicion, controladoresEn, manijaEn, enPlano, moverManija, motor, lienzo, registrar, olvidar, tiene: (id) => geometrias.has(id), orientar, mostrar, encuadrar, dibujar, moverPunto, picar, controladorEn };
}
