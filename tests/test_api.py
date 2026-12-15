import hashlib
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from conftest import anillo
from trimline.app import app

cliente = TestClient(app)


def desde_impresos(m: dict, carpeta: Path) -> None:
    """Como si el modelo se hubiera leído de <caso>/Impresos (el STL impreso): así la exportación no avisa por eso.
    Hace falta porque la malla se guarda por contenido y el mismo STL de prueba se lee de otras carpetas en otros tests."""
    from trimline import mallas
    mallas.obtener(m["id"]).ruta = str(carpeta / "Impresos" / m.get("nombre", "modelo.stl"))
RAIZ = Path(__file__).resolve().parents[1]


def test_flujo_completo(domo_stl):
    assert cliente.get("/api/version").json()["nombre"] == "aligner-trimline"
    r = cliente.post("/api/mallas", params={"nombre": "0044 Caso Prueba 1.0 sup 01.stl"}, content=domo_stl)
    assert r.status_code == 200
    m = r.json()
    assert m["archivo"]["maxilar"] == "sup" and m["archivo"]["movimiento"] == "01"

    b = cliente.get(f"/api/mallas/{m['id']}/bin").content
    nv, nf = np.frombuffer(b[:8], dtype="<u4")
    assert (nv, nf) == (m["vertices"], m["caras"])
    assert np.frombuffer(b, dtype="<u4", offset=8 + int(nv) * 12).max() == nv - 1

    maxilar = {"movimientos": [{"num": "01", "malla": m["id"]}, {"num": "02", "malla": m["id"]}],
               "offset": 0.5, "amplitud": 1.0, "controladores": anillo(num="01")}
    res = cliente.post("/api/resolver", json={"maxilar": maxilar, "n": 120}).json()["movimientos"]
    assert set(res) == {"01", "02"} and res["01"]["cerrada"]
    assert len(res["01"]["tramos"][0]["puntos"]) == 360
    assert all(c["clave"] for c in res["01"]["controladores"]) and not any(c["clave"] for c in res["02"]["controladores"])

    exp = cliente.post("/api/exportar", json={"id": "0044", "formato": "pts", "n": 500, "maxilares": {"sup": maxilar}}).json()["archivos"]
    assert [f["nombre"] for f in exp] == ["0044.pts", "0044 PC.pts", "0044.curva"]
    assert exp[0]["texto"].count("\r\n") == 2 * 501
    assert exp[1]["texto"].startswith("sup 01\r\n") and "sup 02" in exp[1]["texto"]       # el primero y el último
    # el .json viaja en bytes Latin-1, con los datos del nombre del STL
    import base64, json
    assert json.loads(base64.b64decode(exp[2]["datos"]).decode("latin-1")) == {
        "referencia": "", "id": "0044", "nombre": "Caso Prueba 1.0", "etapa": ""}


def test_errores_claros(domo_stl):
    assert cliente.post("/api/mallas", params={"nombre": "roto.stl"}, content=b"esto no es una malla").status_code == 422
    assert cliente.get("/api/mallas/noexiste/bin").status_code == 404
    m = cliente.post("/api/mallas", params={"nombre": "a.stl"}, content=domo_stl).json()
    abierta = {"movimientos": [{"num": "00", "malla": m["id"]}], "controladores": [c for c in anillo() if c["tipo"] != "e"]}
    r = cliente.post("/api/exportar", json={"id": "x", "maxilares": {"sup": abierta}})
    assert r.status_code == 422 and "no está cerrada" in r.json()["detail"]
    assert cliente.post("/api/exportar", json={"id": "x", "maxilares": {}}).status_code == 422


def test_interfaz_y_actualizador():
    assert "Línea de recorte" in cliente.get("/index.html").text
    a = cliente.get("/api/actualizacion").json()
    assert a["instalada"] is False                      # un checkout se actualiza con git
    assert cliente.post("/api/actualizacion/instalar", json={"tag": "v9.9.9"}).status_code == 422


def test_los_motores_vendorizados_no_se_editaron():
    for motor in ("threejs-render-engine", "threejs-cad-sdk", "threejs-material-engine"):
        carpeta = RAIZ / "web" / "vendor" / motor
        version = (carpeta / "VERSION").read_text().split()
        assert len(version) == 3 and len(version[2]) == 40
        lineas = (carpeta / "MANIFEST").read_text().splitlines()
        assert lineas
        for linea in lineas:
            sha, ruta = linea.split(maxsplit=1)
            assert hashlib.sha256((carpeta / ruta.strip()).read_bytes()).hexdigest() == sha, f"{motor}/{ruta} fue modificado"


def test_guardar_y_abrir_curva(domo_stl, tmp_path):
    from trimline import mallas
    (tmp_path / "0044 Caso Prueba 1.0 sup 01.stl").write_bytes(domo_stl)
    (tmp_path / "notas.txt").write_text("no es un modelo")
    c = cliente.post("/api/mallas/carpeta", json={"carpeta": str(tmp_path)}).json()
    assert [m["nombre"] for m in c["mallas"]] == ["0044 Caso Prueba 1.0 sup 01.stl"] and not c["errores"]
    m = c["mallas"][0]
    assert m["archivo"]["maxilar"] == "sup" and m["ruta"].endswith("sup 01.stl")
    trabajo = {"id": "0044", "archivos": [{"malla": m["id"], "nombre": m["nombre"], "maxilar": "sup", "mov": "01", "usar": True}],
               "maxilares": {"sup": {"offset": 0.5, "controladores": anillo(num="01"), "inversas": {"v1|v2": [0, 0, 1]}}}}
    r = cliente.post("/api/trabajo/guardar", json=trabajo)
    assert r.status_code == 200 and r.headers["X-Sin-Ruta"] == "0"
    assert len(r.content) < 5000                      # sin mallas adentro: solo la ruta
    assert r.json()["archivos"][0]["ruta"] == m["ruta"]
    antes = mallas.obtener(m["id"])
    mallas.descartar(m["id"])                         # como si el programa se hubiera cerrado
    a = cliente.post("/api/trabajo/abrir", content=r.content).json()
    assert a["trabajo"]["maxilares"]["sup"]["inversas"] == {"v1|v2": [0, 0, 1]}
    assert a["mallas"][0]["id"] == m["id"] and not a["faltan"]
    despues = mallas.obtener(m["id"])
    assert np.array_equal(antes.v, despues.v) and np.array_equal(antes.f, despues.f)

    mallas.descartar(m["id"])                         # y si el STL ya no está, avisa cuál falta
    (tmp_path / m["nombre"]).unlink()
    a = cliente.post("/api/trabajo/abrir", content=r.content).json()
    assert a["trabajo"]["archivos"] == [] and a["faltan"][0]["nombre"] == m["nombre"]
    assert cliente.post("/api/trabajo/abrir", content=b"cualquier cosa").status_code == 422


def test_guardar_sin_ruta_y_abrir_los_viejos(domo_stl):
    import io
    import json
    import zipfile
    from trimline import mallas
    m = cliente.post("/api/mallas", params={"nombre": "0045 Otro Caso 1.0 inf 00.stl"}, content=domo_stl).json()
    mallas.obtener(m["id"]).ruta = None               # como si se hubiera arrastrado al navegador
    r = cliente.post("/api/trabajo/guardar", json={"id": "0045", "archivos": [{"malla": m["id"], "nombre": "x.stl"}]})
    assert r.headers["X-Sin-Ruta"] == "1" and "ruta" not in r.json()["archivos"][0]
    # los .trimline de la versión 2 traían las mallas en un zip
    viejo = mallas.obtener(m["id"])
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("trabajo.json", json.dumps({"formato": "aligner-trimline", "version": 2, "archivos": [{"malla": m["id"], "nombre": "x.stl"}]}))
        z.writestr("mallas.json", json.dumps({m["id"]: {"nombre": "x.stl", "arriba": list(viejo.arriba), "base": viejo.base}}))
        z.writestr(f"mallas/{m['id']}.bin", viejo.binario())
    mallas.descartar(m["id"])
    a = cliente.post("/api/trabajo/abrir", content=buf.getvalue()).json()
    assert a["mallas"][0]["id"] == m["id"] and a["faltan"] == []


def test_exportar_a_una_carpeta(domo_stl, tmp_path):
    m = cliente.post("/api/mallas", params={"nombre": "BN595 Caso Prueba 2.0 BIS Sup 01 CNC3.stl"}, content=domo_stl).json()
    desde_impresos(m, tmp_path)
    maxilar = {"movimientos": [{"num": "01", "malla": m["id"]}], "controladores": anillo(num="01")}
    pedido = {"id": "BN595", "maxilares": {"sup": maxilar}, "carpeta": str(tmp_path)}
    r = cliente.post("/api/exportar", json=pedido)
    assert r.status_code == 200, r.text
    assert sorted(p.name for p in tmp_path.iterdir()) == ["BN595 PC.pts", "BN595.curva", "BN595.pts"]
    assert (tmp_path / "BN595.pts").read_bytes().startswith(b"sup 01\r\n")
    assert (tmp_path / "BN595.curva").read_bytes().decode("latin-1").startswith('{"referencia": ')
    # una segunda vez, con curvas de antes (de este programa o de otro), pregunta; y con permiso las mueve a
    # revision anterior/<fecha y hora>: en la carpeta quedan solo las nuevas
    (tmp_path / "BN595.pts").write_text("viejo")
    for otro in ("BN595 Apellido Nombre Sup 01 CNC3.pts", "BN595.json", "BN595-U01-A.txt"):
        (tmp_path / otro).write_text("de otro programa")
    for queda in ("BN595-U01-A-MatA.txt", "BN595-U01-A.stl", "BN595.trimline", "notas.txt"):
        (tmp_path / queda).write_text("no es una curva")
    r = cliente.post("/api/exportar", json=pedido)
    assert r.status_code == 409 and "BN595.pts" in r.json()["detail"] and "BN595.json" in r.json()["detail"]
    assert (tmp_path / "BN595.pts").read_text() == "viejo"
    r = cliente.post("/api/exportar", json={**pedido, "mover": True})
    assert r.status_code == 200, r.text
    rev = Path(r.json()["anteriores"]["carpeta"])
    assert rev.parent == tmp_path / "revision anterior"
    assert sorted(p.name for p in rev.iterdir()) == sorted(r.json()["anteriores"]["archivos"]) == [
        "BN595 Apellido Nombre Sup 01 CNC3.pts", "BN595 PC.pts", "BN595-U01-A.txt", "BN595.curva", "BN595.json", "BN595.pts"]
    assert (rev / "BN595.pts").read_text() == "viejo"
    assert sorted(p.name for p in tmp_path.iterdir() if p.is_file()) == [
        "BN595 PC.pts", "BN595-U01-A-MatA.txt", "BN595-U01-A.stl", "BN595.curva", "BN595.pts", "BN595.trimline", "notas.txt"]
    # otra vez: otra revisión aparte (pisar, el nombre de antes, también vale)
    r2 = cliente.post("/api/exportar", json={**pedido, "pisar": True}).json()
    assert Path(r2["anteriores"]["carpeta"]) != rev and len(list((tmp_path / "revision anterior").iterdir())) == 2
    # una carpeta que no existe se crea si existe la de arriba (<caso>/Curvas); dos niveles nuevos, no
    assert cliente.post("/api/exportar", json={**pedido, "carpeta": str(tmp_path / "no-existe" / "tampoco")}).status_code == 422
    assert not (tmp_path / "no-existe").exists()


def test_modelos_arrastrados_se_encuentran_junto_al_trimline(domo_stl, tmp_path):
    from trimline import mallas
    nombre = "0046 Caso Prueba 1.0 sup 03.stl"
    m = cliente.post("/api/mallas", params={"nombre": nombre}, content=domo_stl).json()
    mallas.obtener(m["id"]).ruta = None               # arrastrado: el navegador no da la ruta
    (tmp_path / nombre).write_bytes(domo_stl)          # pero el STL está en la carpeta del trabajo
    trabajo = {"id": "0046", "archivos": [{"malla": m["id"], "nombre": nombre, "maxilar": "sup", "mov": "03", "usar": True}],
               "maxilares": {"sup": {"controladores": anillo(num="03")}}}
    destino = tmp_path / "0046.trimline"
    r = cliente.post("/api/trabajo/guardar-en", json={"trabajo": trabajo, "ruta": str(destino)}).json()
    assert r["ruta"] == str(destino) and r["sin_ruta"] == []
    assert r["rutas"] == {m["id"]: str((tmp_path / nombre).resolve())}
    import json
    assert json.loads(destino.read_text())["archivos"][0]["ruta"] == str((tmp_path / nombre).resolve())

    # un .trimline sin rutas (guardado desde el navegador) también encuentra los STL de su carpeta
    sin = json.loads(destino.read_text())
    del sin["archivos"][0]["ruta"]
    destino.write_text(json.dumps(sin))
    mallas.descartar(m["id"])
    a = cliente.post("/api/trabajo/abrir-de", json={"ruta": str(destino)}).json()
    assert a["faltan"] == [] and a["mallas"][0]["id"] == m["id"] and a["mallas"][0]["ruta"].endswith(nombre)

    # de a uno: la lista, cada modelo, y al final todo junto
    mallas.descartar(m["id"])
    assert cliente.post("/api/trabajo/abrir-de", json={"ruta": str(destino), "listar": True}).json()["nombres"] == [nombre]
    assert cliente.post("/api/trabajo/abrir-de", json={"ruta": str(destino), "solo": 0}).json()["encontrado"]
    assert mallas.obtener(m["id"])
    assert cliente.post("/api/trabajo/abrir-de", json={"ruta": str(destino)}).json()["faltan"] == []


def test_curva_de_referencia():
    suelta = "0 20.9 -9.5\r\n0.83 20.88 -9.62\r\n1.6 20.85 -9.3\r\n"
    r = cliente.post("/api/referencia", params={"nombre": "BY179_inf_00.pts"}, content=suelta).json()
    assert r["curvas"] == [{"maxilar": "inf", "mov": "00", "puntos": [0, 20.9, -9.5, 0.83, 20.88, -9.62, 1.6, 20.85, -9.3]}]
    bloques = "inf 00\r\n1 2 3\r\n4 5 6\r\nsup 07\r\n7 8 9\r\n1 1 1\r\n"
    r = cliente.post("/api/referencia", params={"nombre": "X.pts"}, content=bloques).json()
    assert [(c["maxilar"], c["mov"], len(c["puntos"])) for c in r["curvas"]] == [("inf", "00", 6), ("sup", "07", 6)]
    r = cliente.post("/api/referencia", params={"nombre": "cualquiera.pts"}, content=suelta).json()
    assert r["curvas"][0]["maxilar"] is None                 # sin nombre que lo diga: el que se mira
    assert cliente.post("/api/referencia", params={"nombre": "x.pts"}, content="hola").status_code == 422


def test_proyecto_nuevo_no_pisa_y_suelta_las_mallas(domo_stl, tmp_path):
    from trimline import mallas
    m = cliente.post("/api/mallas", params={"nombre": "0047 Caso Prueba 1.0 sup 00.stl"}, content=domo_stl).json()
    otra = cliente.post("/api/mallas", params={"nombre": "x.stl"}, content=b"otra" + domo_stl[4:]).json()  # otro encabezado: otra malla
    trabajo = {"id": "0047", "archivos": [{"malla": m["id"], "nombre": "0047 Caso Prueba 1.0 sup 00.stl", "maxilar": "sup", "mov": "00", "usar": True}]}
    destino = tmp_path / "0047.trimline"
    assert cliente.post("/api/trabajo/guardar-en", json={"trabajo": trabajo, "ruta": str(destino), "no_pisar": True}).status_code == 200
    antes = destino.read_bytes()
    r = cliente.post("/api/trabajo/guardar-en", json={"trabajo": {**trabajo, "id": "otro"}, "ruta": str(destino), "no_pisar": True})
    assert r.status_code == 409 and destino.read_bytes() == antes
    # Guardar (sin no_pisar) sí reescribe
    assert cliente.post("/api/trabajo/guardar-en", json={"trabajo": trabajo, "ruta": str(destino)}).status_code == 200

    assert cliente.post("/api/mallas/olvidar", json={"conservar": [m["id"]]}).json()["olvidadas"] >= 1
    assert mallas.obtener(m["id"]) and cliente.get(f"/api/mallas/{otra['id']}/bin").status_code == 404


def test_listar_los_modelos_de_una_carpeta(domo_stl, tmp_path):
    (tmp_path / "b.stl").write_bytes(domo_stl)
    (tmp_path / "a.STL").write_bytes(domo_stl)
    (tmp_path / "notas.txt").write_text("x")
    r = cliente.post("/api/mallas/carpeta", json={"carpeta": str(tmp_path), "listar": True}).json()
    assert r["nombres"] == ["a.STL", "b.stl"]
    uno = cliente.post("/api/mallas/carpeta", json={"carpeta": str(tmp_path), "nombres": ["b.stl"]}).json()
    assert [m["nombre"] for m in uno["mallas"]] == ["b.stl"] and uno["mallas"][0]["ruta"] == str((tmp_path / "b.stl").resolve())


def test_respaldo_sin_carpeta_va_a_los_datos(domo_stl, tmp_path, monkeypatch):
    monkeypatch.setenv("TRIMLINE_HOME", str(tmp_path))
    m = cliente.post("/api/mallas", params={"nombre": "0048 Caso Prueba 1.0 sup 00.stl"}, content=domo_stl).json()
    trabajo = {"id": "0048", "archivos": [{"malla": m["id"], "nombre": "0048 Caso Prueba 1.0 sup 00.stl", "maxilar": "sup", "mov": "00", "usar": True}]}
    r = cliente.post("/api/trabajo/guardar-en", json={"trabajo": trabajo, "respaldo": True, "nombre": "../0048.trimline.bak"}).json()
    assert r["ruta"] == str(tmp_path / "respaldos" / "0048.trimline.bak") and Path(r["ruta"]).is_file()


def test_avisa_si_el_codigo_cambio(monkeypatch):
    from trimline import app as modulo
    assert cliente.get("/api/version").json()["reiniciar"] is False
    monkeypatch.setattr(modulo, "_HUELLA", "otra")
    assert cliente.get("/api/version").json()["reiniciar"] is True


def test_curva_adicional_sale_aparte(domo_stl, tmp_path):
    m = cliente.post("/api/mallas", params={"nombre": "BN596 Caso Prueba 2.0 BIS Sup 01 CNC3.stl"}, content=domo_stl).json()
    desde_impresos(m, tmp_path)
    copia = [{**c, "claves": {"X01": c["claves"]["01"]}} for c in anillo(num="01")]
    maxilar = {"movimientos": [{"num": "01", "malla": m["id"]}], "controladores": anillo(num="01"),
               "adicionales": {"X01": {"origen": "01", "offset": 1.0, "amplitud": 0.0, "controladores": copia}}}
    r = cliente.post("/api/exportar", json={"id": "BN596", "maxilares": {"sup": maxilar}, "carpeta": str(tmp_path)})
    assert r.status_code == 200, r.text
    assert sorted(p.name for p in tmp_path.iterdir()) == ["BN596 PC.pts", "BN596 sup X01.pts", "BN596.curva", "BN596.pts"]
    # la adicional va solo en su archivo: ni en el .pts ni en el PC
    assert b"X01" not in (tmp_path / "BN596.pts").read_bytes() and b"X01" not in (tmp_path / "BN596 PC.pts").read_bytes()
    extra = (tmp_path / "BN596 sup X01.pts").read_bytes()
    assert extra.startswith(b"sup X01\r\n") and extra.count(b"\r\n") == 301
    # con su offset es otra curva que la del 01
    assert extra.split(b"\r\n", 1)[1] != (tmp_path / "BN596.pts").read_bytes().split(b"\r\n", 1)[1]
    # se resuelve como un maxilar de un movimiento
    from trimline import proyecto
    ad = proyecto.adicional(maxilar, "X01")
    assert ad["movimientos"] == [{"num": "X01", "malla": m["id"], "ruta": None}]
    assert cliente.post("/api/resolver", json={"maxilar": ad}).json()["movimientos"]["X01"]["cerrada"]
    # sin el movimiento de origen, error claro
    sin = {**maxilar, "adicionales": {"X09": {"origen": "09", "controladores": copia}}}
    r = cliente.post("/api/exportar", json={"id": "BN596", "maxilares": {"sup": sin}, "carpeta": str(tmp_path), "pisar": True})
    assert r.status_code == 422 and "09" in r.json()["detail"]


def test_exportar_relee_una_malla_soltada(domo_stl, tmp_path):
    """Otra pestaña abrió otro proyecto (soltó las mallas) o el servidor se reinició: se relee del disco."""
    (tmp_path / "XX001 Caso Prueba 2.0 BIS Sup 01 CNC3.stl").write_bytes(domo_stl)
    r = cliente.post("/api/mallas/carpeta", json={"carpeta": str(tmp_path)}).json()
    m = r["mallas"][0]
    assert cliente.post("/api/mallas/olvidar", json={"conservar": []}).status_code == 200
    from trimline import mallas
    mallas._RUTAS.clear()                       # como un servidor recién arrancado: solo sabe la página
    maxilar = {"movimientos": [{"num": "01", "malla": m["id"], "ruta": m["ruta"]}], "controladores": anillo(num="01")}
    r = cliente.post("/api/exportar", json={"id": "XX001", "maxilares": {"sup": maxilar}})
    assert r.status_code == 200, r.text
    # sin la ruta y sin haberla visto antes, no hay de dónde releerla
    mallas.olvidar()
    mallas._RUTAS.clear()
    maxilar["movimientos"][0].pop("ruta")
    assert cliente.post("/api/exportar", json={"id": "XX001", "maxilares": {"sup": maxilar}}).status_code == 404


def test_exportar_si_falla_deja_la_carpeta_como_estaba(domo_stl, tmp_path, monkeypatch):
    m = cliente.post("/api/mallas", params={"nombre": "XX001 Caso Prueba 2.0 BIS Sup 01 CNC3.stl"}, content=domo_stl).json()
    desde_impresos(m, tmp_path)
    pedido = {"id": "XX001", "maxilares": {"sup": {"movimientos": [{"num": "01", "malla": m["id"]}], "controladores": anillo(num="01")}},
              "carpeta": str(tmp_path), "mover": True}
    (tmp_path / "XX001.pts").write_text("viejo")
    (tmp_path / "XX001.json").write_text("de otro programa")
    original = Path.write_bytes

    def falla_al_segundo(self, datos):
        if self.name == "XX001 PC.pts":
            raise OSError(28, "No queda espacio en el disco")
        return original(self, datos)

    monkeypatch.setattr(Path, "write_bytes", falla_al_segundo)
    r = cliente.post("/api/exportar", json=pedido)
    assert r.status_code == 422 and "espacio" in r.json()["detail"]
    assert sorted(p.name for p in tmp_path.iterdir()) == ["XX001.json", "XX001.pts"]
    assert (tmp_path / "XX001.pts").read_text() == "viejo"


def arcada(frente: str = "+X", z: float = 6.0, n: int = 300) -> np.ndarray:
    """Una curva cerrada con forma de arcada (herradura), con los incisivos hacia `frente`."""
    t = np.radians(np.linspace(-100, 100, n // 2))
    afuera = np.c_[30 * np.cos(t), 30 * np.sin(t)]
    adentro = np.c_[20 * np.cos(t), 20 * np.sin(t)][::-1]
    P = np.vstack([afuera, adentro])
    giro = {"+X": 0, "+Y": 90, "-X": 180, "-Y": 270}[frente]
    c, s_ = np.cos(np.radians(giro)), np.sin(np.radians(giro))
    P = P @ np.array([[c, s_], [-s_, c]])
    return np.c_[P, np.full(len(P), z)]


def test_frente_de_arcada_como_la_celda():
    from trimline.app import frente_de_arcada
    for frente in ("+X", "+Y", "-X", "-Y"):
        assert frente_de_arcada(arcada(frente)) == frente
    t = np.linspace(0, 2 * np.pi, 300, endpoint=False)
    assert frente_de_arcada(np.c_[30 * np.cos(t), 30 * np.sin(t), np.zeros_like(t)]) is None    # un círculo: no se sabe


def test_avisa_lo_que_rechaza_la_celda(tmp_path):
    """La celda KUKA rechaza curvas sobre el modelo original: frente en +Y, debajo de la chapa, fuera de Impresos."""
    from trimline.app import avisos_celda
    bien = {"maxilar": "inf", "num": "01", "curva": arcada("+X"), "ruta": str(tmp_path / "Impresos" / "XX003-L01-A.stl")}
    assert avisos_celda([bien]) == []
    assert avisos_celda([{**bien, "ruta": None}]) == []                     # arrastrado: no se sabe de dónde vino
    girada = {**bien, "num": "02", "curva": arcada("+Y")}
    baja = {**bien, "num": "03", "curva": arcada("+X", z=-8.5)}
    original = {**bien, "num": "04", "ruta": str(tmp_path / "XX003 stl" / "XX003-L04-A.stl")}
    avisos = avisos_celda([bien, girada, baja, original])
    assert len(avisos) == 3
    assert "frente de la arcada en +Y (inf 02)" in avisos[0]
    assert "z -8.5" in avisos[1] and "(hasta z -8.5; inf 03)" in avisos[1]
    assert "Impresos" in avisos[2] and "inf 04" in avisos[2]


def test_exportar_avisa_y_crea_la_carpeta_de_curvas(domo_stl, tmp_path):
    from trimline import mallas
    m = cliente.post("/api/mallas", params={"nombre": "XX004 Caso Prueba 2.0 BIS Sup 01 CNC3.stl"}, content=domo_stl).json()
    mallas.obtener(m["id"]).ruta = str(tmp_path / "XX004 stl" / "modelo.stl")          # el original, no el impreso
    curvas = tmp_path / "Curvas"
    pedido = {"id": "XX004", "maxilares": {"sup": {"movimientos": [{"num": "01", "malla": m["id"]}], "controladores": anillo(num="01")}},
              "carpeta": str(curvas)}
    r = cliente.post("/api/exportar", json=pedido)
    assert r.status_code == 409 and "Impresos" in r.json()["detail"]
    assert not curvas.exists()                                               # sin confirmar no se toca nada
    r = cliente.post("/api/exportar", json={**pedido, "aun_asi": True})
    assert r.status_code == 200, r.text
    assert sorted(p.name for p in curvas.iterdir()) == ["XX004 PC.pts", "XX004.curva", "XX004.pts"]
    # la próxima vez, el aviso y las curvas de antes van en la misma pregunta
    r = cliente.post("/api/exportar", json=pedido)
    assert r.status_code == 409 and "Impresos" in r.json()["detail"] and "curvas de antes" in r.json()["detail"]
    assert cliente.post("/api/exportar", json={**pedido, "aun_asi": True, "mover": True}).status_code == 200


def test_crear_la_carpeta_de_curvas(tmp_path):
    """Al abrir o crear un proyecto se crea <caso>/Curvas: un solo nivel, nunca rutas inventadas."""
    caso = tmp_path / "XX007 Caso Prueba"
    caso.mkdir()
    r = cliente.post("/api/carpeta/crear", json={"carpeta": str(caso / "Curvas")}).json()
    assert r["creada"] is True and (caso / "Curvas").is_dir()
    assert cliente.post("/api/carpeta/crear", json={"carpeta": str(caso / "Curvas")}).json()["creada"] is False
    assert cliente.post("/api/carpeta/crear", json={"carpeta": str(tmp_path / "no" / "Curvas")}).status_code == 422
    assert not (tmp_path / "no").exists()
    assert cliente.post("/api/carpeta/crear", json={"carpeta": " "}).status_code == 422


def test_marcas_laser_se_exportan_aparte(domo_stl, tmp_path):
    """Punto 1 y 2 del láser: keyframes como los puntos de la curva, apoyados en cada modelo, y un archivo aparte."""
    m = cliente.post("/api/mallas", params={"nombre": "XX010-U01-A.stl"}, content=domo_stl).json()
    desde_impresos(m, tmp_path)
    sobre = lambda x, y: [x, y, float(np.sqrt(400 - x * x - y * y))]          # sobre el domo (radio 20)
    a, b, otro = sobre(6, 4), sobre(-6, 4), sobre(10, -2)
    movs = [{"num": n, "malla": m["id"]} for n in ("01", "02", "03")]
    laser = [{"id": "1", "claves": {"01": a, "03": otro}}, {"id": "2", "claves": {"01": b}}]
    maxilar = {"movimientos": movs, "controladores": anillo(num="01"), "laser": laser}
    # el visor las recibe en cada movimiento: en el 02, la 1 a mitad de camino entre sus dos keyframes
    r = cliente.post("/api/resolver", json={"maxilar": maxilar}).json()["movimientos"]
    cerca = lambda p, q: np.linalg.norm(np.subtract(p, q)) < 0.3
    assert [(x["id"], x["clave"]) for x in r["01"]["laser"]] == [("1", True), ("2", True)]
    assert [(x["id"], x["clave"]) for x in r["02"]["laser"]] == [("1", False), ("2", False)]
    assert cerca(r["01"]["laser"][0]["pos"], a) and cerca(r["03"]["laser"][0]["pos"], otro) and cerca(r["03"]["laser"][1]["pos"], b)
    medio = r["02"]["laser"][0]["pos"]
    assert abs(np.linalg.norm(medio) - 20) < 0.3 and cerca(medio[:2], np.add(a, otro)[:2] / 2)
    # se exportan en <ID> LASER.pts: un bloque por movimiento con las dos marcas, en el formato pts
    pedido = {"id": "XX010", "maxilares": {"sup": maxilar}, "carpeta": str(tmp_path)}
    assert cliente.post("/api/exportar", json=pedido).status_code == 200
    assert sorted(p.name for p in tmp_path.iterdir() if p.is_file()) == ["XX010 LASER.pts", "XX010 PC.pts", "XX010.curva", "XX010.pts"]
    texto = (tmp_path / "XX010 LASER.pts").read_bytes().decode()
    assert texto.endswith("\r\n")
    lineas = texto.removesuffix("\r\n").split("\r\n")
    assert lineas[::3] == ["sup 01", "sup 02", "sup 03"] and len(lineas) == 3 * 3
    filas = [np.array(list(map(float, l.split()))) for l in lineas if not l.startswith("sup")]
    assert {len(f) for f in filas} == {9}                                   # x y z, normal, arriba del logo
    puntos = [f[:3] for f in filas]
    assert cerca(puntos[0], a) and cerca(puntos[1], b) and cerca(puntos[4], otro) and cerca(puntos[5], b)
    for f in filas:
        n, u = f[3:6], f[6:9]
        assert abs(np.linalg.norm(n) - 1) < 1e-5 and abs(np.linalg.norm(u) - 1) < 1e-5
        assert n @ (f[:3] / np.linalg.norm(f[:3])) > 0.99                   # en el domo, hacia afuera = radial
        assert np.allclose(u, [1, 0, 0])                                    # el logo, horizontal y mirando al frente
    # en el formato de un archivo por curva, también; y una exportación nueva mueve la anterior a revision anterior
    r = cliente.post("/api/exportar", json={**pedido, "formato": "pts-por-curva", "mover": True})
    assert r.status_code == 200, r.text
    assert "XX010 LASER.pts" in r.json()["anteriores"]["archivos"] and (tmp_path / "XX010 LASER.pts").exists()
    # una sola marca no sirve para marcar: no exporta y dice cuál falta
    r = cliente.post("/api/exportar", json={**pedido, "maxilares": {"sup": {**maxilar, "laser": laser[:1]}}, "mover": True})
    assert r.status_code == 422 and "falta la marca láser 2" in r.json()["detail"]


def test_normal_de_la_marca_hacia_afuera_aunque_la_malla_venga_al_reves(domo_stl):
    from trimline import mallas
    m = mallas.cargar(domo_stl, "XX012-U01-A.stl")
    p = np.array([[6.0, 4.0, np.sqrt(400 - 52)]])
    derecha = m.normal_en(m.mas_cercano(p))[0]
    m.f = m.f[:, ::-1].copy(); m._arbol = None                          # el mismo domo con las caras al revés
    assert np.allclose(m.normal_en(m.mas_cercano(p))[0], derecha) and derecha @ (p[0] / 20) > 0.99


def test_exportar_las_curvas_automaticas(domo_stl, tmp_path):
    """Las curvas de Auto (la línea de contacto que ya calculó, cerrada) se exportan igual que las de los puntos."""
    m = cliente.post("/api/mallas", params={"nombre": "XX014-L01-A.stl"}, content=domo_stl).json()
    desde_impresos(m, tmp_path)
    a = np.linspace(0, 2 * np.pi, 250, endpoint=False)
    lazo = lambda r: np.c_[r * np.cos(a), r * np.sin(a), np.full_like(a, np.sqrt(400 - r * r) + 0.3)].ravel().round(4).tolist()   # un poco arriba
    maxilar = {"movimientos": [{"num": "01", "malla": m["id"]}, {"num": "02", "malla": m["id"]}], "controladores": [],
               "automatica": {"01": lazo(15), "02": lazo(14)}}
    pedido = {"id": "XX014", "origen": "automatica", "n": 200, "maxilares": {"inf": maxilar}, "carpeta": str(tmp_path), "aun_asi": True}
    r = cliente.post("/api/exportar", json=pedido)
    assert r.status_code == 200, r.text
    assert sorted(p.name for p in tmp_path.iterdir() if p.is_file()) == ["XX014.curva", "XX014.pts"]   # sin puntos, sin PC
    lineas = (tmp_path / "XX014.pts").read_bytes().decode().removesuffix("\r\n").split("\r\n")
    assert lineas[0] == "inf 01" and lineas[201] == "inf 02" and len(lineas) == 2 * 201
    p = np.array([list(map(float, l.split())) for l in lineas[1:201]])
    assert abs(np.linalg.norm(p, axis=1) - 20).max() < 0.3                    # apoyada sobre el modelo (el domo)
    # sin la curva de un movimiento no exporta y dice cuál; con las de los puntos, este maxilar no tiene curva
    r = cliente.post("/api/exportar", json={**pedido, "maxilares": {"inf": {**maxilar, "automatica": {"01": lazo(15)}}}, "mover": True})
    assert r.status_code == 422 and "falta la curva automática de 02" in r.json()["detail"]
    assert cliente.post("/api/exportar", json={**pedido, "origen": "puntos", "mover": True}).status_code == 422
