"""Curva automática: la línea de corte calculada como el software de la máquina (ToothCAM), para mirarla en vivo.

Necesita el set tipo 1 al lado del modelo abierto, con el mismo nombre: <base>-gum.stl (la encía) y
<base>-tooth.ply (los dientes por separado); <base>-att.stl (attachments) si está. El modelo y el set salen del
mismo export, así que están en el mismo marco y la curva se dibuja directo encima.

Por modelo se prepara una vez (leer el set, los índices y la distancia de la encía a los dientes: unos segundos)
y después cada cambio de parámetro tarda décimas de segundo. Es una vista previa: no toca la curva del trabajo
ni lo que se exporta.
"""
from __future__ import annotations

import threading
import time
from collections import OrderedDict
from pathlib import Path

import numpy as np

from . import nombres
from .curvas.modelo import cargar_set
from .curvas.motor import CurvaInvalida, Motor
from .curvas.parametros import Parametros

# modelos preparados que se guardan (cada uno ocupa unos cientos de MB con sus índices)
MAX_PREPARADOS = 3
_preparados: OrderedDict[str, tuple[Motor, str]] = OrderedDict()
_global = threading.Lock()
# se prepara un modelo por vez: recorrer la línea de tiempo no lanza varias preparaciones juntas
_preparando = threading.Lock()


class SinSet(ValueError):
    """El modelo no tiene al lado la encía y los dientes por separado."""


def base_del_set(nombre: str, ruta: str | None) -> Path:
    """La ruta del set sin sufijo (…/XX000-L01-A) si al lado del modelo están el -gum.stl y el -tooth.ply."""
    if not ruta:
        raise SinSet(f"no se sabe en qué carpeta está {nombre}: la curva automática busca la encía y los dientes "
                     "al lado del modelo (abrilo con Nuevo proyecto)")
    modelo = Path(ruta)
    base = modelo.with_suffix("")
    faltan = [base.name + s for s in ("-gum.stl", "-tooth.ply") if not Path(str(base) + s).is_file()]
    if faltan:
        raise SinSet(f"al lado de {modelo.name} no está {' ni '.join(faltan)}: la curva automática necesita la "
                     "encía y los dientes por separado (set tipo 1)")
    return base


def _motor(malla) -> tuple[Motor, str, float]:
    """El modelo preparado (y cuánto tardó prepararlo, 0 si ya estaba). Se prepara uno por vez; los pedidos que
    llegan mientras tanto esperan y, si era el mismo modelo, lo encuentran listo."""
    with _global:
        if malla.id in _preparados:
            _preparados.move_to_end(malla.id)
            return (*_preparados[malla.id], 0.0)
    with _preparando:
        with _global:
            if malla.id in _preparados:
                return (*_preparados[malla.id], 0.0)
        t = time.perf_counter()
        base = base_del_set(malla.nombre, malla.ruta)
        maxilar = {"sup": "U", "inf": "L"}.get(nombres.interpretar(Path(malla.ruta).name)["maxilar"])
        if maxilar is None:
            raise SinSet(f"no sé si {Path(malla.ruta).name} es superior o inferior (el nombre no lo dice)")
        motor = Motor(cargar_set(str(base), maxilar=maxilar))
        segundos = time.perf_counter() - t
        with _global:
            _preparados[malla.id] = (motor, base.name)
            while len(_preparados) > MAX_PREPARADOS:
                _preparados.popitem(last=False)
        return motor, base.name, segundos


# los que se pueden mover desde la interfaz, con su rango (los demás se validan solo por tipo)
RANGOS = {"tool_radius": (0.1, 2.0), "brace_thk": (0.1, 2.0), "att_thk": (0.1, 2.0), "cut_depth": (0.0, 3.0),
          "smooth_times": (0, 1000)}


def _validar(p: Parametros) -> None:
    for k, (lo, hi) in RANGOS.items():
        v = getattr(p, k)
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not np.isfinite(v):
            raise ValueError(f"{k} tiene que ser un número")
        if not lo <= v <= hi:
            raise ValueError(f"{k} va de {lo:g} a {hi:g} (vino {v:g})")
    if not isinstance(p.smooth_times, int) and not float(p.smooth_times).is_integer():
        raise ValueError("smooth_times tiene que ser un número entero")
    if not isinstance(p.path_ccw, bool):
        raise ValueError("path_ccw es sí o no")


def parametros_por_defecto() -> dict:
    return Parametros().como_dict()


def _plano(a) -> list[float]:
    return np.round(np.asarray(a, dtype=float), 4).ravel().tolist()


def curva(malla, parametros: dict | None = None) -> dict:
    """La curva automática del modelo con esos parámetros (los de la pantalla de ToothCAM; los que no vienen van
    por defecto): contacto (sobre la encía), cl (donde corta) y vectores (el haz), aplanados [x, y, z, …];
    marcas [[x, y, z, ángulo]]; avisos; set; segundos."""
    p = Parametros.desde_dict(parametros or {})
    _validar(p)
    p.smooth_times = int(p.smooth_times)
    motor, nombre_set, preparar = _motor(malla)
    if max(p.offset_dientes(), p.offset_attachments()) + 1.0 > motor.campo.hasta:
        raise ValueError(f"en la vista previa el radio y los espesores van hasta {motor.campo.hasta - 1:.1f} mm")
    t = time.perf_counter()
    try:
        r = motor.curva(p)
    except CurvaInvalida as e:
        raise ValueError(str(e)) from None
    except RuntimeError as e:          # la línea no cruza la encía
        raise ValueError(str(e)) from None
    return {
        "set": nombre_set,
        "contacto": _plano(r.contacto),
        "cl": _plano(r.curva.puntos),
        "vectores": _plano(r.curva.vectores),
        "marcas": np.round(r.curva.marcas, 4).tolist(),
        "avisos": r.avisos,
        "parametros": p.como_dict(),
        "segundos": {"preparar": round(preparar, 2), "curva": round(time.perf_counter() - t, 2)},
    }


def olvidar(ids=None) -> None:
    """Suelta los modelos preparados (todos, o los de `ids`)."""
    with _global:
        for k in list(_preparados) if ids is None else [i for i in ids if i in _preparados]:
            _preparados.pop(k, None)
