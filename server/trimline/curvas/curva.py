"""Operaciones sobre la curva cerrada: remuestreo por arco, suavizado sobre la encía, sentido y punto de arranque."""
from __future__ import annotations

import numpy as np
import trimesh

from .superficie import superficie


def largo(q: np.ndarray, cerrada: bool = True) -> float:
    d = np.diff(np.vstack([q, q[:1]]) if cerrada else q, axis=0)
    return float(np.linalg.norm(d, axis=1).sum())


def remuestrear(q: np.ndarray, n: int | None = None, paso: float | None = None) -> np.ndarray:
    """Remuestrea una curva CERRADA en n puntos equiespaciados por arco (o con el paso dado). El primer punto se
    conserva."""
    c = np.vstack([q, q[:1]])
    s = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(c, axis=0), axis=1))])
    if n is None:
        n = max(8, int(round(s[-1] / paso)))
    t = np.arange(n) * s[-1] / n
    return np.column_stack([np.interp(t, s, c[:, k]) for k in range(3)])


def proyectar(malla: trimesh.Trimesh, q: np.ndarray) -> np.ndarray:
    return superficie(malla).cercano(q)[0]


def suavizar(q: np.ndarray, malla: trimesh.Trimesh, veces: int, paso: float = 0.5, lam: float = 0.5,
             proyectar_cada: int = 5, restriccion=None) -> np.ndarray:
    """Suavizado laplaciano de la curva cerrada, `veces` iteraciones con muestras cada `paso` mm, reproyectando a la
    encía cada `proyectar_cada` iteraciones y al final. `restriccion(q) -> q` corrige los puntos que no cumplen
    (p. ej. los que quedaron más cerca de los dientes que el offset): así la curva puentea las troneras sin meterse
    en los dientes, como la de ToothCAM. (ToothCAM: «Smooth times»; la equivalencia exacta está por calibrar.)"""
    q = remuestrear(q, paso=paso)
    for i in range(1, veces + 1):
        q = q + lam * (0.5 * (np.roll(q, 1, 0) + np.roll(q, -1, 0)) - q)
        if i % proyectar_cada == 0 or i == veces:
            q = proyectar(malla, q)
            if restriccion is not None:
                q = restriccion(q)
            q = remuestrear(q, paso=paso)
    return proyectar(malla, q)


def alejar(malla_sobre: trimesh.Trimesh, obstaculo: trimesh.Trimesh, offset: float, pasadas: int = 3):
    """Restricción: cada punto a menos de `offset` del `obstaculo` se corre en la dirección que lo aleja (desde el
    punto más cercano del obstáculo) hasta quedar a `offset`, y se vuelve a apoyar sobre `malla_sobre`."""
    _cp = superficie(obstaculo).cercano

    def r(q: np.ndarray) -> np.ndarray:
        for _ in range(pasadas):
            c, d = _cp(q)
            cerca = d < offset - 1e-3
            if not cerca.any():
                break
            u = q[cerca] - c[cerca]
            u /= np.maximum(np.linalg.norm(u, axis=1), 1e-9)[:, None]
            q = q.copy()
            q[cerca] = c[cerca] + u * offset
            q = proyectar(malla_sobre, q)
        return q
    return r


def area_xy(q: np.ndarray) -> float:
    return 0.5 * float(np.sum(q[:, 0] * np.roll(q[:, 1], -1) - np.roll(q[:, 0], -1) * q[:, 1]))


def orientar(q: np.ndarray, ccw: bool) -> np.ndarray:
    """Sentido de la curva visto desde +Z."""
    return q if (area_xy(q) > 0) == ccw else q[::-1].copy()


def arrancar_en(q: np.ndarray, i: int) -> np.ndarray:
    return np.roll(q, -i, axis=0)


def tangentes_xy(q: np.ndarray) -> np.ndarray:
    t = np.roll(q, -1, 0) - np.roll(q, 1, 0)
    t[:, 2] = 0
    return t / np.linalg.norm(t, axis=1)[:, None]


def normales_adentro(q: np.ndarray) -> np.ndarray:
    """Normal horizontal que apunta al interior del lazo en planta (donde están los dientes)."""
    t = tangentes_xy(q)
    izq = np.column_stack([-t[:, 1], t[:, 0], np.zeros(len(t))])
    return izq if area_xy(q) > 0 else -izq
