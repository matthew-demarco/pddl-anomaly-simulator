# PDDL Anomaly Replanning Simulator

A Python simulator that plans truck deliveries with **PDDL** and **Fast Downward**, then replans on the fly when something unexpected happens: a road closes, a truck breaks down, a new package appears, or a deadline changes.

You choose which anomaly happens, at which step, and what it affects. The simulator updates the world, writes a new PDDL problem, asks Fast Downward for a new plan, and continues from where it was.

---

## Contents

1. [Requirements](#requirements)
2. [Setup on Windows](#setup-on-windows)
3. [Setup on macOS](#setup-on-macos)
4. [Running the simulator](#running-the-simulator)
5. [Anomalies](#anomalies)
6. [How it works](#how-it-works)
7. [Roads, travel time and the grid map](#roads-travel-time-and-the-grid-map)
8. [Project structure](#project-structure)
9. [Known limitations](#known-limitations)
10. [Credits](#credits)

---

## Requirements

- Windows, macOS or Linux
- Python 3.9 or newer
- **Fast Downward**, to generate plans and to replan after anomalies
  (loading a pre-made plan with no anomalies works without it)
- `matplotlib` and `pillow`, only for GIF export (`visualizer.py`)

---

## Setup on Windows

The bundled `fast-downward-24.06.1` folder is already built for Windows, so no extra setup is needed.

```powershell
git clone https://github.com/matthew-demarco/pddl-anomaly-simulator.git
cd pddl-anomaly-simulator
py check_setup.py
```

`check_setup.py` should report that Fast Downward is ready.

For GIF export only:

```powershell
py -m pip install matplotlib pillow
```

---

## Setup on macOS

The bundled Fast Downward is built for Windows, so on a Mac you need your own build once.

**1. Get the project**

```bash
git clone https://github.com/matthew-demarco/pddl-anomaly-simulator.git
cd pddl-anomaly-simulator
```

**2. Install and build Fast Downward** (needs Xcode command-line tools and CMake)

```bash
xcode-select --install          # if not installed yet
brew install cmake              # if not installed yet
git clone https://github.com/aibasel/downward.git ~/FastDownward/downward
cd ~/FastDownward/downward
git checkout release-24.06
./build.py
cd -                            # back to the project folder
```

`~/FastDownward/downward` is found automatically. If you built it somewhere else, point the simulator to it once:

```bash
python3 configure_fast_downward.py "/path/to/fast-downward.py"
```

**3. Check the setup**

```bash
python3 check_setup.py
```

For GIF export only:

```bash
python3 -m pip install matplotlib pillow
```

> On macOS use `python3` wherever this README shows `py`.

---

## Running the simulator

There are three ways to use it.

### 1. Browser app (recommended)

```bash
py server.py          # Windows
python3 server.py     # macOS
```

Your browser opens automatically. From there you can pick a problem, generate or load a plan, schedule anomalies, run the simulation and watch the trucks hour by hour. The **Create problem** window lets you build your own problem.

### 2. Command line

```bash
py main.py --list                                   # list the 30 problems (p01–p30)
py main.py --problem p01                            # generate a plan and run it
py main.py --problem p01 --save-plan                # ...and save it to plans/p01.plan
py main.py --problem p01 --plan plans/p01.plan      # run a pre-made plan
py main.py --problem p01 --anomaly road_closure:3:l2:l3
py main.py --help                                   # all options
```

Look for these lines in the output: `ANOMALY at step`, `REPLANNING`, `Plan found`, `Status: SUCCESS`.

### 3. Animated GIF

```bash
py visualizer.py --problem p01 --save run_p01.gif
py visualizer.py --problem p01 --anomaly road_closure:3:l2:l3 --save run_p01.gif
```

---

## Anomalies

Schedule an anomaly with:

```text
--anomaly TYPE:STEP:DETAILS
```

`STEP` is the plan step at which it happens. Repeat `--anomaly` to schedule several (one per step).

| Anomaly | Format | Example |
|---|---|---|
| Road closure | `road_closure:STEP:FROM:TO` | `road_closure:3:l2:l3` |
| Truck breakdown | `truck_breakdown:STEP:TRUCK` | `truck_breakdown:3:truck1` |
| New delivery | `new_delivery:STEP:PACKAGE:FROM:TO` | `new_delivery:8:package_new1:l2:l3` |
| Deadline change | `deadline_change:STEP:PACKAGE:DEADLINE` | `deadline_change:3:package1:t2` |

Example with two anomalies:

```bash
py main.py --problem p01 --anomaly road_closure:3:l2:l3 --anomaly new_delivery:8:package_new1:l2:l3
```

There is also a numbered form: `--anomaly-id ID --step-id STEP --anomaly-args VALUES...`
(1 = road closure, 2 = truck breakdown, 3 = new delivery, 4 = deadline change).

**Random anomalies** are off by default:

```bash
py main.py --problem p01 --anomaly-chance 0.3 --seed 42
```

`--seed` makes the run repeatable, `--max-anomalies` limits how many happen, and `--no-anomalies` turns them off.

**Validation.** Every anomaly is checked before it is applied: the road must exist, the truck must be active (and cannot be the last one), new package names must be unique, locations must exist, and a deadline can only change for a package that is not yet delivered. An invalid anomaly stops the run and says why. Every plan action is also checked before it runs.

---

## How it works

1. Fast Downward generates the initial plan (or a pre-made plan is loaded).
2. The simulator runs the plan step by step, checking each action against the current state.
3. At the chosen step, the anomaly is validated and applied to the world state or goals.
4. The case library (case-based reasoning) decides what has to change in the PDDL problem.
5. A new PDDL problem is written from the current state.
6. Fast Downward makes a new plan, and the simulator continues from where it was.

---

## Roads, travel time and the grid map

Each road has a distance in miles and a speed in mph:

```text
(road-distance l1 l2 d35)   ; 35 miles
(road-speed l1 l2 s30)      ; 30 mph
```

Travel time is `distance / speed`, rounded to the nearest whole hour (`t`). Roads that round to `0t` use the `drive-instant` action, which does not advance the clock.

```text
35 mi @ 30 mph = 1.17 h -> 1t
45 mi @ 30 mph = 1.5 h  -> 2t
10 mi @ 30 mph = 0.33 h -> 0t
```

Locations sit on a grid where one cell is one mile. The browser app and the GIF show the roads with their labels, closed roads in red, and the trucks moving one frame per hour.

`tools/upgrade_problems.py` adds the road and grid data to the problem files, and `tools/make_plans.py` regenerates the pre-made plans in `plans/`. You only need these if you change the problems.

---

## Project structure

```text
pddl-anomaly-simulator/
├── main.py                     command-line interface
├── server.py                   browser app server
├── static/                     browser app (HTML, CSS, JavaScript)
├── visualizer.py               animated GIF export
├── simulator.py                runs plans, triggers anomalies, replans
├── anomalies.py                anomaly types, scheduling and validation
├── case_library.py             case-based reasoning responses
├── state.py                    world state and action checks
├── pddl_parser.py              reads PDDL files
├── pddl_writer.py              writes updated PDDL problems
├── pddl_model.py               problem model used by the Create problem window
├── planner.py                  finds and runs Fast Downward
├── check_setup.py              checks that everything is ready
├── configure_fast_downward.py  saves the path to your Fast Downward
├── plans/                      pre-made plans (p01.plan, ...)
├── tools/                      scripts to regenerate problems and plans
└── fast-downward-24.06.1/
    └── trucks/                 Trucks domain and problems p01–p30
```

In the problems, `truck1`, `package1`, `l1` and `t1` are planning objects (a truck, a package, a location and a time step), not Python packages.

---

## Known limitations

- Only one anomaly can be scheduled per step.
- Most problems have one truck, so a truck breakdown is usually rejected (it would leave no trucks).
- A road closure that cuts off a location makes replanning fail.
- Larger problems (about p12–p30) can take Fast Downward several minutes. For demos, generate their plans once with `tools/make_plans.py` and load them.
- An anomaly scheduled after the plan finishes never happens.
- There are no automated tests yet.

---

## Credits

**Collaboration:** developed with Git branches and pull requests. Matthew DeMarco, Tomas Conrad and Leyla Dibra contributed  to this project, which was developed with Git branches and pull requests.

**Third-party components:** [Fast Downward](https://www.fast-downward.org/) 24.06.1 and the Trucks-domain PDDL benchmark problems are external components and are not part of my original work.

**Repository:** https://github.com/matthew-demarco/pddl-anomaly-simulator
