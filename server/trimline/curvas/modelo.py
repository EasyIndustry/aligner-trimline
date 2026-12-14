"""Carga del «model set» Type1 que abre ToothCAM: <base>-gum.stl (encía, superficie abierta), <base>-tooth.ply
(coronas cerradas, una por diente), <base>-att.stl (attachments, opcional) y <base>-MatA.txt (matriz 4x4)."""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from functools import cached_property

import numpy as np
import trimesh

AREA_DIENTE_MIN = 25.0  # mm²: cuerpos más chicos del tooth.ply no son dientes (restos)


@dataclass
class Diente:
    malla: trimesh.Trimesh
    centro: np.ndarray          # centroide
    lado: int = 0               # -1 (lado y<0), +1 (lado y>0)
    orden: int = 0              # 1 = central ... n = último molar de ese lado
    ultimo: bool = False


@dataclass
class SetType1:
    nombre: str
    maxilar: str                # 'L' inferior, 'U' superior
    encia: trimesh.Trimesh
    dientes: list[Diente]
    att: trimesh.Trimesh | None = None
    matriz: np.ndarray = field(default_factory=lambda: np.eye(4))

    @cached_property
    def malla_dientes(self) -> trimesh.Trimesh:
        """Todos los dientes en una malla. Memorizada: su índice espacial se arma una sola vez."""
        return trimesh.util.concatenate([d.malla for d in self.dientes])


def maxilar_de(nombre: str) -> str:
    m = re.search(r"-([LU])\d{2}-[AB]$", nombre)
    if not m:
        raise ValueError(f"no reconozco el maxilar en el nombre {nombre!r} (se espera <ID>-[LU]nn-[A|B])")
    return m.group(1)


def leer_matriz(ruta: str) -> np.ndarray:
    v = [float(x) for x in open(ruta).read().split()]
    return np.array(v[:16]).reshape(4, 4) if len(v) >= 16 else np.eye(4)


def numerar(dientes: list[Diente]) -> None:
    """Lado y orden de cada diente desde la línea media. El frente de la arcada está en +X y el ancho en Y."""
    if not dientes:
        return
    c = np.array([d.centro for d in dientes])
    x0 = c[:, 0].min() - 10.0  # centro del arco: detrás de los molares
    for d in dientes:
        d.lado = 1 if d.centro[1] >= 0 else -1
    for lado in (-1, 1):
        del_lado = [d for d in dientes if d.lado == lado]
        # ángulo desde el frente: 0 en la línea media, crece hacia distal
        del_lado.sort(key=lambda d: abs(np.arctan2(d.centro[1], d.centro[0] - x0)))
        for i, d in enumerate(del_lado, 1):
            d.orden = i
            d.ultimo = i == len(del_lado)


def cargar_set(base: str, maxilar: str | None = None) -> SetType1:
    """`base` es la ruta sin sufijo, p. ej. carpeta/XX000-L00-A. `maxilar` ('L'|'U') si el nombre no lo dice."""
    nombre = os.path.basename(base)
    encia = trimesh.load(base + "-gum.stl", force="mesh")  # process=True suelda los vértices del STL
    tooth = trimesh.load(base + "-tooth.ply", force="mesh")
    dientes = [Diente(m, np.asarray(m.centroid)) for m in tooth.split(only_watertight=False) if m.area >= AREA_DIENTE_MIN]
    numerar(dientes)
    att = trimesh.load(base + "-att.stl", force="mesh") if os.path.exists(base + "-att.stl") else None
    mat = leer_matriz(base + "-MatA.txt") if os.path.exists(base + "-MatA.txt") else np.eye(4)
    return SetType1(nombre, maxilar or maxilar_de(nombre), encia, dientes, att, mat)
