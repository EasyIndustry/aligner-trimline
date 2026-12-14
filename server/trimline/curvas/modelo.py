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


def _ply_ascii(ruta: str) -> trimesh.Trimesh | None:
    """Lee un PLY ASCII de triángulos (como los -tooth.ply de ToothCAM) con numpy: 4 veces más rápido que
    trimesh.load y la misma malla. None si el archivo no es de ese tipo (binario, caras no triangulares, otras
    propiedades en las caras): entonces lo lee trimesh."""
    with open(ruta, "rb") as f:
        datos = f.read()
    fin = datos.find(b"end_header")
    if fin < 0:
        return None
    cab = datos[:fin].decode("ascii", "replace").splitlines()
    if "format ascii 1.0" not in [c.strip() for c in cab]:
        return None
    elementos: list[list] = []                                # [nombre, cantidad, propiedades]
    for c in cab:
        p = c.split()
        if p[:1] == ["element"]:
            elementos.append([p[1], int(p[2]), []])
        elif p[:1] == ["property"] and elementos:
            elementos[-1][2].append(p)
    if [e[0] for e in elementos] != ["vertex", "face"]:
        return None
    (_, nv, pv), (_, nf, pf) = elementos
    if len(pf) != 1 or pf[0][1] != "list" or [q[-1] for q in pv[:3]] != ["x", "y", "z"] or any(q[1] == "list" for q in pv):
        return None
    num = np.array(datos[datos.index(b"\n", fin) + 1:].split(), dtype=np.float64)
    if len(num) != nv * len(pv) + nf * 4:
        return None
    caras = num[nv * len(pv):].reshape(nf, 4)
    if not (caras[:, 0] == 3).all():
        return None
    return trimesh.Trimesh(num[: nv * len(pv)].reshape(nv, len(pv))[:, :3], caras[:, 1:].astype(np.int64))


def _leer_dientes(ruta: str) -> trimesh.Trimesh:
    try:
        m = _ply_ascii(ruta)
    except (ValueError, OSError):
        m = None
    return m if m is not None else trimesh.load(ruta, force="mesh")


def cargar_set(base: str, maxilar: str | None = None) -> SetType1:
    """`base` es la ruta sin sufijo, p. ej. carpeta/XX000-L00-A. `maxilar` ('L'|'U') si el nombre no lo dice."""
    nombre = os.path.basename(base)
    encia = trimesh.load(base + "-gum.stl", force="mesh")  # process=True suelda los vértices del STL
    tooth = _leer_dientes(base + "-tooth.ply")
    dientes = [Diente(m, np.asarray(m.centroid)) for m in tooth.split(only_watertight=False) if m.area >= AREA_DIENTE_MIN]
    numerar(dientes)
    att = trimesh.load(base + "-att.stl", force="mesh") if os.path.exists(base + "-att.stl") else None
    mat = leer_matriz(base + "-MatA.txt") if os.path.exists(base + "-MatA.txt") else np.eye(4)
    return SetType1(nombre, maxilar or maxilar_de(nombre), encia, dientes, att, mat)
