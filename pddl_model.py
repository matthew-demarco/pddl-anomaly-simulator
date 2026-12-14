"""
Problem model <-> PDDL text, for the browser's "Create problem" panel.

The panel edits a small plain-data model:

    {
      "name": "truck-demo", "domain": "Trucks", "horizon": 20,
      "locs":   [{"name": "l1", "x": 0, "y": 0}, ...],
      "roads":  [{"a": "l1", "b": "l2", "mph": 30}, ...],       # two-way, listed once
      "trucks": [{"name": "truck1", "start": "l1", "slots": 1}, ...],
      "pkgs":   [{"name": "package1", "from": "l1", "to": "l2", "deadline": null}, ...]
    }

Road distance is never stored in the model: it is always the rounded
straight-line distance between the two locations' grid positions
(1 cell = 1 mile, at least 1 mile). Roads exist only if listed; nothing is
connected automatically.

model_to_text() writes the same file layout as the bundled pXX.pddl problems
(including the precomputed road-span facts), so Fast Downward and the
simulator treat a created problem exactly like a bundled one.
text_to_model() reads such a file back into the model so it can fill the form.
"""

import math
import re
from collections import deque
from typing import Dict, List, Tuple

from pddl_parser import parse_problem_text
try:
    from tools.upgrade_problems import upgrade_problem_text
except ImportError as _err:                                                 # Wrong/missing 'tools' package: give a precise reason instead of a vague error.
    import sys as _sys
    raise SystemExit(
        f"Cannot import the project's tools/ folder ({_err}).\n"
        f"  - Make sure the tools/ folder (with __init__.py and upgrade_problems.py) was pulled from git.\n"
        f"  - Run from the project folder: py server.py\n"
        f"  - If another package named 'tools' is installed: py -m pip uninstall tools"
    )

NAME_RE = re.compile(r"^[a-z][a-z0-9_-]*$")            # scenario name (may use "-")
OBJ_RE = re.compile(r"^[a-z][a-z0-9_]*$")             # locations, trucks, packages (the parser reads \w only)
# Object names the writer generates itself: a clash would silently merge two objects.
RESERVED_RE = re.compile(r"^[tacds]\d+$")
MAX_HORIZON = 99
MAX_LOCS = 40


def round_half_up(x: float) -> int:
    return math.floor(x + 0.5)


def road_miles(a: dict, b: dict) -> int:
    d = math.hypot(a["x"] - b["x"], a["y"] - b["y"])
    return max(1, round_half_up(d))


def road_hours(miles: int, mph: int) -> int:
    return round_half_up(miles / mph)


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------

def validate_model(model: dict) -> Tuple[List[str], List[str]]:
    """Return (errors, warnings). Errors block saving/running; warnings do not."""
    errors: List[str] = []
    warnings: List[str] = []

    def bad_name(kind: str, name) -> bool:
        if not isinstance(name, str) or not OBJ_RE.match(name):
            errors.append(f"{kind} name {name!r}: use lowercase letters, digits or '_' and start with a letter.")
            return True
        if RESERVED_RE.match(name):
            errors.append(f"{kind} name '{name}' clashes with generated objects (t1, a1, c5, d18, s30 ...). Pick another name.")
            return True
        return False

    name = model.get("name")
    if not isinstance(name, str) or not NAME_RE.match(name):
        errors.append("Scenario name: use lowercase letters, digits, '-' or '_' and start with a letter.")

    horizon = model.get("horizon")
    if not isinstance(horizon, int) or not 1 <= horizon <= MAX_HORIZON:
        errors.append(f"Clock must be a whole number of hours from 1 to {MAX_HORIZON}.")
        horizon = 0

    locs = model.get("locs") or []
    roads = model.get("roads") or []
    trucks = model.get("trucks") or []
    pkgs = model.get("pkgs") or []

    if len(locs) < 2:
        errors.append("Add at least 2 locations.")
    if len(locs) > MAX_LOCS:
        errors.append(f"At most {MAX_LOCS} locations.")
    if not trucks:
        errors.append("Add at least 1 truck.")
    if not pkgs:
        errors.append("Add at least 1 package.")

    seen: Dict[str, str] = {}

    def claim(kind: str, nm) -> None:
        if bad_name(kind, nm):
            return
        if nm in seen:
            errors.append(f"The name '{nm}' is used twice ({seen[nm]} and {kind.lower()}). Every name must be unique.")
        else:
            seen[nm] = kind.lower()

    for l in locs:
        claim("Location", l.get("name"))
        for axis in ("x", "y"):
            v = l.get(axis)
            if not isinstance(v, int) or v < 0 or v > 9999:
                errors.append(f"Location {l.get('name')}: {axis} must be a whole number from 0 to 9999.")
    for t in trucks:
        claim("Truck", t.get("name"))
    for p in pkgs:
        claim("Package", p.get("name"))

    loc_names = {l.get("name") for l in locs}
    by_name = {l.get("name"): l for l in locs}

    coords = {}
    for l in locs:
        key = (l.get("x"), l.get("y"))
        if key in coords:
            warnings.append(f"{l['name']} and {coords[key]} are at the same position ({key[0]}, {key[1]}).")
        coords[key] = l.get("name")

    pairs = set()
    for r in roads:
        a, b = r.get("a"), r.get("b")
        if a not in loc_names or b not in loc_names:
            errors.append(f"Road {a} ↔ {b}: both ends must be existing locations.")
            continue
        if a == b:
            errors.append(f"Road {a} ↔ {b}: a road needs two different locations.")
            continue
        key = frozenset((a, b))
        if key in pairs:
            errors.append(f"Road {a} ↔ {b} is listed twice.")
        pairs.add(key)
        mph = r.get("mph")
        if not isinstance(mph, int) or mph < 1 or mph > 999:
            errors.append(f"Road {a} ↔ {b}: speed must be a whole number of mph from 1 to 999.")

    for t in trucks:
        if t.get("start") not in loc_names:
            errors.append(f"Truck {t.get('name')}: starting location does not exist.")
        s = t.get("slots")
        if not isinstance(s, int) or not 1 <= s <= 8:
            errors.append(f"Truck {t.get('name')}: cargo slots must be 1 to 8.")

    for p in pkgs:
        nm = p.get("name")
        if p.get("from") not in loc_names or p.get("to") not in loc_names:
            errors.append(f"Package {nm}: start and destination must be existing locations.")
            continue
        if p["from"] == p["to"]:
            errors.append(f"Package {nm}: start and destination must differ.")
        d = p.get("deadline")
        if d is not None and (not isinstance(d, int) or d < 0 or d > horizon):
            errors.append(f"Package {nm}: deadline must be between t0 and t{horizon}.")

    # Reachability (warnings: the planner will report "no plan", but say why up front).
    if not errors:
        adj: Dict[str, set] = {n: set() for n in loc_names}
        for r in roads:
            adj[r["a"]].add(r["b"])
            adj[r["b"]].add(r["a"])

        def reach(src: str) -> set:
            seen_, q = {src}, deque([src])
            while q:
                cur = q.popleft()
                for nxt in adj[cur]:
                    if nxt not in seen_:
                        seen_.add(nxt)
                        q.append(nxt)
            return seen_

        for p in pkgs:
            if p["to"] not in reach(p["from"]):
                warnings.append(f"No road path from {p['from']} to {p['to']}: {p['name']} can never be delivered.")
            elif not any(p["from"] in reach(t["start"]) for t in trucks):
                warnings.append(f"No truck can reach {p['from']} to pick up {p['name']}.")
        if len(roads) == 0:
            warnings.append("There are no roads, so trucks cannot move.")

    return errors, warnings


# ---------------------------------------------------------------------------
# Model -> PDDL text
# ---------------------------------------------------------------------------

def model_to_text(model: dict) -> str:
    errors, _ = validate_model(model)
    if errors:
        raise ValueError(errors[0])

    horizon = model["horizon"]
    times = [f"t{i}" for i in range(horizon + 1)]
    locs = model["locs"]
    pos = {l["name"]: l for l in locs}
    max_slots = max(t["slots"] for t in model["trucks"])
    areas = [f"a{i}" for i in range(1, max_slots + 1)]

    directed = []                                    # (from, to, miles, mph) for both directions
    for r in model["roads"]:
        mi = road_miles(pos[r["a"]], pos[r["b"]])
        directed.append((r["a"], r["b"], mi, r["mph"]))
        directed.append((r["b"], r["a"], mi, r["mph"]))

    miles = sorted({d[2] for d in directed})
    speeds = sorted({d[3] for d in directed})
    cvals = sorted({v for l in locs for v in (l["x"], l["y"])})

    out = [f"(define (problem {model['name']})", f"(:domain {model.get('domain') or 'Trucks'})", "", "(:objects"]
    out += [f"\t{t['name']} - truck" for t in model["trucks"]]
    out += [f"\t{p['name']} - package" for p in model["pkgs"]]
    out += [f"\t{l['name']} - location" for l in locs]
    out += [f"\t{t} - time" for t in times]
    out += [f"\t{a} - truckarea" for a in areas]
    out += [f"\td{m} - mile" for m in miles]
    out += [f"\ts{s} - mph" for s in speeds]
    out += [f"\tc{c} - gridcoord" for c in cvals]
    out += [")", "", "(:init"]

    for t in model["trucks"]:
        out.append(f"\t(at {t['name']} {t['start']})")
        for a in areas[: t["slots"]]:
            out.append(f"\t(free {a} {t['name']})")
    for i in range(len(areas)):
        for j in range(i + 1, len(areas)):
            out.append(f"\t(closer {areas[i]} {areas[j]})")
    for p in model["pkgs"]:
        out.append(f"\t(at {p['name']} {p['from']})")
    for a, b, _, _ in directed:
        out.append(f"\t(connected {a} {b})")

    out.append("\t(time-now t0)")
    for i in range(1, horizon + 1):
        for j in range(i, horizon + 1):
            out.append(f"\t(le t{i} t{j})")
    for i in range(horizon):
        out.append(f"\t(next t{i} t{i + 1})")

    for l in locs:
        out.append(f"\t(loc-x {l['name']} c{l['x']})")
        out.append(f"\t(loc-y {l['name']} c{l['y']})")

    for a, b, mi, mph in directed:
        out.append(f"\t(road-distance {a} {b} d{mi})")
        out.append(f"\t(road-speed {a} {b} s{mph})")
        dur = road_hours(mi, mph)
        if dur == 0:
            out.append(f"\t(zero-time-road {a} {b})")
            continue
        for i in range(len(times) - dur):
            out.append(f"\t(road-span {a} {b} {times[i]} {times[i + dur]})")

    out += [")", "", "(:goal (and "]
    for p in model["pkgs"]:
        if p.get("deadline") is None:
            out.append(f"\t(at-destination {p['name']} {p['to']})")
        else:
            out.append(f"\t(delivered {p['name']} {p['to']} t{p['deadline']})")
    out += ["))", "", ")", ""]
    return "\n".join(out)


# ---------------------------------------------------------------------------
# PDDL text -> model
# ---------------------------------------------------------------------------

def text_to_model(text: str) -> Tuple[dict, List[str]]:
    """Parse a Trucks problem into the form's model. Returns (model, notes)."""
    problem = parse_problem_text(text)
    if not problem.objects.get("location") or not problem.objects.get("truck"):
        raise ValueError("That file does not look like a Trucks problem (no trucks or locations found).")

    notes: List[str] = []
    if not any(p == "loc-x" for p, _ in problem.init_facts):
        # Old-style file without a map: give it one (same rule the browser upload always used).
        text, _info = upgrade_problem_text(text)
        problem = parse_problem_text(text)
        notes.append("This file had no map positions, so locations were placed on a grid for you. Adjust them if you like.")

    facts = problem.init_facts
    cnum = lambda c: int(c[1:]) if c[1:].isdigit() else 0

    xs, ys = {}, {}
    trucks_at, pkgs_at, free_count = {}, {}, {}
    connected, speed, dist = set(), {}, {}
    for pred, args in facts:
        if pred == "loc-x":
            xs[args[0]] = cnum(args[1])
        elif pred == "loc-y":
            ys[args[0]] = cnum(args[1])
        elif pred == "at":
            (trucks_at if args[0] in problem.objects.get("truck", []) else pkgs_at)[args[0]] = args[1]
        elif pred == "free":
            free_count[args[1]] = free_count.get(args[1], 0) + 1
        elif pred == "connected":
            connected.add((args[0], args[1]))
        elif pred == "road-speed":
            speed[frozenset(args[:2])] = int(args[2][1:])
        elif pred == "road-distance":
            dist[frozenset(args[:2])] = int(args[2][1:])

    locs = [{"name": n, "x": xs.get(n, 0), "y": ys.get(n, 0)} for n in problem.objects["location"]]
    pos = {l["name"]: l for l in locs}

    roads, seen = [], set()
    for a, b in sorted(connected):
        key = frozenset((a, b))
        if key in seen or a not in pos or b not in pos:
            continue
        seen.add(key)
        if (b, a) not in connected:
            notes.append(f"Road {a}→{b} was one-way in the file; roads here are two-way, so {b}→{a} was added.")
        mph = speed.get(key, 30)
        roads.append({"a": a, "b": b, "mph": mph})
        if key in dist and dist[key] != road_miles(pos[a], pos[b]):
            notes.append(
                f"Road {a}↔{b}: the file says {dist[key]} mi but its positions give "
                f"{road_miles(pos[a], pos[b])} mi. Miles always follow positions, so {road_miles(pos[a], pos[b])} mi is used."
            )

    trucks = [
        {"name": n, "start": trucks_at.get(n, locs[0]["name"]), "slots": max(1, free_count.get(n, 1))}
        for n in problem.objects["truck"]
    ]

    goals = {}
    for g in problem.goal_conditions:
        if g.predicate == "delivered":
            goals[g.arguments[0]] = (g.arguments[1], int(g.arguments[2][1:]) if g.arguments[2][1:].isdigit() else None)
        elif g.predicate == "at-destination":
            goals.setdefault(g.arguments[0], (g.arguments[1], None))
    pkgs = []
    for n in problem.objects.get("package", []):
        if n not in goals:
            notes.append(f"Package {n} has no delivery goal in the file, so it was skipped.")
            continue
        to, dl = goals[n]
        pkgs.append({"name": n, "from": pkgs_at.get(n, locs[0]["name"]), "to": to, "deadline": dl})

    times = [int(t[1:]) for t in problem.objects.get("time", []) if t[1:].isdigit()]
    model = {
        "name": problem.name.lower() if NAME_RE.match(problem.name.lower()) else "loaded-problem",
        "domain": problem.domain or "Trucks",
        "horizon": max(times) if times else 20,
        "locs": locs,
        "roads": roads,
        "trucks": trucks,
        "pkgs": pkgs,
    }
    return model, notes


def anomaly_lines_valid(model: dict, lines: List[str]) -> List[str]:
    """Check the panel's anomaly strings against the model; return error messages."""
    errs: List[str] = []
    loc = {l["name"] for l in model.get("locs", [])}
    trucks = [t["name"] for t in model.get("trucks", [])]
    pkgs = {p["name"] for p in model.get("pkgs", [])}
    road_keys = {frozenset((r["a"], r["b"])) for r in model.get("roads", [])}
    steps = set()
    for line in lines:
        parts = line.split(":")
        kind = parts[0]
        try:
            step = int(parts[1])
        except (IndexError, ValueError):
            errs.append(f"'{line}': the step must be a whole number.")
            continue
        if step < 1:
            errs.append(f"'{line}': steps start at 1.")
        if step in steps:
            errs.append(f"Step {step} has more than one anomaly.")
        steps.add(step)
        args = parts[2:]
        if kind == "road_closure":
            if len(args) != 2 or frozenset(args) not in road_keys:
                errs.append(f"'{line}': that road does not exist.")
        elif kind == "truck_breakdown":
            if len(args) != 1 or args[0] not in trucks:
                errs.append(f"'{line}': that truck does not exist.")
            elif len(trucks) < 2:
                errs.append(f"'{line}': needs at least 2 trucks (the last truck cannot break down).")
        elif kind == "new_delivery":
            if len(args) != 3 or args[1] not in loc or args[2] not in loc or args[1] == args[2]:
                errs.append(f"'{line}': pick two different existing locations.")
            elif args[0] in pkgs:
                errs.append(f"'{line}': a package named {args[0]} already exists.")
        elif kind == "deadline_change":
            if len(args) != 2 or args[0] not in pkgs:
                errs.append(f"'{line}': that package does not exist.")
            elif not re.fullmatch(r"t\d+", args[1]) or int(args[1][1:]) > model.get("horizon", 0):
                errs.append(f"'{line}': deadline must be between t0 and t{model.get('horizon')}.")
        else:
            errs.append(f"'{line}': unknown anomaly type.")
    return errs
