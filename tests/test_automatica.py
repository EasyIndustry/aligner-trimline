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
