"""Línea de contacto sobre la encía: la isolínea donde la distancia a los dientes (y attachments) vale el offset.

Es lo que el log de ToothCAM llama OffsetToothMeshes → intersection: el diente engrosado por el espesor del
alineador cortado con la encía. La distancia es euclídea en 3D (la del offset), no geodésica.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import trimesh

from .superficie import superficie


def distancia(malla: trimesh.Trimesh, puntos: np.ndarray, exacta_hasta: float) -> np.ndarray:
    """Distancia de cada punto a la superficie de `malla`: estimación con la nube de muestras y exacta para los
    puntos a menos de `exacta_hasta`."""
    sup = superficie(malla)
    d, _ = sup.arbol.query(puntos, workers=-1)
    cerca = d < exacta_hasta
    if cerca.any():
        d[cerca] = sup.cercano(puntos[cerca])[1]
    return d


def isolineas(malla: trimesh.Trimesh, f: np.ndarray) -> list[tuple[np.ndarray, bool]]:
    """Isolíneas f=0 de un campo por vértice. Devuelve [(puntos (n,3), cerrada)], de la más larga a la más corta.
    Cada punto es el cruce sobre una arista; dos cruces de la misma cara forman un segmento."""
    f = np.where(np.abs(f) < 1e-9, 1e-9, f)
    F = malla.faces
    neg = f[F] < 0
    corta = neg.any(1) & ~neg.all(1)
    caras = F[corta]
    # aristas de cada cara que cruzan: (a,b) con signos distintos
    pares = np.stack([caras[:, [0, 1]], caras[:, [1, 2]], caras[:, [2, 0]]], axis=1)  # (m,3,2)
    cruza = (f[pares[..., 0]] < 0) != (f[pares[..., 1]] < 0)
    aristas = np.sort(pares[cruza].reshape(-1, 2), axis=1).reshape(-1, 2, 2)  # 2 aristas por cara
    unicas, inv = np.unique(aristas.reshape(-1, 2), axis=0, return_inverse=True)
    inv = inv.reshape(-1, 2)
    a, b = unicas[:, 0], unicas[:, 1]
    t = f[a] / (f[a] - f[b])
    pts = malla.vertices[a] + t[:, None] * (malla.vertices[b] - malla.vertices[a])
    # encadenar: cada nodo (arista cruzada) tiene grado 1 o 2
    vecinos: dict[int, list[int]] = {}
    for u, v in inv:
        vecinos.setdefault(int(u), []).append(int(v))
        vecinos.setdefault(int(v), []).append(int(u))
    vistos: set[int] = set()
    lineas = []
    # primero las abiertas (arrancan en un extremo), después las cerradas
    inicios = [n for n, vs in vecinos.items() if len(vs) == 1] + list(vecinos)
    for s in inicios:
        if s in vistos:
            continue
        camino = [s]
        vistos.add(s)
        previo, actual = None, s
        while True:
            sig = [n for n in vecinos[actual] if n != previo and n not in vistos]
            if not sig:
                cerrada = len(camino) > 2 and s in vecinos[actual] and previo is not None
                break
            previo, actual = actual, sig[0]
            camino.append(actual)
            vistos.add(actual)
        lineas.append((pts[camino], cerrada))
    largo = lambda q: float(np.linalg.norm(np.diff(q, axis=0), axis=1).sum())
    lineas.sort(key=lambda lc: -largo(lc[0]))
    return lineas


@dataclass
class Campo:
    """Distancia de cada vértice de la encía a los dientes y a los attachments, exacta hasta `hasta` mm. No depende
    del offset: con un campo se sacan las líneas de contacto de cualquier offset < hasta − 1 sin recalcular."""
    dientes: np.ndarray
    att: np.ndarray | None
    hasta: float


def campo(encia: trimesh.Trimesh, dientes: trimesh.Trimesh, att: trimesh.Trimesh | None = None,
          hasta: float = 3.0) -> Campo:
    V = encia.vertices
    da = distancia(att, V, hasta) if att is not None and len(att.faces) else None
    return Campo(distancia(dientes, V, hasta), da, hasta)


def linea_contacto(encia: trimesh.Trimesh, dientes: trimesh.Trimesh, offset: float,
                   att: trimesh.Trimesh | None = None, offset_att: float | None = None, campo_: Campo | None = None):
    """Isolíneas de la distancia a (dientes ⊕ offset) ∪ (attachments ⊕ offset_att) sobre la encía. Con `campo_`
    (si alcanza para el offset) no se recalcula la distancia."""
    oa = offset if offset_att is None else offset_att
    if campo_ is None or max(offset, oa) + 1.0 > campo_.hasta:
        campo_ = campo(encia, dientes, att, max(offset, oa) + 1.0)
    f = campo_.dientes - offset
    if campo_.att is not None:
        f = np.minimum(f, campo_.att - oa)
    return isolineas(encia, f), f
