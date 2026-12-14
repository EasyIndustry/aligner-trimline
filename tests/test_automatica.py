"""Curva automática (vista previa del motor de curvas) sobre un set tipo 1 sintético."""
import numpy as np
import pytest
import trimesh
from fastapi.testclient import TestClient

from trimline import automatica
from trimline.app import app

cliente = TestClient(app)


def arcada(separacion: float = 1.0, n_lado: int = 6):
    """Encía (placa, solo la cara de arriba) y dientes (cajas de 5 × 4 × 6 mm) a lo largo de una semielipse.
    Con 1 mm entre dientes la línea de contacto es un solo lazo; con 3 mm se parte."""
    t = np.linspace(-np.pi / 2, np.pi / 2, 4001)
    arco = np.column_stack([22.0 * np.cos(t), 26.0 * np.sin(t)])
    s_arco = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(arco, axis=0), axis=1))])
    medio = s_arco[len(t) // 2]
    dientes = []
    for lado in (-1, 1):
        for i in range(n_lado):
            s = medio + lado * (separacion / 2 + 2.5 + i * (5.0 + separacion))
            k = int(np.clip(np.searchsorted(s_arco, s), 1, len(t) - 1))
            tg = arco[k] - arco[k - 1]
            caja = trimesh.creation.box((5.0, 4.0, 6.0))
            caja.apply_transform(trimesh.transformations.rotation_matrix(np.arctan2(tg[1], tg[0]), [0, 0, 1]))
            caja.apply_translation([np.interp(s, s_arco, arco[:, 0]), np.interp(s, s_arco, arco[:, 1]), 3.0])
            dientes.append(caja)
    placa = trimesh.creation.box((60.0, 70.0, 0.01))
    placa.apply_translation([0.0, 0.0, -0.005])
    v, f = trimesh.remesh.subdivide_to_size(placa.vertices, placa.faces, 0.6)
    encia = trimesh.Trimesh(v, f)
    encia = encia.submesh([np.where(encia.face_normals[:, 2] > 0.9)[0]], append=True)
    return encia, dientes


def set_tipo1(carpeta, base="XX000-L01-A", con_set=True, **kw) -> dict:
    """Escribe el modelo (y si `con_set`, la encía y los dientes) y lo abre como lo hace la interfaz."""
    encia, dientes = arcada(**kw)
    todos = trimesh.util.concatenate(dientes)
    trimesh.util.concatenate([encia, todos]).export(carpeta / f"{base}.stl")
    if con_set:
        encia.export(carpeta / f"{base}-gum.stl")
        todos.export(carpeta / f"{base}-tooth.ply")
    r = cliente.post("/api/mallas/carpeta", json={"carpeta": str(carpeta), "nombres": [f"{base}.stl"]})
    assert r.status_code == 200, r.text
    return r.json()["mallas"][0]


@pytest.fixture(autouse=True)
def _limpio():
    automatica.olvidar()
    yield
    automatica.olvidar()


def test_parametros_por_defecto():
    p = cliente.get("/api/automatica/parametros").json()
    assert p["tool_radius"] == 1.2 and p["cl_number"] == 250


def test_curva_y_cambio_de_parametros(tmp_path):
    m = set_tipo1(tmp_path)
    r = cliente.post(f"/api/mallas/{m['id']}/automatica", json={"parametros": {}})
    assert r.status_code == 200, r.text
    a = r.json()
    cl = np.array(a["cl"]).reshape(-1, 3)
    assert cl.shape == (250, 3) and len(a["vectores"]) == 750 and len(a["marcas"]) == 2
    assert a["set"] == "XX000-L01-A" and a["segundos"]["preparar"] > 0
    # el contacto queda sobre la encía (z = 0) y por fuera de los dientes
    contacto = np.array(a["contacto"]).reshape(-1, 3)
    assert np.abs(contacto[:, 2]).max() < 0.05
    # la segunda vez ya está preparado, y con otro radio la línea se aleja de los dientes
    b = cliente.post(f"/api/mallas/{m['id']}/automatica", json={"parametros": {"tool_radius": 2.0}}).json()
    assert b["segundos"]["preparar"] == 0
    r_a = np.linalg.norm(np.array(a["contacto"]).reshape(-1, 3)[:, :2], axis=1)
    r_b = np.linalg.norm(np.array(b["contacto"]).reshape(-1, 3)[:, :2], axis=1)
    assert r_b.max() > r_a.max() + 0.5


def test_errores_claros(tmp_path):
    sin = set_tipo1(tmp_path, con_set=False)
    r = cliente.post(f"/api/mallas/{sin['id']}/automatica", json={})
    assert r.status_code == 422 and "-gum.stl" in r.json()["detail"]

    r = cliente.post(f"/api/mallas/{sin['id']}/automatica", json={"parametros": {"radio_raro": 1}})
    assert r.status_code == 422

    r = cliente.post("/api/mallas/0000000000000000/automatica", json={})
    assert r.status_code == 404

    otra = tmp_path / "partida"
    otra.mkdir()
    partida = set_tipo1(otra, base="XX001-L01-A", separacion=3.0)
    r = cliente.post(f"/api/mallas/{partida['id']}/automatica", json={})
    assert r.status_code == 422 and "se parte" in r.json()["detail"]


def _area(pts) -> float:
    xy = np.asarray(pts).reshape(-1, 3)[:, :2]
    return 0.5 * float(np.sum(xy[:, 0] * np.roll(xy[:, 1], -1) - np.roll(xy[:, 0], -1) * xy[:, 1]))


def test_extremos_del_panel(tmp_path):
    """Lo que deja poner la pestaña Auto: siempre 200 o un 422 con el motivo, nunca un 500."""
    m = set_tipo1(tmp_path)
    url = f"/api/mallas/{m['id']}/automatica"
    base = cliente.post(url, json={}).json()
    for params in ({"smooth_times": 0}, {"smooth_times": 500}, {"cut_depth": 0}, {"cut_depth": 3},
                   {"tool_radius": 0.1, "brace_thk": 0.1}, {"tool_radius": 2.0, "brace_thk": 2.0}, {"path_ccw": False}):
        r = cliente.post(url, json={"parametros": params})
        assert r.status_code in (200, 422), (params, r.status_code, r.text)
        if r.status_code == 422:
            assert r.json()["detail"], params
        elif params == {"path_ccw": False}:
            assert np.sign(_area(r.json()["cl"])) == -np.sign(_area(base["cl"]))
    for params in ({"tool_radius": "abc"}, {"tool_radius": -1}, {"smooth_times": 2.5}, {"cut_depth": 9},
                   {"path_ccw": "no"}, {"tool_radius": 2.5}):
        r = cliente.post(url, json={"parametros": params})
        assert r.status_code == 422 and r.json()["detail"], (params, r.status_code, r.text)


def test_un_modelo_por_vez(tmp_path, monkeypatch):
    """Dos modelos pedidos a la vez se preparan de a uno."""
    import threading
    activos, maximo = [0], [0]
    original = automatica.Motor

    class Contado(original):
        def __init__(self, *a, **kw):
            activos[0] += 1
            maximo[0] = max(maximo[0], activos[0])
            try:
                super().__init__(*a, **kw)
            finally:
                activos[0] -= 1

    monkeypatch.setattr(automatica, "Motor", Contado)
    a = set_tipo1(tmp_path, base="XX000-L01-A")
    b = set_tipo1(tmp_path, base="XX000-L02-A", n_lado=5)
    res = {}
    hilos = [threading.Thread(target=lambda k=k: res.__setitem__(k, cliente.post(f"/api/mallas/{k}/automatica", json={})))
             for k in (a["id"], b["id"])]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join()
    assert all(r.status_code == 200 for r in res.values()) and maximo[0] == 1


def test_registro_por_curva(tmp_path, caplog):
    """Cada curva deja una línea en el registro: qué modelo (sin carpeta), cómo salió, tiempos y parámetros."""
    import logging
    m = set_tipo1(tmp_path)
    otra = tmp_path / "sin"
    otra.mkdir()
    sin = set_tipo1(otra, base="XX002-L01-A", con_set=False, n_lado=5)   # otro modelo (mismo contenido = misma malla)
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        assert cliente.post(f"/api/mallas/{m['id']}/automatica", json={}).status_code == 200
        assert cliente.post(f"/api/mallas/{sin['id']}/automatica", json={}).status_code == 422
    lineas = [r.getMessage() for r in caplog.records if "curva automática" in r.getMessage()]
    assert any("XX000-L01-A: ok, leer" in l and "preparar" in l and "tool_radius=1.2" in l for l in lineas), lineas
    assert any("XX002-L01-A: no salió" in l and "-gum.stl" in l for l in lineas), lineas
    assert not any(str(tmp_path) in l for l in lineas)


def test_registro_sin_nombres_de_pacientes():
    from types import SimpleNamespace
    m = SimpleNamespace(id="x", nombre="0044 Perez Juan 1.0 sup 01.stl", ruta="/casos/0044 Perez Juan/0044 Perez Juan 1.0 sup 01.stl")
    assert automatica._cual(m) == "0044 sup 01"
    assert automatica._cual(SimpleNamespace(id="x", nombre="BW000-U01-A.stl", ruta="/casos/BW000 Perez/BW000-U01-A.stl")) == "BW000-U01-A"
