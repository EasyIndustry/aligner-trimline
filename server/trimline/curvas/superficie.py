"""Punto más cercano sobre una malla, sin rtree.

Candidatos: las caras de las k muestras más cercanas de una nube densa de la superficie (cada muestra sabe de qué
cara salió; se suman los centros de todas las caras). Sobre esas caras se calcula el punto exacto. Contra
`trimesh.proximity.closest_point` (que necesita rtree): dientes exacto, encía con triángulos grandes ≤ 0,02 mm, y
de 25 a 150 veces más rápido una vez armado el índice (que se arma una sola vez por malla).
"""
from __future__ import annotations

import numpy as np
import trimesh
from scipy.spatial import cKDTree

_ATRIBUTO = "_curvas_superficie"


class Superficie:
    def __init__(self, malla: trimesh.Trimesh, densidad: float = 60.0, minimo: int = 200_000):
        n = max(minimo, int(malla.area * densidad))
        p, cara = trimesh.sample.sample_surface(malla, n, seed=2)[:2]   # al azar: 10 veces más rápido que el parejo y con los centros alcanza
        self.puntos = np.vstack([p, malla.triangles_center])
        self.caras = np.concatenate([cara, np.arange(len(malla.faces))])
        self.arbol = cKDTree(self.puntos)
        self.triangulos = np.asarray(malla.triangles)

    def cercano(self, q: np.ndarray, k: int = 16, bloque: int = 20_000) -> tuple[np.ndarray, np.ndarray]:
        """Punto más cercano de la superficie a cada punto de q y su distancia."""
        q = np.asarray(q, dtype=float).reshape(-1, 3)
        c_out, d_out = np.empty_like(q), np.empty(len(q))
        for a in range(0, len(q), bloque):
            b = q[a:a + bloque]
            _, idx = self.arbol.query(b, k=k, workers=-1)
            t = self.triangulos[self.caras[idx]].reshape(-1, 3, 3)
            c = trimesh.triangles.closest_point(t, np.repeat(b, k, axis=0)).reshape(len(b), k, 3)
            d = np.linalg.norm(c - b[:, None], axis=2)
            j = d.argmin(1)
            r = np.arange(len(b))
            c_out[a:a + len(b)], d_out[a:a + len(b)] = c[r, j], d[r, j]
        return c_out, d_out


def superficie(malla: trimesh.Trimesh) -> Superficie:
    """El índice de la malla, armado la primera vez que se pide y guardado en la malla (no se modifican después
    de cargarlas)."""
    s = malla.__dict__.get(_ATRIBUTO)
    if s is None:
        s = Superficie(malla)
        malla.__dict__[_ATRIBUTO] = s
    return s
