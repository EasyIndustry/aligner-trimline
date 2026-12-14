"""Marcas («Mark two side»): un punto sobre la cara oclusal del primer molar de cada lado, con un ángulo.

En las curvas de ToothCAM las 2 primeras líneas caen sobre el centro oclusal (a 0,2-0,3 mm del centroide en XY) del
diente de mayor área de cada lado, que suele ser el primer molar: acierta 18 de 20 marcas en 10 sets (el ordinal 6
desde la línea media acierta 12; falla con dientes faltantes o premolares extraídos). El 6.º valor es un ángulo cuya
definición todavía no está confirmada: acá va el de la tangente de la arcada en ese diente (difiere 1-4°).
"""
from __future__ import annotations

import numpy as np

from .modelo import Diente

def _tope(d: Diente, radio: float = 1.5) -> float:
    """z de la marca: el punto más alto del diente a menos de `radio` mm (en XY) de su centro. Contra 26 marcas de
    ToothCAM: sesgo −0,03 mm, mediana 0,28 (el rayo vertical en el centro caía en la fosa, ~1 mm abajo)."""
    v = d.malla.vertices
    cerca = np.linalg.norm(v[:, :2] - d.centro[:2], axis=1) < radio
    return float(v[cerca, 2].max() if cerca.any() else v[:, 2].max())


def marcas(dientes: list[Diente]) -> np.ndarray:
    """(k,4): x y z ángulo, primero el lado −Y y después el +Y (como en ToothCAM)."""
    out = []
    for lado in (-1, 1):
        del_lado = sorted([d for d in dientes if d.lado == lado], key=lambda d: d.orden)
        if not del_lado:
            continue
        d = max(del_lado, key=lambda e: e.malla.area)
        vec = [e for e in del_lado if abs(e.orden - d.orden) == 1]
        if len(vec) == 2:
            t = vec[0].centro - vec[1].centro if vec[0].orden < vec[1].orden else vec[1].centro - vec[0].centro
        elif vec:
            t = vec[0].centro - d.centro if vec[0].orden < d.orden else d.centro - vec[0].centro
        else:
            t = np.array([1.0, 0.0, 0.0])
        ang = float(np.degrees(np.arctan2(t[1], t[0])))
        ang = (ang + 90) % 180 - 90
        out.append([d.centro[0], d.centro[1], _tope(d), ang])
    return np.array(out) if out else np.zeros((0, 4))
