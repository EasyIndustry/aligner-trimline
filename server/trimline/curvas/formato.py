"""Lectura y escritura de curvas (ToothCAM escribe con CRLF).

ToothCAM (.txt): 2 líneas de marcas «x y z 0.01 0.01 ángulo», después cl_number puntos «x y z dx dy dz» y los 2
primeros repetidos al final (lazo cerrado con solape), y «END».
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np


@dataclass
class CurvaCL:
    puntos: np.ndarray            # (n,3) puntos CL
    vectores: np.ndarray          # (n,3) haz unitario
    marcas: np.ndarray            # (k,4) x y z ángulo (k = 0..2)


def _num(x: float) -> str:
    return f"{x:.6g}"


def escribir_toothcam(ruta: str, c: CurvaCL, fin_de_linea: str = "\r\n") -> None:
    lineas = [" ".join([_num(m[0]), _num(m[1]), _num(m[2]), "0.01", "0.01", _num(m[3])]) for m in c.marcas]
    n = len(c.puntos)
    for i in list(range(n)) + [0, 1]:
        lineas.append(" ".join(_num(x) for x in (*c.puntos[i], *c.vectores[i])))
    lineas.append("END")
    with open(ruta, "w", newline="") as f:
        f.write(fin_de_linea.join(lineas) + fin_de_linea)


def leer_toothcam(ruta: str, marcas: int = 2) -> CurvaCL:
    filas = [l.split() for l in open(ruta) if l.strip()]
    if filas and filas[-1] == ["END"]:
        filas = filas[:-1]
    a = np.array([[float(x) for x in f] for f in filas])
    m, p = a[:marcas], a[marcas:]
    # quitar la repetición del cierre (los primeros puntos repetidos al final)
    k = 0
    while k < min(4, len(p) // 2) and np.allclose(p[len(p) - 1 - k], p[1 - k if k < 2 else 0]):
        k += 1
    if len(p) > 2 and np.allclose(p[-2:], p[:2]):
        p = p[:-2]
    v = p[:, 3:] / np.linalg.norm(p[:, 3:], axis=1)[:, None]
    return CurvaCL(p[:, :3], v, np.column_stack([m[:, :3], m[:, 5]]) if len(m) else np.zeros((0, 4)))
