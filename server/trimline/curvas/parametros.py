"""Parámetros del motor, con los nombres de la pantalla «Path params» de ToothCAM.

Los valores por defecto son los de la pantalla de parámetros que se usa en producción. Los que el motor
todavía no usa quedan acá igual, para poder leer y escribir el mismo juego de parámetros.

Tool radius: 1,2 por defecto (lo que se usa hoy en los modelos tipo 1; antes se usaba 0,5).
"""
from __future__ import annotations

from dataclasses import dataclass, field, fields


@dataclass
class Parametros:
    # Basic parameters
    cl_number: int = 250            # puntos CL de la curva (sin contar los 2 que se repiten al cerrar)
    cut_depth: float = 0.5          # mm: el punto CL queda esta distancia más allá de la encía, a lo largo del haz
    cut_depth_back_tooth: float = 0.5
    cut_depth_of_wax: float = 0.5
    path_ccw: bool = True           # sentido de la curva visto desde +Z

    # Tool path parameters
    tool_radius: float = 1.2        # mm (tipo 1, práctica actual; antes 0,5)
    lack_tooth_width: float = 6.0   # mm: hueco entre dientes que se puentea (falta un diente)
    link_arc_radius: float = 4.0    # mm: arco que une vestibular y lingual por distal
    fix_back_path: bool = True
    lip_flat: bool = False
    tongue_flat: bool = False
    lip_move_dist: float = 0.5
    tongue_move_dist: float = 0.5
    flat_iteration: int = 100

    # Regions and angles: (inferior, superior) en grados de bajada del haz respecto de la horizontal
    r1_angle: tuple[float, float] = (45.0, 35.0)   # distal del último molar
    r2_angle: tuple[float, float] = (10.0, 10.0)   # vestibular posterior
    r3_angle: tuple[float, float] = (10.0, 10.0)   # labial anterior
    r6_angle: tuple[float, float] = (25.0, 45.0)   # lingual anterior
    r7_angle: tuple[float, float] = (25.0, 25.0)   # lingual posterior
    min_lift_angle: float = 5.0
    max_lift_angle: float = 80.0
    region6_opt: bool = False
    region6_critical_angle: float = 120.0

    # Collision avoidance
    avoid: bool = True
    brace_thk: float = 0.8          # mm: espesor del alineador sobre los dientes
    att_thk: float = 0.8            # mm: espesor sobre los attachments
    search_angle: float = 15.0
    angle_resolution: float = 2.0
    max_move_dist: float = 8.0
    move_step: float = 0.1
    tool_feature_angle: float = 5.0
    smooth_times: int = 100

    # Model size limit
    verify_size: bool = True
    model_radius_limit: float = 100.0
    model_height_limit: float = 30.0

    # Other parameters
    mark_two_side: bool = True
    force_mark: bool = True
    mark_region_length: float = 5.0
    mark_region_width: float = 3.0
    laser_cut: bool = False
    nonback_sparse_rate: float = 0.5

    def angulo(self, region: str, maxilar: str) -> float:
        """Ángulo de bajada de la región ('r1', 'r2', 'r3', 'r6', 'r7') para el maxilar 'L' o 'U'."""
        inf, sup = getattr(self, f"{region}_angle")
        return inf if maxilar == "L" else sup

    def offset_dientes(self) -> float:
        """Distancia de la línea de contacto a los dientes. HIPÓTESIS (27 pares, 2026-12-14): max(Brace thk, Tool
        radius); con radio 0,5 da 0,8 y con radio 1,2 da 1,2, como en las curvas de ToothCAM. Falta una corrida
        controlada (mismo set con 0,5 y 1,2) para confirmarla."""
        return max(self.brace_thk, self.tool_radius)

    def offset_attachments(self) -> float:
        return max(self.att_thk, self.tool_radius)

    def como_dict(self) -> dict:
        return {f.name: getattr(self, f.name) for f in fields(self)}

    @classmethod
    def desde_dict(cls, d: dict) -> "Parametros":
        nombres = {f.name for f in fields(cls)}
        desconocidos = set(d) - nombres
        if desconocidos:
            raise ValueError(f"parámetros desconocidos: {sorted(desconocidos)}")
        p = cls(**{k: (tuple(v) if isinstance(v, list) else v) for k, v in d.items()})
        return p
