# aligner-trimline

Editor de **líneas de recorte de alineadores dentales**. Sobre el modelo 3D de una arcada, el
usuario define la curva por donde se corta el alineador termoformado, y el programa la exporta
para la máquina que hace el corte.

> Estado: primera etapa funcionando, con el instalador probado en Windows.

## Usarlo

En Linux, desde una copia del repo:

```
./trimline.sh
```

Arma el entorno la primera vez, levanta el servidor local y abre el navegador. En Windows se
instala con `AlignerTrimlineSetup-<versión>.exe`, que sale de cada release.

1. **Proyecto nuevo.** Trabajo → "Nuevo proyecto" abre un asistente: elegí la carpeta con los
   modelos del caso (se pueden sumar otras), tildá los que se usan y "Crear proyecto". Los
   modelos se leen desde su carpeta, así el proyecto anota la ruta completa de cada uno. Si no
   se puede elegir la carpeta, también se pueden arrastrar al asistente: quedan "sin ruta" hasta
   que el proyecto se guarda junto a ellos (y mientras tanto el respaldo va a la carpeta de datos
   del programa, en `respaldos/`). El nombre dice el maxilar y el
   movimiento: `0044 Apellido Nombre 1.0 sup 01.stl` o `BZ254-L22-A-solido.stl` (id, U/L de
   superior/inferior pegado al movimiento, tipo y después texto libre); lo que no se reconoce se
   corrige en la tabla. Destildá los movimientos que no se usan: el primero tildado de cada
   maxilar es la base.
2. **Maxilar.** Se trabaja de a uno.
3. **Puntos.** En el movimiento base: modo vestibular y un clic en la encía debajo de cada
   diente; modo lingual y lo mismo del otro lado; modo extremos y un clic en cada punta.
4. **Ajuste.** Los deslizadores del visor mueven el offset, el festoneado y el ancho de los
   festones. Con el candado cerrado valen igual para los dos lados; abierto, aparece una fila
   para vestibular (V) y otra para lingual (L). Con un punto elegido aparecen sus dos manijas: arrastrarlas ajusta ese festón.
5. **Movimientos.** Arrastrá el cursor de la línea de tiempo. Si en un movimiento la curva
   quedó corrida, mové el punto: queda un keyframe ahí y la curva avanza de a poco entre
   keyframes.
   Si un movimiento no lleva offset o festoneado, el ⋯ arriba del cursor de la línea de tiempo
   (o clic derecho sobre el movimiento, o las columnas Off. y Fest. de Modelos): ese movimiento va sin eso, en corte seco, y los
   puntos de control no cambian. "Igual hasta el…" lo copia a los siguientes. En la línea de
   tiempo queda marcado con o / f.
   **Curva adicional:** en el ⋯ de un movimiento, "Crear curva adicional (X18)". Es una curva de
   más sobre ese mismo modelo (por maxilar): arranca igual al 18 y se ajusta por separado
   (puntos, offset, festoneado), sin tocar el 18. Va al final de la línea de tiempo, en verde.
   **Marcas láser** (opcional): en Puntos, "Punto 1" y "Punto 2" (teclas 4 y 5) y un clic sobre el
   modelo, por lo general en la cara de arriba de cada primer molar. No son parte de la curva: se
   ven en magenta con su número. Igual que los puntos, en los demás movimientos quedan donde
   estaban, apoyadas en cada modelo; un clic en otro movimiento deja un keyframe ahí (anillo
   blanco). Con el modo prendido el clic pone la marca aunque haya un punto de la curva cerca.
   "Borrar marcas" saca las dos en todos los movimientos (Ctrl+Z vuelve).
   En cada marca se ve en amarillo cómo queda grabado un logo de ejemplo ("KS" en Arial, 3 mm de
   alto; texto y alto se cambian ahí y quedan en el navegador): el texto en un plano horizontal
   sobre la marca, proyectado hacia abajo siguiendo la vertical del modelo, como lo graba el láser
   de fibra con la pieza dientes arriba. El "arriba" del logo mira al frente de la arcada (+X).
6. **Exportar.** "Curvas" elige cuáles: las de los puntos (a mano) o las automáticas (las de la
   pestaña Auto, con sus parámetros; las que falten se generan antes, como "Generar todas", y si
   alguna no sale no exporta y dice cuál). Arranca en automáticas si el proyecto no tiene puntos, y
   queda guardado en el proyecto. Las automáticas no tienen puntos de control: no va el `PC.pts`.
   `<ID>.pts` con todas las curvas, `<ID> PC.pts` con los puntos de control y
   `<ID>.curva` con los datos del caso (un JSON), igual que los que ya consume el generador del KUKA.
   Cada curva adicional sale sola, en `<ID> <maxilar> X18.pts` (no entra en los otros dos).
   Las marcas láser salen aparte, en `<ID> LASER.pts`: un bloque por maxilar y movimiento
   (`inf 01`) con dos líneas, la marca 1 y la 2, de 9 números `x y z nx ny nz ux uy uz`: el punto
   (en las mismas coordenadas que la curva), la normal de la superficie hacia afuera y el «arriba»
   del logo, horizontal (el frente de la arcada, como en la vista previa). Es el formato acordado con la celda KUKA para
   grabar con el láser de fibra. Hacen falta las dos (con una sola no exporta y avisa). La celda
   no lo toma como curva de ningún movimiento (como el `PC.pts`).
   Los escribe el programa en la carpeta de exportar, que por defecto es `<caso>\Curvas`. Al crear
   o abrir un proyecto, si reconoce el caso (por los modelos o por dónde está el `.trimline`), la
   crea si no existe; si no, la crea al exportar. Es la estructura de la celda KUKA: `<caso>\Impresos\` tiene los STL impresos,
   tal cual salen de LargeMeshFab (base en z 0, frente en +X), y `<caso>\Curvas\` las curvas
   dibujadas sobre ellos, con el mismo nombre. El caso es la carpeta de más arriba que empieza con
   el ID (`XX000 Apellido Nombre`); si no hay ninguna, la que contiene `Impresos`, y si no, la de los
   modelos. "Elegir carpeta…" abre el diálogo del sistema para usar otra; esa queda guardada con
   el proyecto.
   Antes de escribir revisa lo mismo que la celda, y si algo no da pregunta si exportar igual:
   que el frente de cada arcada esté en +X, que ninguna curva baje de z 1 mm (la chapa) y que
   los modelos estén en una carpeta `Impresos`. Una curva dibujada sobre el modelo original
   (frente en +Y, más abajo) la celda la rechaza. Al crear el proyecto ya avisa si los modelos no
   vienen de `Impresos`.
   Si en la carpeta ya hay curvas de antes (de este programa o de otro: los `.pts`, los
   datos del caso en `.json` o `.curva` y las curvas de ToothCAM `ID-L05-A.txt`), en la misma
   pregunta avisa que las mueve a `revision anterior/<fecha y hora>` (no se borran), así en la
   carpeta quedan solo las nuevas. Los modelos, el `-MatA.txt` y el `.trimline` no se tocan.
7. **Guardar.** Mientras trabajás se escribe solo un respaldo, `<ID>.trimline.bak`, en la
   carpeta de los modelos (se abre con Abrir… si algo se cerró mal). Guardar está siempre abajo
   del panel, junto al nombre del proyecto (● si hay cambios sin guardar): la primera vez
   pregunta el nombre y dónde; después reescribe ese archivo, y "Guardar como…" (Ctrl+Shift+S, en
   Trabajo) pregunta de nuevo. El `.trimline` es una foto del trabajo: puntos, keyframes,
   ajustes, la vista y la ruta completa de cada STL (las mallas no van adentro). Al abrirlo se
   leen de ahí o, si no están, de la carpeta del `.trimline`; si falta alguno, Modelos → "Buscar
   en otra carpeta…". Los `.trimline` de antes (con las mallas adentro) también se abren.

**Curva automática (pestaña Auto).** Si en la carpeta del modelo están la encía y los dientes por
separado, como los deja el export para ToothCAM (`<modelo>-gum.stl`, `<modelo>-tooth.ply` y, si hay,
`<modelo>-att.stl`), se puede ver en violeta la curva que calcula el motor de curvas con los
parámetros de ToothCAM (tool radius, brace thk, cut depth, smooth times, sentido), además del eje
de la herramienta y las marcas. La primera vez que se mira un modelo tarda unos segundos en
prepararlo; después cada cambio de parámetro sale en menos de un segundo. "Generar todas las curvas"
las calcula para todos los movimientos de una vez, para recorrer la línea de tiempo sin esperar. Es una
vista previa: no toca los puntos ni lo que se exporta. Al crear el proyecto esos archivos no se listan como modelos.

Ctrl+Z deshace y Ctrl+Y (o Ctrl+Shift+Z) rehace; Ctrl+S guarda.

Mouse: clic izquierdo marca y mueve; clic derecho orbita; shift + clic derecho desplaza; la
rueda hace zoom.

## La idea

La curva no se dibuja punto por punto: se **genera**.

- **Controladores por diente.** Un clic en la encía debajo de cada pieza, del lado vestibular y
  del lingual, más uno en cada extremo de la arcada. Cada uno marca una cresta de la curva.
- **Crestas inversas.** El punto medio entre dos controladores vecinos se calcula solo, y sube o
  baja para que el festoneado sea más o menos pronunciado.
- **Offset global.** Toda la curva se desplaza junta, siempre apoyada sobre la malla.
- **Keyframes por movimiento.** La curva se define en el primer movimiento del tratamiento. Al
  avanzar, mover un controlador guarda un keyframe; entre keyframes la posición se interpola, y
  así la curva acompaña al diente a lo largo de todos los movimientos.

Se trabaja de a un maxilar por vez, y antes de empezar se elige qué movimientos entran.

## Arquitectura

- **Motor** (`server/trimline/`): Python con FastAPI y trimesh, solo mallas. Es el dueño de la
  curva: la genera (`curva.py`), resuelve los keyframes (`proyecto.py`) y la exporta
  (`exportar/`). La malla se suelda una vez y el navegador recibe los mismos vértices e
  índices; durante la edición solo viaja la curva.
- **Curva automática** (`server/trimline/automatica.py`, `/api/mallas/{id}/automatica`): usa el
  motor de curvas, que vive en su propio repo y se copia en `server/trimline/curvas/` (no se edita
  acá: `ORIGEN.txt` dice de qué commit viene). Guarda preparados los últimos 3 modelos.
- **Interfaz** (`web/`): three.js sin build. Hace lo liviano: el rayo del mouse, el arrastre y
  el dibujo. La línea de tiempo y los deslizadores (`src/hud.js`) están dibujados en el visor,
  fijos a la pantalla.
- **Motores vendorizados** (`web/vendor/`): threejs-render-engine, threejs-material-engine y
  threejs-cad-sdk, más three y three-mesh-bvh para que ande sin internet. No se editan: se
  traen con `tools/vendorizar.sh <render|sdk|materiales> <etiqueta>`.
- **Exportación**: cada formato es un módulo en `server/trimline/exportar/` que se registra
  con `@exportador`. Hoy: `pts` (un archivo con todo) y `pts-por-curva`.
- **Lanzador** (`lanzador.py`): levanta el servidor en el primer puerto libre desde el 8000 y
  abre el navegador; si ya está abierto, solo abre la pestaña. En Windows deja un ícono en la
  bandeja del sistema para volver a la pestaña o cerrar el programa. El servidor también se
  apaga solo cuando la pestaña lleva un rato cerrada.
- **Ícono**: `tools/icono.py` dibuja `web/icono.ico` y `web/icono.png` (necesita Pillow).
- **Instalador y actualizaciones** (`packaging/`, `.github/workflows/release.yml`): publicar un
  release arma el `.exe` de Windows y lo cuelga del release. Desde el programa se puede ver qué
  releases hay, instalar uno y volver al anterior.
  Consulta GitHub sin cuenta; si la API no responde (por ejemplo, por el límite de
  pedidos de una red compartida), usa la página pública de releases.

Pruebas: `.venv/bin/python -m pytest`.

## Datos

Los modelos dentales son datos de pacientes y **no van en este repositorio**. El `.gitignore`
excluye mallas y exportaciones.
