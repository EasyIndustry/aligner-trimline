"""El estado de un trabajo y cómo se resuelve en cada movimiento.

Un maxilar es:

    {
      "movimientos": [{"num": "00", "malla": "<id>"}, ...],   # los elegidos, en orden
      "offset": 0.0, "amplitud": 0.0, "ancho": 0.4,           # valen para todo el tratamiento
      "lingual": {"offset": 0.0, "amplitud": 0.0, "ancho": 0.4},  # opcional: el lado lingual distinto
                                                              # (entonces los de arriba son los vestibulares)
      "controladores": [
        {"id": "c1", "tipo": "v", "claves": {"00": [x, y, z], "08": [x, y, z]},
         "manijas": {"a": [dx, dy, dz], "b": [dx, dy, dz]},    # opcional: su festón puesto a mano
         "offset": true, "festoneado": true},                  # opcional: si lo mueven los deslizadores
      ],
      "inversas": {"c1|c2": [dx, dy, dz]},                     # opcional: crestas inversas corridas a mano
      "sinAjuste": {"05": {"offset": false, "festoneado": false}},  # opcional: movimientos que no
                                                              # llevan offset o festoneado (corte seco)
      "adicionales": {"X18": {"origen": "18", "offset": ..., "amplitud": ..., "ancho": ...,
                              "controladores": [...], "inversas": {...}}},  # opcional, ver abajo
      "laser": [{"id": "1", "claves": {"00": [x, y, z]}}, {"id": "2", ...}],  # opcional: las marcas
                                                              # láser (punto 1 y 2), ver abajo
    }

Las MARCAS LÁSER son dos puntos sueltos (1 y 2, por lo general uno sobre cada primer molar) que no
forman parte de la curva: tienen keyframes como los controladores y en cada movimiento se apoyan
sobre su malla. Se exportan aparte, en `<ID> LASER.pts`.

Una curva ADICIONAL es una curva de más, sobre la malla de un movimiento (`origen`), que se
ajusta por su cuenta: tiene sus propios controladores (con keyframe en su número, `X18`) y sus
propios deslizadores. Arranca como copia de ese movimiento y se exporta en un archivo aparte.

`claves` son los KEYFRAMES del controlador: posiciones absolutas en los movimientos donde el
usuario lo puso o lo movió. Entre dos keyframes la posición avanza de a poco, movimiento a
movimiento; antes del primero y después del último se queda quieta. Corregir un keyframe no
toca a los demás: solo cambia la transición.
"""
from __future__ import annotations

import numpy as np

from . import curva, mallas


def posicion(controlador: dict, nums: list[str], num: str) -> np.ndarray | None:
    """Dónde está un controlador en el movimiento `num`, interpolando sus keyframes."""
    i = nums.index(num)
    claves = sorted((nums.index(k), np.asarray(p, dtype=np.float64))
                    for k, p in controlador.get("claves", {}).items() if k in nums)
    if not claves:
        return None
    if i <= claves[0][0]:
        return claves[0][1]
    if i >= claves[-1][0]:
        return claves[-1][1]
    for (ia, pa), (ib, pb) in zip(claves, claves[1:]):
        if ia <= i <= ib:
            return pa + (pb - pa) * ((i - ia) / (ib - ia))
    return claves[-1][1]


def resolver(maxilar: dict, num: str, n: int | None = 500, paso: float | None = None) -> dict:
    """Controladores y curva de un movimiento, apoyados sobre la malla de ESE movimiento."""
    movs = maxilar["movimientos"]
    nums = [m["num"] for m in movs]
    mov = next(m for m in movs if m["num"] == num)
    malla = mallas.obtener(mov["malla"], mov.get("ruta"))
    # en este movimiento, ¿va sin offset o sin festoneado? Es como si ningún controlador los
    # siguiera: los puntos y los deslizadores no cambian, y los demás movimientos tampoco.
    # Sin festoneado tampoco va el festón hecho a mano (crestas inversas corridas y manijas):
    # muchas veces es todo el festón, con el deslizador en cero, y si no el corte no sale seco
    sin = (maxilar.get("sinAjuste") or {}).get(num) or {}
    sin_feston = sin.get("festoneado", True) is False
    ctrl = []
    for c in maxilar.get("controladores", []):
        p = posicion(c, nums, num)
        if p is None:
            continue
        ctrl.append({"id": c["id"], "tipo": c["tipo"], "pos": p, "clave": num in c.get("claves", {}),
                     "manijas": None if sin_feston else c.get("manijas"),
                     "offset": c.get("offset", True) and sin.get("offset", True) is not False,
                     "festoneado": c.get("festoneado", True) and not sin_feston})
    if ctrl:
        sobre = malla.mas_cercano(np.array([c["pos"] for c in ctrl]))
        for c, p in zip(ctrl, sobre):
            c["pos"] = p
    res = curva.generar(malla, ctrl, float(maxilar.get("offset", 0.0)), float(maxilar.get("amplitud", 0.0)), n=n, paso=paso,
                        ancho=float(maxilar.get("ancho", curva.ANCHO)), inversas=None if sin_feston else maxilar.get("inversas"),
                        lingual=maxilar.get("lingual"))
    res["controladores"] = ctrl
    res["laser"] = laser(maxilar, num, malla)
    res["num"] = num
    return res


MARCAS_LASER = ("1", "2")


def laser(maxilar: dict, num: str, malla=None) -> list[dict]:
    """Las marcas láser en el movimiento `num`, en orden (1, 2): interpoladas entre sus keyframes y apoyadas
    sobre la malla de ese movimiento. [{id, pos, clave}]; las que no están puestas no aparecen."""
    nums = [m["num"] for m in maxilar["movimientos"]]
    marcas = []
    for m in sorted(maxilar.get("laser") or [], key=lambda m: str(m.get("id"))):
        if str(m.get("id")) not in MARCAS_LASER:
            continue
        p = posicion(m, nums, num)
        if p is not None:
            marcas.append({"id": str(m["id"]), "pos": p, "clave": num in (m.get("claves") or {})})
    if marcas:
        if malla is None:
            mov = next(m for m in maxilar["movimientos"] if m["num"] == num)
            malla = mallas.obtener(mov["malla"], mov.get("ruta"))
        for m, p in zip(marcas, malla.mas_cercano(np.array([m["pos"] for m in marcas]))):
            m["pos"] = p
        for m, n in zip(marcas, malla.normal_en(np.array([m["pos"] for m in marcas]))):
            m["normal"] = n
            m["arriba"] = arriba_del_logo(malla.arriba)
    return marcas


def arriba_del_logo(vertical: np.ndarray) -> np.ndarray:
    """Hacia dónde mira el «arriba» del logo: el frente de la arcada (+X en el STL impreso) puesto horizontal, en el
    plano perpendicular a la vertical del modelo (la base hacia los dientes). El logo se proyecta en vertical, como lo
    marca el láser de fibra con la pieza dientes arriba, y así lo muestra la vista previa (visor.logo)."""
    n = np.asarray(vertical, dtype=np.float64)
    for eje in (np.array([1.0, 0.0, 0.0]), np.array([0.0, 0.0, 1.0])):
        u = eje - n * float(eje @ n)
        if np.linalg.norm(u) > 0.2:
            return u / np.linalg.norm(u)
    return np.array([0.0, 1.0, 0.0])


def adicional(maxilar: dict, num: str) -> dict:
    """La curva adicional `num` como un maxilar de un solo movimiento (sobre la malla de su origen)."""
    ad = (maxilar.get("adicionales") or {})[num]
    mov = next((m for m in maxilar["movimientos"] if m["num"] == ad.get("origen")), None)
    if mov is None:
        raise ValueError(f"{num}: el movimiento {ad.get('origen')}, del que es copia, no está elegido")
    return {**ad, "movimientos": [{"num": num, "malla": mov["malla"], "ruta": mov.get("ruta")}]}


def con_keyframe(maxilar: dict) -> list[str]:
    """Los movimientos (elegidos) donde algún controlador tiene keyframe."""
    nums = [m["num"] for m in maxilar["movimientos"]]
    usados = {k for c in maxilar.get("controladores", []) for k in c.get("claves", {})}
    return [n for n in nums if n in usados]
