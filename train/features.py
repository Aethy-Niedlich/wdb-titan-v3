"""Python twin of sim/features.mjs driven by contracts/obs_v3.json & action_table_v2.json."""
from __future__ import annotations
import json
import math
from pathlib import Path
import numpy as np

_ROOT = Path(__file__).resolve().parent.parent
_V3_DOC = json.loads((_ROOT / "contracts" / "obs_v3.json").read_text(encoding="utf-8"))
_V1_DOC = json.loads((_ROOT / "contracts" / "obs_v1.json").read_text(encoding="utf-8"))
_ACT_DOC = json.loads((_ROOT / "contracts" / "action_table_v2.json").read_text(encoding="utf-8"))
_C = _V3_DOC["constants"]

_FALLBACK_MAP = None
def _get_fallback_map():
    global _FALLBACK_MAP
    if _FALLBACK_MAP is None:
        _FALLBACK_MAP = json.loads((_ROOT / "engine" / "vendor" / "weird_death_ball.json").read_text(encoding="utf-8"))
    return _FALLBACK_MAP

WIDTH = _C["WIDTH"]; HEIGHT = _C["HEIGHT"]; HALF_W = _C["HALF_W"]; HALF_H = _C["HALF_H"]; PPM = _C["PPM"]
LEFT_WALL_X = _C["LEFT_WALL_X"]; RIGHT_WALL_X = _C["RIGHT_WALL_X"]; FLOOR_Y = _C["FLOOR_Y"]; GOAL_Y = _C["GOAL_Y"]
PLAYER_MAX_V = _C["PLAYER_MAX_V"]; BALL_MAX_V = _C["BALL_MAX_V"]
TEAM_RED = _C["TEAM_RED"]; TEAM_BLUE = _C["TEAM_BLUE"]
LEFT = _C["LEFT"]; RIGHT = _C["RIGHT"]; UP = _C["UP"]; DOWN = _C["DOWN"]; HEAVY = _C["HEAVY"]; GRAPPLE = _C["GRAPPLE"]

OBS_V1_SIZE = int(_V1_DOC["obsSize"])
OBS_V3_SIZE = int(_V3_DOC["obsSize"])
OBS_SIZE = OBS_V3_SIZE
CORE_SIZE = int(_V3_DOC["coreSize"])
CORE_OFFSETS = list(_V3_DOC["coreOffsets"])
HISTORY_CAP = int(_V3_DOC["historyCapacity"])
LAST_RAW_MASKS = int(_V3_DOC["actionTrace"]["lastRawMasks"])
MASK_DIVISOR = float(_V3_DOC["actionTrace"]["maskDivisor"])
COUNTER_DECAY = float(_V3_DOC["actionTrace"]["counterDecay"])
N_RAYS = int(_V3_DOC["raycasts"]["nRays"])
RAY_OFFSETS = list(_V3_DOC["raycasts"]["rayOffsets"])
RAY_MAX_DIST_M = float(_V3_DOC["raycasts"]["rayMaxDistM"])
DEAD_RAY_VALUE = float(_V3_DOC["raycasts"]["deadRayValue"])

ACTION_TABLE_V1 = list(_ACT_DOC["execTable"])
ACTION_TABLE_V2 = list(_ACT_DOC["actionTable"])
ACTION_TABLE = ACTION_TABLE_V2
_V2_MAP = {b: i for i, b in enumerate(ACTION_TABLE_V2)}


def sanitize_mask(bits: int) -> int:
    b = int(bits) & 63
    if (b & (LEFT | RIGHT)) == (LEFT | RIGHT):
        b = (b & ~(LEFT | RIGHT)) | LEFT
    if (b & (UP | DOWN)) == (UP | DOWN):
        b &= ~(UP | DOWN)
    return b


def bits_to_action_index_v2(bits: int) -> int:
    return _V2_MAP.get(int(bits) & 63, -1)


def mirror_bits(bits: int) -> int:
    rest = bits & ~(LEFT | RIGHT)
    if bits & LEFT:
        rest |= RIGHT
    if bits & RIGHT:
        rest |= LEFT
    return rest


def _f32(v: float) -> float:
    return float(np.float32(v))


def _clip5(v: float) -> float:
    return max(-5.0, min(5.0, _f32(v)))


def _get(d, key, default):
    if d is None:
        return default
    v = d.get(key)
    return default if v is None else v


def _ball_hazard(sx, sy, sxv, syv, bx, by, bxv, byv, p_grav_per_tick):
    x, y, vx, vy = bx, by, bxv, byv
    px, py, pvx, pvy = sx, sy, sxv, syv
    in_air = py < 454.5
    min_gap = math.hypot(x - px, y - py) - 24.5
    net_threat = 0.0
    dt = 1.0 / 30.0
    for i in range(1, 37):
        vy += 4.0; x += vx * dt; y += vy * dt
        if y > 462.5:
            y = 462.5
            if vy > 0: vy = 0.0
        elif y < 17.5:
            y = 17.5
            if vy < 0: vy = 0.0
        if y < 324.5:
            if x < 35.0:
                x = 35.0
                if vx < 0: vx = 0.0
            elif x > 695.0:
                x = 695.0
                if vx > 0: vx = 0.0
        elif x <= 35.0 and y <= 475.0:
            net_threat = 1.0
        if i <= 15:
            if in_air and py < 462.5:
                pvy += p_grav_per_tick; py = min(463.0, py + pvy * dt)
            px = max(12.0, min(353.0, px + pvx * dt))
            g = math.hypot(x - px, y - py) - 24.5
            if g < min_gap:
                min_gap = g
    return [max(-1.0, min(3.0, min_gap / 100.0)), net_threat]


def _build_core(state, self_id, opp_id, mirror, last_sent_bits, is_v3: bool, hyst: dict | None = None) -> np.ndarray:
    b = state["ball"]
    discs = state.get("discs", {})
    d = discs.get(str(self_id))
    o = None if opp_id is None else discs.get(str(opp_id))
    cx = (lambda x: WIDTH - x) if mirror else (lambda x: x)
    cvx = (lambda xv: -xv) if mirror else (lambda xv: xv)

    sx = cx(265.0 if d is None else d["x"]); sy = (FLOOR_Y - 12) if d is None else d["y"]
    sxv = cvx(0.0 if d is None else d["xv"]); syv = 0.0 if d is None else d["yv"]
    bx = cx(b["x"]); by = b["y"]; bxv = cvx(b["xv"]); byv = b["yv"]
    o_alive = o is not None and bool(o.get("alive", False))
    ox = cx(o["x"]) if o_alive else HALF_W
    oy = o["y"] if o_alive else HALF_H
    oxv = cvx(0.0 if o is None else o["xv"]); oyv = 0.0 if o is None else o["yv"]
    ostam = _get(o, "stamina", 1000.0) if o_alive else 1000.0
    p_grav = float(_V3_DOC["ballHazardPlayerGravPerTick"] if is_v3 else _V1_DOC["ballHazardPlayerGravPerTick"])
    haz = _ball_hazard(sx, sy, sxv, syv, bx, by, bxv, byv, p_grav)
    sr = d["rope"] if (d is not None and d.get("alive") and isinstance(d.get("rope"), list)) else None
    orp = o["rope"] if (o_alive and isinstance(o.get("rope"), list)) else None
    ftu = _get(state, "ftu", 0)
    d_onfloor = True if d is None else d.get("onFloor", True)
    o_onfloor = True if o is None else o.get("onFloor", True)
    b_dist = math.hypot(bx - sx, by - sy)
    slot4 = (((bx - sx) * (sxv - bxv) + (by - sy) * (syv - byv)) / (max(1.0, b_dist) * BALL_MAX_V)) if is_v3 else ((5000.0 if d is None else _get(d, "grappleMs", 5000.0)) / 5000.0)
    slot27 = (math.hypot(bx - ox, by - oy) / 400.0 if o_alive else 2.0) if is_v3 else (GOAL_Y - by) / HEIGHT
    ball_left_bit = 1.0 if bx < HALF_W else 0.0
    opp_cliff_bit = 1.0 if ostam < 500 else 0.0
    self_onfloor_bit = 1.0 if d_onfloor else 0.0
    opp_onfloor_bit = 1.0 if o_onfloor else 0.0
    if hyst is not None:
        db = bx - HALF_W
        ball_left_bit = 1.0 if db < -2.0 else (0.0 if db > 2.0 else float(hyst["ballLeft"]))
        hyst["ballLeft"] = int(ball_left_bit)

        opp_cliff_bit = 1.0 if ostam < 490.0 else (0.0 if ostam > 510.0 else float(hyst["oppCliff"]))
        hyst["oppCliff"] = int(opp_cliff_bit)

        s_av = abs(syv)
        self_onfloor_bit = (1.0 if (sy >= 444.0 and s_av < 28.0) else 0.0) if hyst["selfOnFloor"] else (1.0 if (sy >= 448.0 and s_av < 22.0) else 0.0)
        hyst["selfOnFloor"] = int(self_onfloor_bit)

        if o_alive:
            o_av = abs(oyv)
            opp_onfloor_bit = (1.0 if (oy >= 444.0 and o_av < 28.0) else 0.0) if hyst["oppOnFloor"] else (1.0 if (oy >= 448.0 and o_av < 22.0) else 0.0)
        else:
            opp_onfloor_bit = 1.0
        hyst["oppOnFloor"] = int(opp_onfloor_bit)

    vals = [
        (sx - HALF_W) / HALF_W, (sy - HALF_H) / HALF_H, sxv / PLAYER_MAX_V, syv / PLAYER_MAX_V,
        slot4,
        (1000.0 if d is None else _get(d, "stamina", 1000.0)) / 1000.0,
        self_onfloor_bit, 1.0 if (d is not None and d.get("heavy")) else 0.0,
        1.0 if (d is not None and d.get("holdingBall")) else 0.0,
        (bx - HALF_W) / HALF_W, (by - HALF_H) / HALF_H, bxv / BALL_MAX_V, byv / BALL_MAX_V,
        (bx - sx) / HALF_W, (by - sy) / HALF_H, (bxv - sxv) / BALL_MAX_V, (byv - syv) / BALL_MAX_V,
        math.hypot(bx - sx, by - sy) / 400.0,
        (ox - HALF_W) / HALF_W, (oy - HALF_H) / HALF_H, oxv / PLAYER_MAX_V, oyv / PLAYER_MAX_V,
        1.0 if (o is not None and o.get("holdingBall")) else 0.0, 1.0 if o_alive else 0.0,
        (RIGHT_WALL_X - bx) / WIDTH, (GOAL_Y - by) / HEIGHT, (bx - LEFT_WALL_X) / WIDTH, slot27,
        ball_left_bit, min(max(ftu, 0), 90) / 90.0,
        ostam / 1000.0, opp_cliff_bit, 1.0 if (o is not None and o.get("heavy")) else 0.0,
        opp_onfloor_bit, haz[0], haz[1],
        1.0 if sr else 0.0, (cx(sr[0]) - sx) / 120.0 if sr else 0.0, (sr[1] - sy) / 120.0 if sr else 0.0,
        1.0 if orp else 0.0, (cx(orp[0]) - ox) / 120.0 if orp else 0.0, (orp[1] - oy) / 120.0 if orp else 0.0,
        1.0 if (last_sent_bits & GRAPPLE) else 0.0, 1.0 if (last_sent_bits & HEAVY) else 0.0,
    ]
    out = np.empty(CORE_SIZE, dtype=np.float32)
    for i in range(CORE_SIZE):
        out[i] = _clip5(vals[i])
    return out


def _get_world_transform(sh, b):
    bx, by = (b["p"][0], b["p"][1]) if (b and b.get("p")) else (0.0, 0.0)
    ba = b.get("a", 0.0) if (b and b.get("a") is not None) else 0.0
    lcx, lcy = (sh["c"][0], sh["c"][1]) if (sh and sh.get("c")) else (0.0, 0.0)
    sa = sh.get("a", 0.0) if (sh and sh.get("a") is not None) else 0.0
    cos_b, sin_b = math.cos(ba), math.sin(ba)
    return (lcx * cos_b - lcy * sin_b + bx, lcx * sin_b + lcy * cos_b + by, sa + ba)


def _ray_intersect_shape(ox, oy, dx, dy, sh, tr, ss, shape_idx):
    if not sh:
        return -1.0
    w = min(sh.get("w") or 0.0, 10000.0) / 2.0
    h = min(sh.get("h") or 0.0, 10000.0) / 2.0
    r = min(sh.get("r") or 0.0, 10000.0)
    if sh.get("sk") in (1, True):
        for pair in ss:
            if pair[0] == shape_idx:
                w *= pair[1]; h *= pair[1]; r *= pair[1]
    stype = sh.get("type")
    if stype == "ci":
        lox = ox - tr[0]
        loy = oy - tr[1]
        b_val = lox * dx + loy * dy
        c_val = lox * lox + loy * loy - r * r
        disc = b_val * b_val - c_val
        if disc >= 0.0:
            sq = math.sqrt(disc)
            t1 = -b_val - sq
            if t1 >= 0.0: return t1
            t2 = -b_val + sq
            if t2 >= 0.0: return t2
        return -1.0
    if stype == "bx":
        cos_a, sin_a = math.cos(-tr[2]), math.sin(-tr[2])
        lox = (ox - tr[0]) * cos_a - (oy - tr[1]) * sin_a
        loy = (ox - tr[0]) * sin_a + (oy - tr[1]) * cos_a
        ldx = dx * cos_a - dy * sin_a
        ldy = dx * sin_a + dy * cos_a
        tmin, tmax = -float("inf"), float("inf")
        if abs(ldx) < 1e-8:
            if lox < -w or lox > w: return -1.0
        else:
            t1, t2 = (-w - lox) / ldx, (w - lox) / ldx
            tmin, tmax = max(tmin, min(t1, t2)), min(tmax, max(t1, t2))
        if abs(ldy) < 1e-8:
            if loy < -h or loy > h: return -1.0
        else:
            t1, t2 = (-h - loy) / ldy, (h - loy) / ldy
            tmin, tmax = max(tmin, min(t1, t2)), min(tmax, max(t1, t2))
        if tmax >= tmin and tmax >= 0.0:
            return tmin if tmin >= 0.0 else tmax
    return -1.0


def compute_rays_16(state, self_id, mirror: bool) -> np.ndarray:
    out = np.empty(N_RAYS * 2, dtype=np.float32)
    d = state.get("discs", {}).get(str(self_id))
    if not d or not d.get("alive"):
        out.fill(DEAD_RAY_VALUE)
        return out
    ox, oy = d["x"] / PPM, d["y"] / PPM

    phys = state.get("physics")
    if phys and phys.get("shapes") is not None and phys.get("fixtures") is not None and phys.get("bodies") is not None:
        shapes = phys["shapes"]; fixtures = phys["fixtures"]; bodies = phys["bodies"]
        ss = phys.get("ss") or []
        cap_zones = state.get("capZones") or []
    else:
        fb = _get_fallback_map()
        shapes = fb["physics"]["shapes"]; fixtures = fb["physics"]["fixtures"]
        bx_m, by_m = state["ball"]["x"] / PPM, state["ball"]["y"] / PPM
        bodies = [({**b, "p": [bx_m, by_m], "a": 0.0} if bi == 4 else b) for bi, b in enumerate(fb["physics"]["bodies"])]
        ss = fb["physics"].get("ss") or []
        cap_zones = fb.get("capZones") or []

    cap_zone_set = {cz["i"] for cz in cap_zones if cz and cz.get("i") is not None}
    fixture_to_body = {}
    for bi, b in enumerate(bodies):
        if b and b.get("fx"):
            for fi in b["fx"]:
                fixture_to_body[fi] = bi

    tr_list = [None] * len(fixtures)
    for i, f in enumerate(fixtures):
        if not f or f.get("np") or i in cap_zone_set:
            continue
        sh = shapes[f["sh"]]
        if not sh:
            continue
        bi = fixture_to_body.get(i)
        tr_list[i] = _get_world_transform(sh, bodies[bi] if bi is not None else None)

    for k in range(N_RAYS):
        angle = k * ((2.0 * math.pi) / N_RAYS)
        cdx, cdy = math.cos(angle), math.sin(angle)
        dx = -cdx if mirror else cdx
        dy = cdy
        wall, death = RAY_MAX_DIST_M, RAY_MAX_DIST_M
        for j, f in enumerate(fixtures):
            tr = tr_list[j]
            if not f or tr is None:
                continue
            hit = _ray_intersect_shape(ox, oy, dx, dy, shapes[f["sh"]], tr, ss, f["sh"])
            if 0.0 <= hit < RAY_MAX_DIST_M:
                if f.get("d"):
                    if hit < death: death = hit
                else:
                    if hit < wall: wall = hit
        out[k * 2] = _clip5(wall / RAY_MAX_DIST_M)
        out[k * 2 + 1] = _clip5(death / RAY_MAX_DIST_M)
    return out


class ObsV3Tracker:
    def __init__(self):
        self.reset()

    def reset(self):
        self.ring = []
        self.sent = [0] * LAST_RAW_MASKS
        self.heavy_trace = 0.0
        self.grapple_trace = 0.0
        self.hyst = {"ballLeft": 0, "oppCliff": 0, "selfOnFloor": 1, "oppOnFloor": 1}
        self.initialized = False

    def observe(self, state, self_id, opp_id, mirror: bool, last_sent_bits: int = 0) -> np.ndarray:
        core = _build_core(state, self_id, opp_id, mirror, last_sent_bits, True, self.hyst)
        rays = compute_rays_16(state, self_id, mirror)
        raw = int(last_sent_bits or 0) & 63

        self.sent.pop()
        self.sent.insert(0, raw)
        self.heavy_trace = 1.0 if (raw & HEAVY) else _f32(self.heavy_trace * COUNTER_DECAY)
        self.grapple_trace = 1.0 if (raw & GRAPPLE) else _f32(self.grapple_trace * COUNTER_DECAY)

        if not self.initialized:
            self.ring = [(core, rays)] * HISTORY_CAP
            self.initialized = True
        else:
            self.ring.insert(0, (core, rays))
            if len(self.ring) > HISTORY_CAP:
                self.ring.pop()

        out = np.empty(OBS_V3_SIZE, dtype=np.float32)
        p = 0
        for off in CORE_OFFSETS:
            out[p : p + CORE_SIZE] = self.ring[off][0]
            p += CORE_SIZE
        for i in range(LAST_RAW_MASKS):
            out[p] = _clip5(self.sent[i] / MASK_DIVISOR)
            p += 1
        out[p] = _clip5(self.heavy_trace); p += 1
        out[p] = _clip5(self.grapple_trace); p += 1
        for off in RAY_OFFSETS:
            out[p : p + N_RAYS * 2] = self.ring[off][1]
            p += N_RAYS * 2
        return out


def build_obs_v1(state, self_id, opp_id, mirror: bool, last_sent_bits: int = 0) -> np.ndarray:
    return _build_core(state, self_id, opp_id, mirror, last_sent_bits, False)


def build_obs_for_size(obs_size: int, state, tracker: ObsV3Tracker | None, self_id, opp_id, mirror: bool, last_sent_bits: int = 0) -> np.ndarray:
    if obs_size == OBS_V3_SIZE:
        if tracker is None:
            raise ValueError("obsSize=444 requires an ObsV3Tracker instance")
        return tracker.observe(state, self_id, opp_id, mirror, last_sent_bits)
    v1 = build_obs_v1(state, self_id, opp_id, mirror, last_sent_bits)
    if obs_size == OBS_V1_SIZE:
        return v1
    if 0 < obs_size < OBS_V1_SIZE:
        return v1[:obs_size].copy()
    raise ValueError(f"Unsupported obsSize: {obs_size}")
