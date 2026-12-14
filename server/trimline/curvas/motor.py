"""Motor: set Type1 → curva de corte (puntos CL + haz), como ToothCAM.

Pasos (v0):
1. Línea de contacto S sobre la encía: isolínea de distancia = offset a los dientes engrosados (y attachments).
2. Suavizado sobre la encía sin acercarse a los dientes más que el offset (puentea troneras), sentido (CCW/CW) y remuestreo uniforme a cl_number puntos.
3. Haz por región (R1/R2/R3/R6/R7) con rampa y grilla de ángulos; CL = S + cut_depth·v.
4. Marcas sobre los primeros molares.
Falta (ToothCAM lo hace): evitar colisiones del haz con dientes/attachments (search angle, move dist), puentes de
dientes faltantes (lack tooth width), arco distal (link arc radius), lip/tongue flat, cut depth back tooth.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from . import curva as cv
from .direcciones import angulos, regiones, vectores
from .formato import CurvaCL
from .superficie import superficie
from .limite import Campo, campo, linea_contacto
from .marcas import marcas
from .modelo import SetType1
from .parametros import Parametros

# Pasadas de suavizado propias por cada «Smooth times» de ToothCAM (con muestras cada 0,5 mm). Calibrado el
# 2026-12-14 con 13 pares: 100 de ToothCAM ≈ 30 nuestras (sesgo ~0 hacia los dientes y en z, largo ±2 %).
FACTOR_SUAVIZADO = 0.3


class CurvaInvalida(RuntimeError):
    """La geometría no permite una curva confiable (línea partida o abierta): no se escribe nada."""


@dataclass
class Resultado:
    curva: CurvaCL
    contacto: np.ndarray              # S: puntos sobre la encía
    regiones: np.ndarray
    angulos: np.ndarray
    avisos: list[str] = field(default_factory=list)


def punto_de_arranque(q: np.ndarray, s: SetType1, reg: np.ndarray) -> int:
    """Lingual del último diente del lado −Y (donde arrancan las curvas de ToothCAM)."""
    ult = [d for d in s.dientes if d.lado == -1 and d.ultimo]
    if not ult:
        return 0
    c = ult[0].centro
    lingual = np.isin(reg, ["r6", "r7"])
    dist = np.linalg.norm(q[:, :2] - c[:2], axis=1)
    dist[~lingual] = np.inf
    return int(np.argmin(dist)) if np.isfinite(dist).any() else 0


def contacto_crudo(s: SetType1, p: Parametros):
    """Isolíneas de contacto sin suavizar (lo más caro del cálculo)."""
    lineas, _ = linea_contacto(s.encia, s.malla_dientes, p.offset_dientes(), s.att, p.offset_attachments())
    return lineas


def _ventana(puntos_a_250: int, cl_number: int) -> int:
    """Ventanas calibradas en puntos con cl_number = 250 (~1 mm entre puntos): se escalan para que sigan midiendo lo
    mismo en mm si cambia la cantidad de puntos."""
    return max(1, round(puntos_a_250 * cl_number / 250)) | 1


def cuerpos_anomalos(s: SetType1) -> list[str]:
    """Dientes que parecen varios fusionados (puente, segmentación mala): área > 2× la del molar típico del set."""
    areas = np.array([d.malla.area for d in s.dientes])
    ref = np.median(np.sort(areas)[-4:]) if len(areas) >= 4 else areas.max()
    lado = {-1: "−Y", 1: "+Y"}
    return [f"lado {lado[d.lado]} diente {d.orden}: área {d.malla.area:.0f} mm² (¿varios dientes en un cuerpo?)"
            for d in s.dientes if d.malla.area > 2 * ref]


def generar(s: SetType1, p: Parametros | None = None, paso_suavizado: float = 0.5, rampa: int | None = None,
            lineas=None, restringir: bool = True, ventana_haz: int | None = None) -> Resultado:
    """Curva de un set. Con `lineas` (isolíneas ya calculadas) no se recalcula el contacto: ver Motor."""
    p = p or Parametros()
    rampa = _ventana(21, p.cl_number) if rampa is None else rampa
    ventana_haz = _ventana(21, p.cl_number) if ventana_haz is None else ventana_haz
    avisos: list[str] = [f"cuerpo anómalo: {a}" for a in cuerpos_anomalos(s)]
    if lineas is None:
        lineas = contacto_crudo(s, p)
    if not lineas:
        raise RuntimeError("la isolínea de contacto no cruza la encía (¿offset demasiado grande?)")
    q, cerrada = lineas[0]
    if not cerrada:
        raise CurvaInvalida("la línea de contacto no cierra sobre la encía (¿falta encía detrás de un molar?)")
    largos = [cv.largo(l) for l, _ in lineas[1:3]]
    if largos and largos[0] > 0.3 * cv.largo(q):
        raise CurvaInvalida(f"la línea de contacto se parte en dos ({cv.largo(q):.0f} y {largos[0]:.0f} mm): "
                            "¿falta un diente? (el puente «lack tooth width» todavía no está)")
    restr = cv.alejar(s.encia, s.malla_dientes, p.offset_dientes()) if restringir else None
    q = cv.suavizar(q, s.encia, round(p.smooth_times * FACTOR_SUAVIZADO), paso=paso_suavizado, restriccion=restr)
    q = cv.orientar(q, p.path_ccw)
    q = cv.remuestrear(q, n=p.cl_number)
    q = cv.proyectar(s.encia, q)
    reg = regiones(q, s.dientes)
    i0 = punto_de_arranque(q, s, reg)
    q, reg = cv.arrancar_en(q, i0), np.roll(reg, -i0)
    ang = angulos(reg, p, s.maxilar, rampa=rampa)
    v = vectores(q, ang, ventana_haz)
    cl = q + p.cut_depth * v
    mk = marcas(s.dientes) if p.mark_two_side else np.zeros((0, 4))
    return Resultado(CurvaCL(cl, v, mk), q, reg, ang, avisos)


class Motor:
    """Un set preparado para sacar muchas curvas con distintos parámetros (vista previa interactiva): los índices
    de la encía y de los dientes y el campo de distancia de la encía a los dientes se calculan una sola vez; cada
    curva después sale en menos de un segundo. Vale para offsets hasta `hasta` − 1 mm."""

    def __init__(self, s: SetType1, hasta: float = 3.0):
        self.set = s
        self.campo: Campo = campo(s.encia, s.malla_dientes, s.att, hasta)
        superficie(s.encia)                 # el índice de la encía también, para que la primera curva no tarde más

    def curva(self, p: Parametros | None = None, **kw) -> Resultado:
        p = p or Parametros()
        lineas, _ = linea_contacto(self.set.encia, self.set.malla_dientes, p.offset_dientes(), self.set.att,
                                   p.offset_attachments(), campo_=self.campo)
        return generar(self.set, p, lineas=lineas, **kw)
