"""Regiones de la arcada y vector del haz en cada punto.

Regiones de ToothCAM (pantalla «Regions and angles»): R1 distal del último molar, R2 vestibular posterior, R3 labial
anterior, R6 lingual anterior, R7 lingual posterior. El haz baja hacia los dientes con el ángulo de la región; los
ángulos caen en la grilla min_lift + k·angle_resolution (con 5 y 2: 11, 25, 35, 45...) y pasan de una región a la
otra con una rampa.
"""
from __future__ import annotations

import numpy as np
from scipy.spatial import cKDTree

from .curva import normales_adentro
from .modelo import Diente
from .parametros import Parametros

ANTERIORES = 3  # central, lateral y canino


def diente_cercano(q: np.ndarray, dientes: list[Diente], muestras_por_diente: int = 4000) -> np.ndarray:
    pts, ids = [], []
    for i, d in enumerate(dientes):
        p = d.malla.sample(muestras_por_diente)
        pts.append(p)
        ids.append(np.full(len(p), i))
    _, j = cKDTree(np.vstack(pts)).query(q, workers=-1)
    return np.concatenate(ids)[j]


def regiones(q: np.ndarray, dientes: list[Diente]) -> np.ndarray:
    """Región ('r1', 'r2', 'r3', 'r6', 'r7') de cada punto de la curva."""
    c = np.array([d.centro for d in dientes])
    x0 = c[:, 0].min() - 10.0
    centro = np.array([x0, 0.0])
    k = diente_cercano(q, dientes)
    out = np.empty(len(q), dtype=object)
    for i, p in enumerate(q):
        d = dientes[k[i]]
        vestibular = np.linalg.norm(p[:2] - centro) > np.linalg.norm(d.centro[:2] - centro)
        if d.ultimo:
            prev = [e for e in dientes if e.lado == d.lado and e.orden == d.orden - 1]
            eje = d.centro[:2] - (prev[0].centro[:2] if prev else centro)
            eje /= np.linalg.norm(eje)
            if np.dot(p[:2] - d.centro[:2], eje) > 0:
                out[i] = "r1"
                continue
        anterior = d.orden <= ANTERIORES
        out[i] = ("r3" if anterior else "r2") if vestibular else ("r6" if anterior else "r7")
    return out


def angulos(reg: np.ndarray, p: Parametros, maxilar: str, rampa: int = 21) -> np.ndarray:
    """Ángulo de bajada (grados) por punto: el de su región, con una rampa (media móvil circular de `rampa`
    puntos) y redondeado a la grilla min_lift + k·angle_resolution dentro de [min_lift, max_lift]."""
    a = np.array([p.angulo(r, maxilar) for r in reg], float)
    if rampa > 1:
        k = np.ones(rampa) / rampa
        a = np.convolve(np.concatenate([a[-rampa:], a, a[:rampa]]), k, mode="same")[rampa:-rampa]
    g = p.min_lift_angle + np.ceil((a - p.min_lift_angle) / p.angle_resolution - 1e-9) * p.angle_resolution
    return np.clip(g, p.min_lift_angle, p.max_lift_angle)


def vectores(q: np.ndarray, ang_grados: np.ndarray, ventana: int = 1) -> np.ndarray:
    """Haz unitario: horizontal hacia los dientes, bajando `ang_grados` respecto de la horizontal. La dirección
    horizontal sale de la curva promediada en `ventana` puntos (media móvil circular)."""
    if ventana > 1:
        k = np.ones(ventana) / ventana
        q = np.column_stack([np.convolve(np.concatenate([q[-ventana:, j], q[:, j], q[:ventana, j]]), k, "same")[ventana:-ventana] for j in range(3)])
    n = normales_adentro(q)
    a = np.radians(ang_grados)[:, None]
    v = n * np.cos(a)
    v[:, 2] = -np.sin(a[:, 0])
    return v
