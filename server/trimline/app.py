"""El servidor local: sirve la interfaz y hace el cálculo pesado sobre las mallas.

El navegador se queda con lo liviano (rayo del mouse, arrastre, dibujo). Acá viven las mallas,
la generación de la curva, los keyframes y la exportación.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import threading
import time
from pathlib import Path

import numpy as np
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles

from . import __version__, actualizar, automatica, curva, dialogos, mallas, nombres, proponer, proyecto, snapshot
from .exportar import EXPORTADORES, ORDEN_MAXILARES, exportar

WEB = Path(os.environ.get("TRIMLINE_WEB") or Path(__file__).resolve().parents[2] / "web")

app = FastAPI(title="aligner-trimline", version=__version__)

# El lanzador deja acá el servidor de uvicorn para poder apagarlo desde la interfaz.
estado = {"servidor": None, "ultimo_latido": None}


@app.middleware("http")
async def sin_cache(request: Request, call_next):
    respuesta = await call_next(request)
    if not request.url.path.startswith("/vendor/"):
        respuesta.headers["Cache-Control"] = "no-store"
    return respuesta


def _error(e: Exception) -> HTTPException:
    return HTTPException(status_code=404 if isinstance(e, KeyError) else 422, detail=str(e).strip("'\""))


def _huella_del_codigo() -> str:
    """Una huella del código del servidor (sus .py). La interfaz se sirve fresca del disco, pero
    el servidor sigue con el código con el que arrancó: si cambió, hay que reiniciarlo."""
    h = hashlib.sha1()
    for f in sorted(Path(__file__).parent.rglob("*.py")):
        try:
            h.update(f.read_bytes())
        except OSError:
            pass
    return h.hexdigest()[:12]


_HUELLA = _huella_del_codigo()


@app.get("/api/version")
def version() -> dict:
    # `reiniciar`: el código en el disco ya no es el que está corriendo
    return {"nombre": "aligner-trimline", "version": __version__, "reiniciar": _huella_del_codigo() != _HUELLA}


@app.post("/api/mallas")
async def subir_malla(request: Request, nombre: str) -> dict:
    """Recibe el archivo tal cual (cuerpo crudo) y lo deja cargado e indexado."""
    try:
        malla = mallas.cargar(await request.body(), nombre)
    except Exception as e:  # noqa: BLE001  (un archivo que no es malla no tiene que tirar el server)
        raise HTTPException(status_code=422, detail=f"{nombre}: {e}") from None
    return {**malla.resumen(), "nombre": nombre, "archivo": nombres.interpretar(nombre)}


@app.get("/api/mallas/{ident}/bin")
def malla_binaria(ident: str) -> Response:
    try:
        return Response(mallas.obtener(ident).binario(), media_type="application/octet-stream")
    except KeyError as e:
        raise _error(e) from None


@app.post("/api/mallas/{ident}/proponer")
def proponer_puntos(ident: str) -> dict:
    """Los puntos de control que propone la forma del modelo, y la línea del margen encontrada."""
    try:
        return proponer.proponer(mallas.obtener(ident))
    except KeyError as e:
        raise _error(e) from None
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e)) from None


@app.get("/api/automatica/parametros")
def parametros_automatica() -> dict:
    """Los parámetros de la curva automática con sus valores por defecto (los nombres de la pantalla de ToothCAM)."""
    return automatica.parametros_por_defecto()


@app.post("/api/mallas/{ident}/automatica")
def curva_automatica(ident: str, cuerpo: dict) -> dict:
    """Vista previa de la curva automática del modelo: {parametros: {...}} → contacto, cl, vectores, marcas,
    avisos. Necesita el set tipo 1 (-gum.stl y -tooth.ply) al lado del modelo; si no está, 422 con el motivo."""
    try:
        return automatica.curva(mallas.obtener(ident), cuerpo.get("parametros") or {})
    except KeyError as e:
        raise _error(e) from None
    except (ValueError, TypeError) as e:
        raise HTTPException(status_code=422, detail=str(e)) from None


@app.get("/api/mallas/{ident}/etiquetas")
def etiquetas(ident: str) -> Response:
    """El diente de cada cara (int16: 0.. dientes, -1 encía, -2 attachment, -3 base), en el orden de /bin."""
    try:
        lab = mallas.obtener(ident).etiquetas
    except KeyError as e:
        raise _error(e) from None
    if lab is None:
        raise HTTPException(status_code=404, detail="esa malla no está segmentada")
    return Response(lab.astype("<i2").tobytes(), media_type="application/octet-stream")


def _json_curva(r: dict) -> dict:
    return {
        "num": r["num"],
        "cerrada": r["cerrada"],
        "largo": round(r["largo"], 3),
        "tramos": [{
            "puntos": np.round(t["puntos"], 4).ravel().tolist(),
            "claves": np.round(t["claves"], 4).ravel().tolist(),
            "info": t["info"],
            "manijas": np.round(t["manijas"], 4).ravel().tolist(),
        } for t in r["tramos"]],
        "controladores": [{"id": c["id"], "tipo": c["tipo"], "clave": c["clave"],
                           "pos": np.round(c["pos"], 4).tolist()} for c in r["controladores"]],
        "laser": [{"id": m["id"], "clave": m["clave"], "pos": np.round(m["pos"], 4).tolist()} for m in r.get("laser", [])],
    }


@app.post("/api/resolver")
def resolver(cuerpo: dict) -> dict:
    """Controladores y curva de los movimientos pedidos (o de todos) de un maxilar."""
    maxilar = cuerpo["maxilar"]
    nums = cuerpo.get("nums") or [m["num"] for m in maxilar["movimientos"]]
    try:
        return {"movimientos": {
            num: _json_curva(proyecto.resolver(maxilar, num, n=int(cuerpo.get("n") or 300))) for num in nums
        }}
    except (KeyError, ValueError, StopIteration) as e:
        raise _error(e) from None


@app.post("/api/mallas/carpeta")
def mallas_de_carpeta(cuerpo: dict) -> dict:
    """Carga los modelos de una carpeta (todos, o los de `nombres`). Así se sabe dónde están.

    Con `listar`, solo dice qué modelos hay (sin leerlos): la interfaz los pide de a uno para
    mostrar cuál está leyendo.
    """
    carpeta = Path(str(cuerpo.get("carpeta") or "")).expanduser()
    if not carpeta.is_dir():
        raise HTTPException(status_code=422, detail=f"no existe la carpeta {carpeta}")
    if cuerpo.get("listar"):
        return {"carpeta": str(carpeta), "nombres": [r.name for r in sorted(carpeta.iterdir())
                                                     if r.is_file() and r.suffix.lower() in mallas.EXTENSIONES]}
    nombres_ = set(cuerpo.get("nombres") or [])
    cargadas, errores = [], []
    for ruta in sorted(carpeta.iterdir()):
        if ruta.suffix.lower() not in mallas.EXTENSIONES or (nombres_ and ruta.name not in nombres_):
            continue
        try:
            m = mallas.desde_archivo(ruta)
        except Exception as e:  # noqa: BLE001  (un archivo roto no frena a los demás)
            errores.append(f"{ruta.name}: {e}")
            continue
        cargadas.append({**m.resumen(), "nombre": ruta.name, "archivo": nombres.interpretar(ruta.name)})
    return {"carpeta": str(carpeta), "mallas": cargadas, "errores": errores}


@app.post("/api/mallas/olvidar")
def olvidar_mallas(cuerpo: dict) -> dict:
    """Proyecto nuevo: libera las mallas del anterior (menos las de `conservar`)."""
    conservar = cuerpo.get("conservar") or []
    automatica.olvidar([k for k in list(automatica._preparados) if k not in set(conservar)])
    return {"olvidadas": mallas.olvidar(conservar)}


@app.post("/api/referencia")
async def curva_de_referencia(request: Request, nombre: str) -> dict:
    """Lee un .pts (cuerpo crudo) para mostrarlo encima del modelo: {curvas: [{maxilar, mov, puntos}]}.

    Entiende el .pts con bloques ("sup 06" y sus puntos) y el de una sola curva, que toma el
    maxilar y el movimiento del nombre del archivo (si no los dice, quedan en null).
    """
    texto = (await request.body()).decode("utf-8", errors="replace")
    curvas, actual = [], None
    datos = nombres.interpretar(nombre)
    for linea in texto.splitlines():
        partes = linea.replace(",", " ").split()
        if not partes:
            continue
        try:
            punto = [float(x) for x in partes[:3]]
        except ValueError:
            punto = None
        if punto is None or len(partes) < 3:
            cab = re.match(r"^(sup|inf)\D*(\d+)", linea.strip(), re.IGNORECASE)
            actual = {"maxilar": cab[1].lower(), "mov": cab[2].zfill(2), "puntos": []} if cab else None
            if actual:
                curvas.append(actual)
            continue
        if actual is None:
            actual = {"maxilar": datos["maxilar"], "mov": datos["movimiento"], "puntos": []}
            curvas.append(actual)
        actual["puntos"].extend(punto)
    curvas = [c for c in curvas if len(c["puntos"]) >= 6]
    if not curvas:
        raise HTTPException(status_code=422, detail=f"{nombre}: no tiene puntos x y z")
    return {"curvas": curvas}


@app.post("/api/trabajo/guardar")
def guardar_trabajo(cuerpo: dict) -> Response:
    """El trabajo como un archivo .trimline: sin las mallas, con la ruta de cada modelo."""
    datos, sin_ruta = snapshot.guardar(cuerpo)
    return Response(datos, media_type="application/json", headers={"X-Sin-Ruta": str(len(sin_ruta))})


@app.post("/api/trabajo/abrir")
async def abrir_trabajo(request: Request) -> dict:
    """Recibe un .trimline (cuerpo crudo), carga los modelos que encuentra y devuelve el trabajo."""
    try:
        trabajo, faltan = snapshot.abrir(await request.body())
    except (KeyError, ValueError) as e:
        raise HTTPException(status_code=422, detail=f"no se pudo abrir: {str(e).strip(chr(39))}") from None
    return _abierto(trabajo, faltan)


def _abierto(trabajo: dict, faltan: list[dict]) -> dict:
    return {"trabajo": trabajo, "faltan": faltan,
            "mallas": [mallas.obtener(a["malla"]).resumen() for a in trabajo.get("archivos", [])]}


FILTRO_TRABAJO = ("Trabajo de línea de recorte (*.trimline)", "*.trimline")
# al abrir también el respaldo que se escribe solo (<ID>.trimline.bak, en la carpeta de los modelos)
FILTRO_ABRIR = ("Trabajo de línea de recorte (*.trimline, *.trimline.bak)", "*.trimline;*.trimline.bak")


def _dialogo(fn, *args):
    """Un diálogo nativo; sin diálogo en el sistema, 501 (la interfaz usa los del navegador)."""
    try:
        return fn(*args)
    except (dialogos.SinDialogo, OSError) as e:
        raise HTTPException(status_code=501, detail=str(e)) from None


@app.post("/api/trabajo/guardar-en")
def guardar_trabajo_en(cuerpo: dict) -> dict:
    """Escribe el .trimline en el disco. Sin `ruta`, la pide con el diálogo del sistema.

    Guardarlo desde acá deja saber su carpeta: ahí se buscan los modelos que se arrastraron.
    Con `no_pisar` (el guardado automático de un proyecto nuevo), 409 si ya hay un archivo ahí.
    Con `respaldo` y sin `ruta` (ningún modelo dice su carpeta: se arrastraron), el respaldo va
    a la carpeta de datos del programa, en respaldos/<nombre>.
    """
    if cuerpo.get("respaldo") and not cuerpo.get("ruta"):
        carpeta = (_datos() or Path.home() / ".local" / "share" / "aligner-trimline") / "respaldos"
        carpeta.mkdir(parents=True, exist_ok=True)
        cuerpo = {**cuerpo, "ruta": str(carpeta / Path(cuerpo.get("nombre") or "trabajo.trimline.bak").name)}
    ruta = cuerpo.get("ruta") or _dialogo(dialogos.guardar_archivo, cuerpo.get("inicial"),
                                          cuerpo.get("nombre") or "trabajo.trimline", "Guardar el trabajo", FILTRO_TRABAJO)
    if not ruta:
        return {"ruta": None}
    ruta = Path(ruta).expanduser()
    if cuerpo.get("no_pisar") and ruta.exists():
        raise HTTPException(status_code=409, detail=f"ya hay un {ruta.name} en {ruta.parent}")
    datos, sin_ruta = snapshot.guardar(cuerpo.get("trabajo") or {}, ruta.parent)
    try:
        ruta.write_bytes(datos)
    except OSError as e:
        raise HTTPException(status_code=422, detail=f"no se pudo guardar en {ruta}: {e.strerror or e}") from None
    # la ruta de cada modelo, también la de los arrastrados que se encontraron junto al archivo
    rutas = {}
    for a in (cuerpo.get("trabajo") or {}).get("archivos", []):
        try:
            if mallas.obtener(a["malla"]).ruta:
                rutas[a["malla"]] = mallas.obtener(a["malla"]).ruta
        except KeyError:
            pass
    return {"ruta": str(ruta), "sin_ruta": sin_ruta, "rutas": rutas}


@app.post("/api/trabajo/abrir-de")
def abrir_trabajo_de(cuerpo: dict) -> dict:
    """Abre un .trimline del disco (con el diálogo del sistema si no viene `ruta`).

    Los modelos que no están en su ruta se buscan en la carpeta del .trimline.
    """
    ruta = cuerpo.get("ruta") or _dialogo(dialogos.abrir_archivo, cuerpo.get("inicial"), "Abrir un trabajo", FILTRO_ABRIR)
    if not ruta:
        return {"ruta": None}
    ruta = Path(ruta).expanduser()
    try:
        datos = ruta.read_bytes()
        if cuerpo.get("listar"):
            # qué modelos tiene, sin leerlos (un .trimline viejo, con las mallas adentro: ninguno)
            nombres_ = [] if datos[:2] == b"PK" else [a.get("nombre", "") for a in json.loads(datos.decode("utf-8-sig")).get("archivos", [])]
            return {"ruta": str(ruta), "nombres": nombres_}
        if cuerpo.get("solo") is not None:
            _, faltan = snapshot.abrir(datos, ruta.parent, solo=int(cuerpo["solo"]))
            return {"ruta": str(ruta), "encontrado": not faltan}
        trabajo, faltan = snapshot.abrir(datos, ruta.parent)
    except (KeyError, ValueError, OSError, AttributeError) as e:
        raise HTTPException(status_code=422, detail=f"no se pudo abrir {ruta.name}: {str(e).strip(chr(39))}") from None
    return {"ruta": str(ruta), **_abierto(trabajo, faltan)}


@app.get("/api/exportadores")
def exportadores() -> dict:
    return {"exportadores": [{k: v for k, v in e.items() if k != "fn"} for e in EXPORTADORES.values()]}


@app.post("/api/exportar")
def exportar_trabajo(cuerpo: dict) -> dict:
    """Resuelve todas las curvas de todos los maxilares y las pasa al exportador pedido."""
    n = cuerpo.get("n")
    paso = cuerpo.get("paso")
    if not n and not paso:
        n = 300
    trabajo = {"id": str(cuerpo.get("id") or "caso").strip() or "caso", "maxilares": {}}
    # de dónde salen las curvas: de los puntos (a mano) o las automáticas que ya calculó la pestaña Auto
    automaticas = (cuerpo.get("origen") or "puntos") == "automatica"
    revisar: list[dict] = []
    try:
        for clave in ORDEN_MAXILARES:
            maxilar = (cuerpo.get("maxilares") or {}).get(clave)
            if not maxilar or not maxilar.get("movimientos") or not (automaticas or maxilar.get("controladores")):
                continue
            con_clave = set(proyecto.con_keyframe(maxilar))
            if "datos" not in trabajo:
                m0 = maxilar["movimientos"][0]
                trabajo["datos"] = nombres.interpretar(mallas.obtener(m0["malla"], m0.get("ruta")).nombre)
            def resuelta(mx: dict, m: dict) -> dict:
                r = proyecto.resolver(mx, m["num"], n=int(n) if n else None, paso=float(paso) if paso else None)
                if not r["cerrada"]:
                    raise ValueError(f"{clave} {m['num']}: la curva no está cerrada (faltan vestibulares, linguales o los dos extremos)")
                orden = {c["id"]: c for c in r["controladores"]}
                t = r["tramos"][0]
                malla = mallas.obtener(m["malla"], m.get("ruta"))
                frente = malla.mas_cercano(curva.desde_el_frente(t["puntos"], t["claves"], t["info"]))
                revisar.append({"maxilar": clave, "num": m["num"], "curva": frente, "ruta": malla.ruta})
                return {
                    "num": m["num"], "cerrada": True, "curva": frente, "modelo": malla.nombre,
                    "controladores": [orden[i["id"]] for i in t["info"] if i["clase"] == "cresta"],
                    "tiene_clave": m["num"] in con_clave,
                }
            def automatica(m: dict) -> dict:
                # la línea de contacto que dibujó Auto (cerrada, sobre la encía), apoyada en el modelo y remuestreada
                q = np.asarray((maxilar.get("automatica") or {}).get(m["num"]) or [], dtype=np.float64).reshape(-1, 3)
                malla = mallas.obtener(m["malla"], m.get("ruta"))
                pts = malla.mas_cercano(curva.remuestrear(q, True, n=int(n) if n else None, paso=float(paso) if paso else None))
                revisar.append({"maxilar": clave, "num": m["num"], "curva": pts, "ruta": malla.ruta})
                return {"num": m["num"], "cerrada": True, "curva": pts, "modelo": malla.nombre, "controladores": [], "tiene_clave": False}
            if automaticas:
                faltan = [m["num"] for m in maxilar["movimientos"] if len((maxilar.get("automatica") or {}).get(m["num"]) or []) < 30]
                if faltan:
                    raise ValueError(f"{clave}: falta la curva automática de {', '.join(faltan)} (generalas en Auto)")
                trabajo["maxilares"][clave] = [automatica(m) for m in maxilar["movimientos"]]
            else:
                trabajo["maxilares"][clave] = [resuelta(maxilar, m) for m in maxilar["movimientos"]]
                # las curvas adicionales: cada una sobre la malla de su origen, y van aparte
                for num, ad in sorted((maxilar.get("adicionales") or {}).items()):
                    if not ad.get("controladores"):
                        continue
                    mx = proyecto.adicional(maxilar, num)
                    trabajo.setdefault("adicionales", []).append({**resuelta(mx, mx["movimientos"][0]), "maxilar": clave, "origen": ad.get("origen")})
            # las marcas láser: las dos en cada movimiento, o ninguna (una sola no sirve para marcar)
            puestas = {str(m.get("id")) for m in maxilar.get("laser") or [] if m.get("claves")} & set(proyecto.MARCAS_LASER)
            if len(puestas) == 1:
                falta = (set(proyecto.MARCAS_LASER) - puestas).pop()
                raise ValueError(f"{clave}: falta la marca láser {falta} (hay solo la {puestas.pop()}): poné las dos o borrala")
            if puestas:
                trabajo.setdefault("laser", []).extend(
                    {"maxilar": clave, "num": m["num"],
                     "puntos": [np.concatenate([x["pos"], x["normal"], x["arriba"]]) for x in proyecto.laser(maxilar, m["num"])]}
                    for m in maxilar["movimientos"])
        if not trabajo["maxilares"]:
            raise ValueError("no hay ninguna curva para exportar")
        archivos = exportar(cuerpo.get("formato") or "pts", trabajo, cuerpo.get("opciones"))
    except (KeyError, ValueError, StopIteration) as e:
        raise _error(e) from None
    if cuerpo.get("carpeta"):
        return _escribir(Path(str(cuerpo["carpeta"])).expanduser(), archivos, bool(cuerpo.get("mover") or cuerpo.get("pisar")),
                         [] if cuerpo.get("aun_asi") else avisos_celda(revisar))
    # un archivo con otra codificación que UTF-8 viaja ya en bytes (base64), tal cual va al disco
    for f in archivos:
        if f.get("codificacion"):
            f["datos"] = base64.b64encode(f.pop("texto").encode(f.pop("codificacion"), errors="replace")).decode()
    return {"archivos": archivos}


# Lo que revisa la celda KUKA (kuka-celda, server/curvas.mjs) antes de generar un programa: la curva tiene que estar
# dibujada sobre el STL IMPRESO, el que sale de LargeMeshFab (base en z 0 sobre la chapa, frente de la arcada en +X),
# que está en <caso>\Impresos\ con el mismo nombre. Una curva sobre el modelo original (frente en +Y y 12 mm
# más abajo) la celda la rechaza, y antes de esa regla la pieza le pegó al láser. Acá se avisa al exportar.
CARPETA_IMPRESOS = "Impresos"
Z_MIN_CHAPA = 1.0


def frente_de_arcada(P) -> str | None:
    """+X, -X, +Y o -Y: el lado donde la curva pasa por el medio (los incisivos). None si no se ve una arcada.
    El mismo criterio que analizarCurva de kuka-celda."""
    P = np.asarray(P, float)
    frentes = []
    for a, b, nombre in ((1, 0, "Y"), (0, 1, "X")):
        a0, a1, b0, b1 = P[:, a].min(), P[:, a].max(), P[:, b].min(), P[:, b].max()
        ra, rb, bm = a1 - a0, b1 - b0, (b0 + b1) / 2
        medio = np.abs(P[:, b] - bm) < 0.12 * rb
        bajo, alto = bool(np.any(medio & (P[:, a] < a0 + 0.2 * ra))), bool(np.any(medio & (P[:, a] > a1 - 0.2 * ra)))
        if alto != bajo:
            frentes.append(("+" if alto else "-") + nombre)
    return frentes[0] if len(frentes) == 1 else None


def _cuales(lista: list[dict]) -> str:
    nombres = [f"{c['maxilar']} {c['num']}" for c in lista]
    return ", ".join(nombres[:6]) + (f" y {len(nombres) - 6} más" if len(nombres) > 6 else "")


def avisos_celda(curvas: list[dict]) -> list[str]:
    """Por qué la celda KUKA rechazaría estas curvas (vacío si las aceptaría)."""
    avisos = []
    giradas = [c for c in curvas if frente_de_arcada(c["curva"]) not in (None, "+X")]
    if giradas:
        frentes = sorted({frente_de_arcada(c["curva"]) for c in giradas})
        avisos.append(f"{len(giradas)} curva(s) con el frente de la arcada en {' / '.join(frentes)} ({_cuales(giradas)}): "
                      "la celda KUKA espera el frente en +X, como el STL impreso que sale de LargeMeshFab. "
                      "¿Están dibujadas sobre el modelo original?")
    bajas = [c for c in curvas if float(np.asarray(c["curva"], float)[:, 2].min()) < Z_MIN_CHAPA]
    if bajas:
        zmin = min(float(np.asarray(c["curva"], float)[:, 2].min()) for c in bajas)
        avisos.append(f"{len(bajas)} curva(s) bajan de z {Z_MIN_CHAPA:g} mm (hasta z {zmin:.1f}; {_cuales(bajas)}): "
                      "la celda las rechaza porque quedan por debajo de la chapa. En el STL impreso la base está en z 0.")
    fuera = [c for c in curvas if c.get("ruta") and Path(c["ruta"]).parent.name.lower() != CARPETA_IMPRESOS.lower()]
    if fuera:
        avisos.append(f"Los modelos no están en una carpeta «{CARPETA_IMPRESOS}» ({_cuales(fuera)}): la celda compara "
                      f"cada curva con <caso>\\{CARPETA_IMPRESOS}\\<mismo nombre>.stl, el STL impreso.")
    return avisos


# Al exportar, las curvas que ya hubiera en la carpeta (de este programa o de otro) se mueven a una subcarpeta,
# así quedan solo las nuevas: la app del KUKA toma el primer .pts de 9 letras y el primer .json/.curva que encuentra
# en la carpeta (sin entrar en subcarpetas). Cuentan como curvas: los .pts, los datos del caso (.json, .curva) y las
# curvas de ToothCAM (ID-L05-A.txt; no el -MatA.txt ni los modelos).
REVISION_ANTERIOR = "revision anterior"
_CURVA_TOOTHCAM = re.compile(r"^[A-Za-z]{2}\d{3,5}-[LU]\d{2}-[A-Za-z]\.txt$")


def _curvas_anteriores(carpeta: Path) -> list[str]:
    with os.scandir(carpeta) as it:
        return sorted(e.name for e in it if e.is_file() and (e.name.lower().endswith((".pts", ".json", ".curva"))
                                                             or _CURVA_TOOTHCAM.match(e.name)))


def _carpeta_revision(carpeta: Path) -> Path:
    """revision anterior/<fecha y hora>: una por exportación, así no se mezclan."""
    base = carpeta / REVISION_ANTERIOR / time.strftime("%Y-%m-%d %H-%M-%S")
    destino, n = base, 1
    while destino.exists():
        n += 1
        destino = base.with_name(f"{base.name} ({n})")
    destino.mkdir(parents=True)
    return destino


def _escribir(carpeta: Path, archivos: list[dict], mover: bool, avisos: list[str] = ()) -> dict:
    """Deja los archivos exportados en la carpeta; si no existe y sí la de arriba (<caso>\\Curvas), la crea.
    Si hay avisos para la celda o ya hay curvas, no hace nada y responde 409 con todo junto: el pedido vuelve con
    `aun_asi` (los avisos) y `mover` (las de antes pasan a revision anterior/<fecha y hora>). Si algo falla, la
    carpeta queda como estaba."""
    nueva = not carpeta.exists() and carpeta.parent.is_dir()
    if not nueva and not carpeta.is_dir():
        raise HTTPException(status_code=422, detail=f"no existe la carpeta {carpeta}")
    ya = [] if nueva else _curvas_anteriores(carpeta)
    partes = list(avisos)
    if ya and not mover:
        lista = ", ".join(ya[:8]) + (f" y {len(ya) - 8} más" if len(ya) > 8 else "")
        partes.append(f"En esa carpeta ya hay curvas de antes: {lista}. Se mueven a la subcarpeta «{REVISION_ANTERIOR}» "
                      "(no se borran), así en la carpeta quedan solo las nuevas.")
    if partes:
        raise HTTPException(status_code=409, detail="\n\n".join(partes))
    destino, movidos, escritos = None, [], []
    try:
        if nueva:
            carpeta.mkdir()
        if ya:
            destino = _carpeta_revision(carpeta)
            for nombre in ya:
                os.replace(carpeta / nombre, destino / nombre)
                movidos.append(nombre)
        for f in archivos:
            # bytes tal cual: el texto ya trae sus saltos CRLF
            (carpeta / f["nombre"]).write_bytes(f["texto"].encode(f.get("codificacion") or "utf-8", errors="replace"))
            escritos.append(f["nombre"])
    except OSError as e:
        for nombre in escritos:                                  # dejar la carpeta como estaba
            (carpeta / nombre).unlink(missing_ok=True)
        for nombre in movidos:
            try:
                os.replace(destino / nombre, carpeta / nombre)
            except OSError:
                pass
        if destino is not None:
            try:
                destino.rmdir()
                destino.parent.rmdir()                           # si no quedó otra revisión
            except OSError:
                pass
        if nueva:
            try:
                carpeta.rmdir()
            except OSError:
                pass
        raise HTTPException(status_code=422, detail=f"no se pudo escribir en {carpeta}: {e.strerror or e}") from None
    return {"carpeta": str(carpeta), "archivos": [{"nombre": f["nombre"]} for f in archivos],
            "anteriores": {"carpeta": str(destino), "archivos": movidos} if movidos else None}


@app.post("/api/carpeta/elegir")
def elegir_carpeta(cuerpo: dict) -> dict:
    """Abre el diálogo de carpetas del sistema (en la máquina del servidor, que es esta)."""
    try:
        return {"carpeta": dialogos.elegir_carpeta(cuerpo.get("inicial"), cuerpo.get("titulo") or "Elegí la carpeta")}
    except (dialogos.SinDialogo, OSError) as e:
        raise HTTPException(status_code=422, detail=str(e)) from None


@app.post("/api/carpeta/crear")
def crear_carpeta(cuerpo: dict) -> dict:
    """Crea la carpeta si no existe y sí existe la de arriba: un solo nivel (<caso>\\Curvas), para no inventar
    rutas. {carpeta, creada}."""
    texto = str(cuerpo.get("carpeta") or "").strip()
    if not texto:
        raise HTTPException(status_code=422, detail="falta la carpeta")
    carpeta = Path(texto).expanduser()
    if carpeta.is_dir():
        return {"carpeta": str(carpeta), "creada": False}
    if not carpeta.parent.is_dir():
        raise HTTPException(status_code=422, detail=f"no existe la carpeta {carpeta.parent}")
    try:
        carpeta.mkdir()
    except OSError as e:
        raise HTTPException(status_code=422, detail=f"no se pudo crear {carpeta}: {e.strerror or e}") from None
    return {"carpeta": str(carpeta), "creada": True}


@app.post("/api/latido")
def latido() -> dict:
    estado["ultimo_latido"] = time.monotonic()
    return {"ok": True}


@app.post("/api/cerrar")
def cerrar() -> dict:
    apagar()
    return {"ok": True}


def apagar() -> None:
    servidor = estado["servidor"]
    if servidor is not None:
        servidor.should_exit = True


def vigilar(segundos: float) -> None:
    """Apaga el servidor cuando la interfaz deja de dar señales: no queda un proceso colgado."""
    def bucle():
        while True:
            time.sleep(5)
            ultimo = estado["ultimo_latido"]
            if ultimo is not None and time.monotonic() - ultimo > segundos:
                apagar()
                return
    threading.Thread(target=bucle, daemon=True).start()


def _datos() -> Path | None:
    return Path(os.environ["TRIMLINE_HOME"]) if os.environ.get("TRIMLINE_HOME") else None


@app.get("/api/actualizacion")
def actualizacion(buscar: bool = False) -> dict:
    """Qué versión está puesta, cómo salió el último cambio y, con buscar=true, qué releases hay."""
    return {**actualizar.estado(buscar), "version": __version__, "ultimo": actualizar.ultimo_cambio(_datos())}


@app.post("/api/actualizacion/instalar")
def actualizacion_instalar(cuerpo: dict) -> dict:
    try:
        res = actualizar.instalar(str(cuerpo.get("tag") or ""))
    except Exception as e:  # noqa: BLE001  (red, disco o release mal armado: se le cuenta al usuario)
        raise HTTPException(status_code=422, detail=str(e)) from None
    reiniciar(res["modo"], res["tag"])
    return res


@app.post("/api/actualizacion/revertir")
def actualizacion_revertir() -> dict:
    try:
        res = actualizar.revertir()
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=422, detail=str(e)) from None
    reiniciar(res["modo"], res["tag"])
    return res


def reiniciar(modo: str, tag: str | None) -> None:
    """Lanza el cambio de versión (otro proceso: espera a que este suelte app/, la cambia y abre
    el programa de nuevo) y apaga este proceso un momento después."""
    actualizar.lanzar_cambio(modo, tag, _datos())
    threading.Timer(0.5, apagar).start()
    # si algo traba el cierre ordenado (una conexión que no suelta, un hilo), este proceso igual
    # se termina: si quedara vivo, seguiría atendiendo la versión vieja
    salida = threading.Timer(10, os._exit, [0])
    salida.daemon = True
    salida.start()


@app.get("/")
def raiz() -> RedirectResponse:
    return RedirectResponse("/index.html")


app.mount("/", StaticFiles(directory=WEB), name="web")
