/* Create Problem panel.
 *
 * Build a Trucks problem by hand, or load a .pddl file and have it fill the
 * form. The panel talks to the server:
 *
 *   POST /api/pddl/parse   .pddl text      -> form fields
 *   POST /api/pddl/check   form + anomalies -> errors, warnings, the .pddl text
 *   POST /api/pddl/save    form            -> writes <name>.pddl into the problems folder
 *   POST /api/run          form + anomalies -> runs Fast Downward + the simulator
 *
 * Rules the form enforces:
 *   - A road's miles are never typed: they always follow the two locations' positions.
 *   - Roads are never created automatically; only the ones you add exist.
 */
(function () {
  "use strict";

  /* ------------------------------------------------------------------ model */

  var model;                 // the problem being edited (uid-based so renames are safe)
  var anomalies;             // [{type, step, ...refs}]
  var chance = 0;            // random anomaly chance, 0-100
  var seed = "";
  var loadedFrom = null;     // file name the form was filled from (null = built by hand)
  var needsReview = false;   // true right after a load until the PDDL has been looked at
  var lastCheck = { errors: [], warnings: [], text: null, notes: [] };
  var running = false;

  function defaults() {
    // Smallest end-to-end case: 2 locations, 1 road, 1 truck (1 slot), 1 package.
    var l1 = { uid: "L1", name: "l1", x: 0, y: 0 };
    var l2 = { uid: "L2", name: "l2", x: 30, y: 0 };
    return {
      name: "truck-demo",
      domain: "Trucks",
      horizon: 20,
      locs: [l1, l2],
      roads: [{ uid: "R1", a: "L1", b: "L2", mph: 30 }],
      trucks: [{ uid: "T1", name: "truck1", start: "L1", slots: 1 }],
      pkgs: [{ uid: "P1", name: "package1", from: "L1", to: "L2", deadline: null }]
    };
  }

  var counter = 100;
  function uid(prefix) { counter += 1; return prefix + counter; }

  /* --------------------------------------------------------------- helpers */

  function el(tag, props) {
    var node = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (k) {
      if (k === "text") node.textContent = props[k];
      else if (k === "class") node.className = props[k];
      else node.setAttribute(k, props[k]);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return node;
  }

  function byUid(list, id) {
    for (var i = 0; i < list.length; i++) if (list[i].uid === id) return list[i];
    return null;
  }

  function locName(id) { var l = byUid(model.locs, id); return l ? l.name : "?"; }

  function nextName(prefix, names) {
    var n = 1;
    while (names.indexOf(prefix + n) !== -1) n++;
    return prefix + n;
  }

  function allNames() {
    return model.locs.concat(model.trucks, model.pkgs).map(function (o) { return o.name; });
  }

  // object names: lowercase letters, digits, "_" (the PDDL reader accepts nothing else)
  function cleanId(s) { return String(s).toLowerCase().replace(/[^a-z0-9_]/g, ""); }
  // scenario name may also use "-"
  function cleanScenario(s) { return String(s).toLowerCase().replace(/[^a-z0-9_-]/g, ""); }

  // miles are ALWAYS derived from the positions: rounded straight-line distance, at least 1
  function roadMiles(r) {
    var a = byUid(model.locs, r.a), b = byUid(model.locs, r.b);
    if (!a || !b) return 1;
    var d = Math.sqrt(Math.pow(a.x - b.x, 2) + Math.pow(a.y - b.y, 2));
    return Math.max(1, Math.floor(d + 0.5));
  }

  function roadHours(r) { return Math.floor(roadMiles(r) / r.mph + 0.5); }

  function pairExists(a, b, ignoreUid) {
    return model.roads.some(function (r) {
      return r.uid !== ignoreUid && ((r.a === a && r.b === b) || (r.a === b && r.b === a));
    });
  }

  function firstFreePair() {
    for (var i = 0; i < model.locs.length; i++)
      for (var j = i + 1; j < model.locs.length; j++)
        if (!pairExists(model.locs[i].uid, model.locs[j].uid)) return [model.locs[i].uid, model.locs[j].uid];
    return null;
  }

  function lastMph() {
    return model.roads.length ? model.roads[model.roads.length - 1].mph : 30;
  }

  /* ---------------------------------------------- model <-> server (names) */

  function toApi() {
    return {
      name: model.name,
      domain: model.domain || "Trucks",
      horizon: model.horizon,
      locs: model.locs.map(function (l) { return { name: l.name, x: l.x, y: l.y }; }),
      roads: model.roads.map(function (r) { return { a: locName(r.a), b: locName(r.b), mph: r.mph }; }),
      trucks: model.trucks.map(function (t) { return { name: t.name, start: locName(t.start), slots: t.slots }; }),
      pkgs: model.pkgs.map(function (p) {
        return { name: p.name, from: locName(p.from), to: locName(p.to), deadline: p.deadline };
      })
    };
  }

  function fromApi(m) {
    var out = { name: m.name, domain: m.domain || "Trucks", horizon: m.horizon, locs: [], roads: [], trucks: [], pkgs: [] };
    var ids = {};
    m.locs.forEach(function (l) {
      var o = { uid: uid("L"), name: l.name, x: l.x, y: l.y };
      ids[l.name] = o.uid;
      out.locs.push(o);
    });
    m.roads.forEach(function (r) { out.roads.push({ uid: uid("R"), a: ids[r.a], b: ids[r.b], mph: r.mph }); });
    m.trucks.forEach(function (t) { out.trucks.push({ uid: uid("T"), name: t.name, start: ids[t.start], slots: t.slots }); });
    m.pkgs.forEach(function (p) {
      out.pkgs.push({ uid: uid("P"), name: p.name, from: ids[p.from], to: ids[p.to], deadline: p.deadline });
    });
    return out;
  }

  // anomaly -> "road_closure:3:l1:l2" style line the simulator understands
  function anomalyLine(a) {
    var s = a.type + ":" + a.step;
    if (a.type === "road_closure") {
      var r = byUid(model.roads, a.road);
      return s + ":" + locName(r.a) + ":" + locName(r.b);
    }
    if (a.type === "truck_breakdown") return s + ":" + byUid(model.trucks, a.truck).name;
    if (a.type === "new_delivery") return s + ":" + a.pkgName + ":" + locName(a.from) + ":" + locName(a.to);
    return s + ":" + byUid(model.pkgs, a.pkg).name + ":t" + a.deadline;
  }

  function anomalyText(a) {
    var s = "step " + a.step + " · ";
    if (a.type === "road_closure") {
      var r = byUid(model.roads, a.road);
      return s + "road closure " + locName(r.a) + " ↔ " + locName(r.b);
    }
    if (a.type === "truck_breakdown") return s + "truck breakdown " + byUid(model.trucks, a.truck).name;
    if (a.type === "new_delivery") return s + "new delivery " + a.pkgName + " " + locName(a.from) + " → " + locName(a.to);
    return s + "deadline change " + byUid(model.pkgs, a.pkg).name + " → t" + a.deadline;
  }

  // drop anomalies whose target was removed
  function pruneAnomalies() {
    anomalies = anomalies.filter(function (a) {
      if (a.type === "road_closure") return !!byUid(model.roads, a.road);
      if (a.type === "truck_breakdown") return !!byUid(model.trucks, a.truck);
      if (a.type === "new_delivery") return !!byUid(model.locs, a.from) && !!byUid(model.locs, a.to);
      return !!byUid(model.pkgs, a.pkg);
    });
  }

  /* ----------------------------------------------------------------- shell */

  var toggle = el("button", { id: "cp-toggle", type: "button", text: "+ Create problem" });
  var panel = el("div", { id: "cp-panel" });
  panel.hidden = true;

  var btnMin = el("button", { class: "cp-icon", type: "button", title: "Minimize / restore", text: "▁" });
  var btnBig = el("button", { class: "cp-icon", type: "button", title: "Grow / shrink", text: "⤢" });
  var btnClose = el("button", { class: "cp-icon", type: "button", title: "Close", text: "✕" });
  var badge = el("span", { class: "cp-badge", text: "new problem" });

  var head = el("div", { id: "cp-head" },
    el("span", { class: "cp-title", text: "Create problem" }), badge, btnMin, btnBig, btnClose);

  var btnLoad = el("button", { type: "button", class: "cp-load", text: "Load .pddl file…" });
  var fileInput = el("input", { type: "file", accept: ".pddl,.txt" });
  fileInput.hidden = true;
  var loadBar = el("div", { id: "cp-loadbar" }, btnLoad, fileInput,
    el("span", { class: "cp-note", text: "Load .pddl → check the fields → Run" }));

  var secScenario = el("div", { class: "cp-sec" });
  var secLocs = el("div", { class: "cp-sec" });
  var secRoads = el("div", { class: "cp-sec" });
  var secTrucks = el("div", { class: "cp-sec" });
  var secPkgs = el("div", { class: "cp-sec" });
  var secClock = el("div", { class: "cp-sec" });
  var secInitial = el("div", { class: "cp-sec" });
  var secAnom = el("div", { class: "cp-sec" });
  var secPreview = el("div", { class: "cp-sec" });
  var secChecks = el("div", { class: "cp-sec" });

  var body = el("div", { id: "cp-body" },
    loadBar, secScenario, secLocs, secRoads, secTrucks, secPkgs, secClock, secInitial, secAnom, secPreview, secChecks);

  var msg = el("span", { class: "cp-msg" });
  var btnReset = el("button", { type: "button", text: "Reset" });
  var btnSave = el("button", { type: "button", text: "Save .pddl" });
  var btnRun = el("button", { type: "button", class: "cp-run", text: "▶ Run simulation" });
  var foot = el("div", { id: "cp-foot" }, msg, btnReset, btnSave, btnRun);

  panel.appendChild(head);
  panel.appendChild(body);
  panel.appendChild(foot);
  document.body.appendChild(toggle);
  document.body.appendChild(panel);

  var msgTimer = null;
  function say(text, keep) {
    msg.textContent = text || "";
    clearTimeout(msgTimer);
    if (text && !keep) msgTimer = setTimeout(function () { msg.textContent = ""; }, 6000);
  }

  function openPanel() {
    panel.hidden = false;
    toggle.hidden = true;
    panel.classList.remove("small");
    btnMin.textContent = "▁";
  }

  toggle.addEventListener("click", openPanel);
  btnClose.addEventListener("click", function () { panel.hidden = true; toggle.hidden = false; });
  btnMin.addEventListener("click", function () {
    var small = panel.classList.toggle("small");
    if (small) panel.classList.remove("large");
    btnMin.textContent = small ? "▢" : "▁";
    btnBig.textContent = "⤢";
  });
  btnBig.addEventListener("click", function () {
    panel.classList.remove("small");
    btnMin.textContent = "▁";
    var large = panel.classList.toggle("large");
    btnBig.textContent = large ? "⤡" : "⤢";
  });

  var openBtn = document.getElementById("open-creator");
  if (openBtn) openBtn.addEventListener("click", openPanel);

  btnReset.addEventListener("click", function () {
    model = defaults();
    anomalies = [];
    chance = 0;
    seed = "";
    initialPlan = null;
    loadedFrom = null;
    needsReview = false;
    renderAll();
    say("Reset to the starter example.");
  });

  btnLoad.addEventListener("click", function () { fileInput.click(); });
  fileInput.addEventListener("change", function () {
    var f = fileInput.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () { loadText(String(reader.result), f.name); };
    reader.readAsText(f);
    fileInput.value = "";
  });

  /* ------------------------------------------------------------ server calls */

  function post(url, payload) {
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.error || "Request failed");
        return data;
      });
    });
  }

  // Fill the form from .pddl text. Nothing is saved or run until the user confirms.
  function loadText(text, filename) {
    return post("/api/pddl/parse", { text: text }).then(function (data) {
      model = fromApi(data.model);
      anomalies = [];
      loadedFrom = filename || "file";
      needsReview = true;
      openPanel();
      renderAll(data.notes);
      say("Loaded " + loadedFrom + ". Check every field, then press Review contents.", true);
    }).catch(function (e) {
      openPanel();
      say("Could not read that file: " + e.message, true);
      if (window.TrucksApp) window.TrucksApp.setStatus("Could not read that file: " + e.message, "error");
    });
  }

  var checkTimer = null;
  var checkSeq = 0;
  function scheduleCheck(notes) {
    if (notes) lastCheck.notes = notes;
    clearTimeout(checkTimer);
    checkTimer = setTimeout(function () {
      var seq = ++checkSeq;
      post("/api/pddl/check", { model: toApi(), anomalies: anomalies.map(anomalyLine) })
        .then(function (r) {
          if (seq !== checkSeq) return;
          lastCheck.errors = r.errors; lastCheck.warnings = r.warnings; lastCheck.text = r.text;
          renderChecks();
        })
        .catch(function (e) {
          if (seq !== checkSeq) return;
          lastCheck.errors = ["Could not reach the server: " + e.message];
          lastCheck.text = null;
          renderChecks();
        });
    }, 200);
  }

  function download(filename, text) {
    var blob = new Blob([text], { type: "text/plain" });
    var url = URL.createObjectURL(blob);
    var a = el("a", { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  btnSave.addEventListener("click", function () {
    if (lastCheck.errors.length) { say("Fix the problems listed under Checks first."); return; }
    post("/api/pddl/save", { model: toApi(), filename: model.name }).then(function (r) {
      download(r.filename, r.text);                      // a copy for you...
      if (window.TrucksApp) window.TrucksApp.refreshProblemList();   // ...and it joins the Problem list
      say(r.message + " — a copy was also downloaded.", true);
    }).catch(function (e) { say("Could not save: " + e.message, true); });
  });

  btnRun.addEventListener("click", function () {
    if (running) return;
    if (lastCheck.errors.length) { say("Fix the problems listed under Checks first.", true); return; }
    if (!lastCheck.text) { say("Still checking — try again in a moment."); return; }
    if (needsReview) {                                   // first click after a load: look before running
      needsReview = false;
      previewBox.open = true;
      updateRunButton();
      previewBox.scrollIntoView({ block: "nearest", behavior: "smooth" });
      say("Review the .pddl below (and the fields above), then press Run simulation.", true);
      return;
    }
    running = true;
    updateRunButton();
    say("Planning with Fast Downward and running (can take ~10-60 s)…", true);
    if (window.TrucksApp) window.TrucksApp.setStatus("Planning and running…", "");
    var lines = anomalies.map(anomalyLine);
    post("/api/run", {
      model: toApi(),
      anomalies: lines,
      seed: seed ? Number(seed) : null
    }).then(function (data) {
      var shown = window.TrucksApp ? window.TrucksApp.applyRun(data) : false;
      if (shown) {
        panel.classList.add("small");                    // get out of the way of the map
        btnMin.textContent = "▢";
        say("Done — the map is playing. Restore this window with ▢.", true);
      } else {
        say("No plan was found: " + ((data.summary && data.summary.failure_reason) || "see the run log."), true);
      }
    }).catch(function (e) {
      say("Run failed: " + e.message, true);
      if (window.TrucksApp) window.TrucksApp.setStatus("Run failed: " + e.message, "error");
    }).then(function () {
      running = false;
      updateRunButton();
    });
  });

  function updateRunButton() {
    btnRun.disabled = running || lastCheck.errors.length > 0;
    btnSave.disabled = running || lastCheck.errors.length > 0;
    btnRun.textContent = running ? "Running…" : (needsReview ? "Review contents ▸" : "▶ Run simulation");
    badge.textContent = loadedFrom ? "from " + loadedFrom + (needsReview ? " · review" : "") : "new problem";
    badge.classList.toggle("review", !!(loadedFrom && needsReview));
  }

  /* -------------------------------------------------------------- sections */

  function sectionHead(title, addLabel, onAdd, disabledReason) {
    var add = null;
    if (addLabel) {
      add = el("button", { class: "cp-add", type: "button", text: "[+] " + addLabel });
      if (disabledReason) { add.disabled = true; add.title = disabledReason; }
      else add.addEventListener("click", onAdd);
    }
    return el("div", { class: "cp-sec-head" }, el("h3", { text: title }), add);
  }

  function delButton(label, onDel) {
    var b = el("button", { class: "cp-del", type: "button", title: "Remove " + label, text: "[-]" });
    b.addEventListener("click", onDel);
    return b;
  }

  function locSelect(value, onChange, bad) {
    var s = el("select");
    model.locs.forEach(function (l) {
      var o = el("option", { value: l.uid, text: l.name });
      if (l.uid === value) o.selected = true;
      s.appendChild(o);
    });
    if (bad) s.classList.add("bad");
    s.addEventListener("change", function () { onChange(s.value); });
    return s;
  }

  function numInput(value, min, max, cls, onInput) {
    var i = el("input", { type: "number", class: "num " + (cls || ""), min: String(min) });
    if (max != null) i.setAttribute("max", String(max));
    i.value = value;
    i.addEventListener("input", function () {
      var n = parseInt(i.value, 10);
      if (isNaN(n) || n < min || (max != null && n > max)) { i.classList.add("bad"); return; }
      i.classList.remove("bad");
      onInput(n);
    });
    return i;
  }

  /* re-render every section except one (the one holding the focused input) */
  var sections = {};
  function rerender(except, notes) {
    pruneAnomalies();
    Object.keys(sections).forEach(function (k) { if (k !== except) sections[k](); });
    renderPreview();
    scheduleCheck(notes);
    updateRunButton();
  }
  function renderAll(notes) { rerender(null, notes || []); }

  /* --- scenario --- */

  sections.scenario = function () {
    secScenario.innerHTML = "";
    var input = el("input", { type: "text", class: "id", value: model.name });
    input.style.width = "150px";
    input.addEventListener("input", function () {
      var v = cleanScenario(input.value);
      if (v) { model.name = v; scheduleCheck(); }
    });
    input.addEventListener("blur", function () { input.value = model.name; });
    secScenario.appendChild(sectionHead("Scenario"));
    secScenario.appendChild(el("div", { class: "cp-row" },
      el("span", { class: "cp-lbl", text: "name" }), input,
      el("span", { class: "cp-note", text: "domain: Trucks" })));
  };

  /* --- locations --- */

  function addLocation() {
    var i = model.locs.length;
    var loc = {
      uid: uid("L"),
      name: nextName("l", allNames()),
      x: (i % 3) * 30,
      y: Math.floor(i / 3) * 30
    };
    model.locs.push(loc);                       // no roads are created: connect it yourself under Roads
    renderAll();
    say("Added " + loc.name + ". It has no roads yet – add them under Roads.");
  }

  function removeLocation(loc) {
    var roads = model.roads.filter(function (r) { return r.a === loc.uid || r.b === loc.uid; }).length;
    var trucks = model.trucks.filter(function (t) { return t.start === loc.uid; }).length;
    var pkgs = model.pkgs.filter(function (p) { return p.from === loc.uid || p.to === loc.uid; }).length;
    model.roads = model.roads.filter(function (r) { return r.a !== loc.uid && r.b !== loc.uid; });
    model.trucks = model.trucks.filter(function (t) { return t.start !== loc.uid; });
    model.pkgs = model.pkgs.filter(function (p) { return p.from !== loc.uid && p.to !== loc.uid; });
    model.locs = model.locs.filter(function (l) { return l.uid !== loc.uid; });
    renderAll();
    var parts = [];
    if (roads) parts.push(roads + " road" + (roads > 1 ? "s" : ""));
    if (trucks) parts.push(trucks + " truck" + (trucks > 1 ? "s" : ""));
    if (pkgs) parts.push(pkgs + " package" + (pkgs > 1 ? "s" : ""));
    say("Removed " + loc.name + (parts.length ? " and its " + parts.join(", ") + "." : "."));
  }

  function nameInput(list, obj, section) {
    var name = el("input", { type: "text", class: "id", value: obj.name });
    name.addEventListener("input", function () {
      var v = cleanId(name.value);
      var dupe = v !== obj.name && allNames().indexOf(v) !== -1;
      if (!v || dupe || /^[tacds]\d+$/.test(v) || !/^[a-z]/.test(v)) { name.classList.add("bad"); return; }
      name.classList.remove("bad");
      obj.name = v;
      rerender(section);
    });
    name.addEventListener("blur", function () { name.value = obj.name; name.classList.remove("bad"); });
    return name;
  }

  sections.locs = function () {
    secLocs.innerHTML = "";
    secLocs.appendChild(sectionHead("Locations", "location", addLocation));
    if (!model.locs.length) secLocs.appendChild(el("div", { class: "cp-empty", text: "No locations yet – add one." }));
    model.locs.forEach(function (loc) {
      var x = numInput(loc.x, 0, 9999, "", function (n) { loc.x = n; rerender("locs"); });
      var y = numInput(loc.y, 0, 9999, "", function (n) { loc.y = n; rerender("locs"); });
      secLocs.appendChild(el("div", { class: "cp-row" },
        nameInput(model.locs, loc, "locs"),
        el("span", { class: "cp-lbl", text: "x" }), x, el("span", { class: "cp-lbl", text: "y" }), y,
        el("span", { class: "cp-note", text: "1 cell = 1 mile" }),
        delButton(loc.name, function () { removeLocation(loc); })));
    });
  };

  /* --- roads --- */

  function addRoad() {
    var pair = firstFreePair();
    if (!pair) return;
    model.roads.push({ uid: uid("R"), a: pair[0], b: pair[1], mph: lastMph() });
    renderAll();
    say("Added road " + locName(pair[0]) + " ↔ " + locName(pair[1]) + ". Change its ends with the lists.");
  }

  sections.roads = function () {
    secRoads.innerHTML = "";
    var reason = model.locs.length < 2 ? "Need at least 2 locations" : (firstFreePair() ? "" : "Every pair is already connected");
    secRoads.appendChild(sectionHead("Roads (two-way)", "road", addRoad, reason));
    secRoads.appendChild(el("div", { class: "cp-hint", text: "Only roads listed here exist – nothing is connected automatically. Miles follow the locations' positions." }));
    if (!model.roads.length) secRoads.appendChild(el("div", { class: "cp-empty", text: "No roads – trucks cannot move." }));

    model.roads.forEach(function (road) {
      var note = el("span", { class: "cp-note" });
      var miles = el("span", { class: "cp-miles", title: "Calculated from the two locations' positions – not editable" });

      function refreshBits() {
        miles.textContent = roadMiles(road) + " mi";
        note.textContent = "= " + roadHours(road) + " h";
      }

      var mph = numInput(road.mph, 1, 999, "", function (n) {
        road.mph = n;
        refreshBits();
        renderPreview();
        scheduleCheck();
      });

      function changeEnd(which, value) {
        var a = which === "a" ? value : road.a;
        var b = which === "b" ? value : road.b;
        if (a === b) { say("A road needs two different locations."); sections.roads(); return; }
        if (pairExists(a, b, road.uid)) { say("Those two locations are already connected."); sections.roads(); return; }
        road[which] = value;
        rerender(null);
      }

      refreshBits();
      secRoads.appendChild(el("div", { class: "cp-row" },
        locSelect(road.a, function (v) { changeEnd("a", v); }),
        el("span", { class: "cp-arrow", text: "↔" }),
        locSelect(road.b, function (v) { changeEnd("b", v); }),
        miles,
        el("span", { class: "cp-lbl", text: "@" }), mph, el("span", { class: "cp-lbl", text: "mph" }),
        note,
        delButton("road", function () {
          model.roads = model.roads.filter(function (r) { return r.uid !== road.uid; });
          renderAll();
          say("Removed road " + locName(road.a) + " ↔ " + locName(road.b) + ".");
        })));
    });
  };

  /* --- trucks --- */

  function addTruck() {
    if (!model.locs.length) return;
    model.trucks.push({
      uid: uid("T"),
      name: nextName("truck", allNames()),
      start: model.locs[0].uid,
      slots: 1
    });
    renderAll();
    say("Added a truck at " + model.locs[0].name + " with 1 cargo slot.");
  }

  function slotText(n) {
    var out = [];
    for (var i = 1; i <= n; i++) out.push("a" + i);
    return out.join(" › ");
  }

  sections.trucks = function () {
    secTrucks.innerHTML = "";
    secTrucks.appendChild(sectionHead("Trucks", "truck", addTruck, model.locs.length ? "" : "Add a location first"));
    if (!model.trucks.length) secTrucks.appendChild(el("div", { class: "cp-empty", text: "No trucks yet." }));
    model.trucks.forEach(function (truck) {
      var slotsNote = el("span", { class: "cp-slots", text: slotText(truck.slots) });
      var slots = numInput(truck.slots, 1, 8, "", function (n) {
        truck.slots = n;
        slotsNote.textContent = slotText(n);
        renderPreview();
        scheduleCheck();
      });

      secTrucks.appendChild(el("div", { class: "cp-row" },
        nameInput(model.trucks, truck, "trucks"), el("span", { class: "cp-lbl", text: "starts at" }),
        locSelect(truck.start, function (v) { truck.start = v; renderPreview(); scheduleCheck(); }),
        el("span", { class: "cp-lbl", text: "slots" }), slots, slotsNote,
        delButton(truck.name, function () {
          model.trucks = model.trucks.filter(function (t) { return t.uid !== truck.uid; });
          renderAll();
          say("Removed " + truck.name + " and its cargo slots.");
        })));
    });
  };

  /* --- packages --- */

  function addPackage() {
    if (!model.locs.length) return;
    var from = model.locs[0].uid;
    var to = (model.locs[1] || model.locs[0]).uid;
    model.pkgs.push({
      uid: uid("P"),
      name: nextName("package", allNames()),
      from: from, to: to, deadline: null
    });
    renderAll();
    say(model.locs.length < 2 ? "Added a package – it needs a second location as destination." : "Added a package (no deadline).");
  }

  sections.pkgs = function () {
    secPkgs.innerHTML = "";
    secPkgs.appendChild(sectionHead("Packages", "package", addPackage, model.locs.length ? "" : "Add a location first"));
    if (!model.pkgs.length) secPkgs.appendChild(el("div", { class: "cp-empty", text: "No packages yet – nothing to deliver." }));
    model.pkgs.forEach(function (pkg) {
      var same = pkg.from === pkg.to;
      function changeEnd(which, v) {
        pkg[which] = v;
        if (pkg.from === pkg.to) {              // auto-fill: move the other end somewhere different
          var other = model.locs.filter(function (l) { return l.uid !== v; })[0];
          if (other) pkg[which === "from" ? "to" : "from"] = other.uid;
        }
        rerender(null);
      }

      var dlBox = el("span");
      if (pkg.deadline == null) {
        var add = el("button", { class: "cp-link", type: "button", text: "+ deadline" });
        add.addEventListener("click", function () {
          pkg.deadline = Math.min(model.horizon, 5);
          rerender(null);
        });
        dlBox.appendChild(add);
      } else {
        var bad = pkg.deadline > model.horizon;
        var flag = el("span", { class: "cp-note" + (bad ? " bad" : ""), text: bad ? "after t" + model.horizon : "" });
        var dl = numInput(pkg.deadline, 0, null, "", function (n) {
          pkg.deadline = n;
          flag.textContent = n > model.horizon ? "after t" + model.horizon : "";
          flag.className = "cp-note" + (n > model.horizon ? " bad" : "");
          renderPreview();
          scheduleCheck();
        });
        var none = el("button", { class: "cp-link", type: "button", text: "none" });
        none.title = "Remove the deadline";
        none.addEventListener("click", function () { pkg.deadline = null; rerender(null); });
        dlBox.appendChild(el("span", { class: "cp-lbl", text: "by t" }));
        dlBox.appendChild(dl);
        dlBox.appendChild(none);
        dlBox.appendChild(flag);
      }

      secPkgs.appendChild(el("div", { class: "cp-row" },
        nameInput(model.pkgs, pkg, "pkgs"),
        locSelect(pkg.from, function (v) { changeEnd("from", v); }, same),
        el("span", { class: "cp-arrow", text: "→" }),
        locSelect(pkg.to, function (v) { changeEnd("to", v); }, same),
        dlBox,
        same ? el("span", { class: "cp-note bad", text: "needs 2 locations" }) : null,
        delButton(pkg.name, function () {
          model.pkgs = model.pkgs.filter(function (p) { return p.uid !== pkg.uid; });
          renderAll();
          say("Removed " + pkg.name + " and its delivery goal.");
        })));
    });
  };

  /* --- clock --- */

  sections.clock = function () {
    secClock.innerHTML = "";
    secClock.appendChild(sectionHead("Clock"));
    var hz = numInput(model.horizon, 1, 99, "", function (n) {
      model.horizon = n;
      sections.pkgs();                          // re-flag deadlines outside the new range
      sections.anomalies();
      renderPreview();
      scheduleCheck();
    });
    secClock.appendChild(el("div", { class: "cp-row" },
      el("span", { class: "cp-lbl", text: "hours t0 – t" }), hz,
      el("span", { class: "cp-note", text: "one clock shared by all trucks" })));
  };

  /* --- anomalies (moved here from the left-hand tab) --- */

  var ab = { type: "road_closure", step: "3", pkgName: "package_new1", deadline: "5" };
  var abNewCounter = 1;
  var TYPE_LABELS = [
    ["road_closure", "Road closure"],
    ["truck_breakdown", "Truck breakdown"],
    ["new_delivery", "New delivery"],
    ["deadline_change", "Deadline change"]
  ];

  function plainSelect(options, value, onChange) {
    var s = el("select");
    options.forEach(function (o) {
      var opt = el("option", { value: o[0], text: o[1] });
      if (o[0] === value) opt.selected = true;
      s.appendChild(opt);
    });
    s.addEventListener("change", function () { onChange(s.value); });
    return s;
  }

  /* --- initial plan (Fast Downward, no anomalies, no replans) --- */

  var initialPlan = null;      // {actions: [...]} from the last preview, or null

  sections.initial = function () {
    secInitial.innerHTML = "";
    secInitial.appendChild(sectionHead("Initial plan" + (initialPlan ? " · " + initialPlan.actions.length + " actions" : "")));
    var btn = el("button", { type: "button", text: initialPlan ? "Re-plan" : "Plan with Fast Downward" });
    btn.disabled = running || lastCheck.errors.length > 0;
    btn.addEventListener("click", previewPlan);
    if (!initialPlan) {
      secInitial.appendChild(el("div", { class: "cp-empty", text: "Not planned yet – this is the blank run before any anomalies." }));
    } else {
      var ol = el("ol", { class: "plan-list" });
      initialPlan.actions.forEach(function (a, i) {
        ol.appendChild(el("li", { class: "done", text: (i + 1) + ". " + a }));
      });
      secInitial.appendChild(ol);
    }
    secInitial.appendChild(el("div", { class: "cp-row" }, btn));
  };

  function previewPlan() {
    if (running) return;
    if (lastCheck.errors.length) { say("Fix the problems listed under Checks first.", true); return; }
    running = true;
    updateRunButton();
    sections.initial();
    say("Planning the initial plan with Fast Downward (no anomalies)…", true);
    post("/api/run", { model: toApi(), preview: true, anomalies: [], seed: null
    }).then(function (data) {
      var plan = data.plans && data.plans[0];
      if (plan) { initialPlan = { actions: plan.actions }; say("Initial plan ready. Add anomalies below, then Run simulation.", true); }
      else say("No plan was found: " + ((data.summary && data.summary.failure_reason) || "see the run log."), true);
    }).catch(function (e) {
      say("Planning failed: " + e.message, true);
    }).then(function () {
      running = false;
      updateRunButton();
      sections.initial();
    });
  }

  sections.anomalies = function () {
    secAnom.innerHTML = "";
    secAnom.appendChild(sectionHead("Anomalies (optional)"));

    // scheduled list
    if (!anomalies.length) secAnom.appendChild(el("div", { class: "cp-empty", text: "None scheduled – the plan runs undisturbed." }));
    anomalies.forEach(function (a, idx) {
      secAnom.appendChild(el("div", { class: "cp-row" },
        el("span", { class: "cp-anom", text: anomalyText(a) }),
        delButton("anomaly", function () { anomalies.splice(idx, 1); rerender(null); })));
    });

    // random anomalies
    var seedIn = el("input", { type: "text", class: "id", placeholder: "seed", value: seed });
    seedIn.style.width = "70px";
    seedIn.addEventListener("input", function () {
      var v = seedIn.value.trim();
      if (v && !/^\d+$/.test(v)) { seedIn.classList.add("bad"); return; }
      seedIn.classList.remove("bad");
      seed = v;
    });
    secAnom.appendChild(el("div", { class: "cp-row" },
      el("span", { class: "cp-lbl", text: "seed" }), seedIn));

    // builder
    var err = el("div", { class: "cp-note bad" });
    var fields = el("div", { class: "cp-row" });
    var stepIn = el("input", { type: "text", class: "id", value: ab.step, inputmode: "numeric" });
    stepIn.style.width = "44px";
    stepIn.addEventListener("input", function () { ab.step = stepIn.value.trim(); });

    var typeSel = plainSelect(TYPE_LABELS, ab.type, function (v) { ab.type = v; sections.anomalies(); });
    typeSel.style.maxWidth = "130px";

    var pick = {};                                   // current builder choices (read on [Add])
    if (ab.type === "road_closure") {
      var roadOpts = model.roads.map(function (r) { return [r.uid, locName(r.a) + " ↔ " + locName(r.b) + " (" + roadMiles(r) + " mi)"]; });
      pick.road = plainSelect(roadOpts, roadOpts.length ? roadOpts[0][0] : "", function () {});
      pick.road.style.maxWidth = "190px";
      fields.appendChild(pick.road);
    } else if (ab.type === "truck_breakdown") {
      pick.truck = plainSelect(model.trucks.map(function (t) { return [t.uid, t.name]; }), "", function () {});
      fields.appendChild(pick.truck);
    } else if (ab.type === "new_delivery") {
      pick.name = el("input", { type: "text", class: "id", value: ab.pkgName });
      pick.name.style.width = "110px";
      pick.name.addEventListener("input", function () { ab.pkgName = pick.name.value; });
      var locOpts = model.locs.map(function (l) { return [l.uid, l.name]; });
      pick.from = plainSelect(locOpts, locOpts.length ? locOpts[0][0] : "", function () {});
      pick.to = plainSelect(locOpts, locOpts.length > 1 ? locOpts[1][0] : "", function () {});
      fields.appendChild(pick.name);
      fields.appendChild(pick.from);
      fields.appendChild(el("span", { class: "cp-arrow", text: "→" }));
      fields.appendChild(pick.to);
    } else {
      pick.pkg = plainSelect(model.pkgs.map(function (p) { return [p.uid, p.name]; }), "", function () {});
      pick.dl = el("input", { type: "text", class: "id", value: ab.deadline, inputmode: "numeric" });
      pick.dl.style.width = "44px";
      pick.dl.addEventListener("input", function () { ab.deadline = pick.dl.value.trim(); });
      fields.appendChild(pick.pkg);
      fields.appendChild(el("span", { class: "cp-lbl", text: "new deadline t" }));
      fields.appendChild(pick.dl);
    }

    var addBtn = el("button", { class: "cp-add", type: "button", text: "[+] add anomaly" });
    addBtn.addEventListener("click", function () {
      err.textContent = "";
      var step = String(ab.step);
      if (!/^\d+$/.test(step) || Number(step) < 1) { err.textContent = "Step must be a whole number, 1 or more."; return; }
      if (anomalies.some(function (a) { return a.step === Number(step); })) { err.textContent = "Step " + step + " already has an anomaly."; return; }
      var a = { type: ab.type, step: Number(step) };
      if (ab.type === "road_closure") {
        if (!pick.road.value) { err.textContent = "Add a road first."; return; }
        a.road = pick.road.value;
      } else if (ab.type === "truck_breakdown") {
        if (model.trucks.length < 2) { err.textContent = "Needs at least 2 trucks: the last truck cannot break down."; return; }
        a.truck = pick.truck.value;
      } else if (ab.type === "new_delivery") {
        var nm = ab.pkgName.trim();
        if (!/^[a-z][a-z0-9_]*$/.test(nm) || /^[tacds]\d+$/.test(nm)) { err.textContent = "Package name: lowercase letters, digits and _ (start with a letter)."; return; }
        if (allNames().indexOf(nm) !== -1 || anomalies.some(function (x) { return x.pkgName === nm; })) { err.textContent = "The name " + nm + " is already used."; return; }
        if (pick.from.value === pick.to.value) { err.textContent = "From and To must be different locations."; return; }
        a.pkgName = nm; a.from = pick.from.value; a.to = pick.to.value;
        abNewCounter += 1;
        ab.pkgName = "package_new" + abNewCounter;
      } else {
        if (!pick.pkg.value) { err.textContent = "Add a package first."; return; }
        var d = String(ab.deadline);
        if (!/^\d+$/.test(d) || Number(d) > model.horizon) { err.textContent = "Deadline must be between 0 and " + model.horizon + "."; return; }
        a.pkg = pick.pkg.value; a.deadline = Number(d);
      }
      anomalies.push(a);
      anomalies.sort(function (p, q) { return p.step - q.step; });
      rerender(null);
    });

    secAnom.appendChild(el("div", { class: "cp-row" },
      el("span", { class: "cp-lbl", text: "add:" }), typeSel,
      el("span", { class: "cp-lbl", text: "at step" }), stepIn));
    secAnom.appendChild(fields);
    secAnom.appendChild(el("div", { class: "cp-row" }, addBtn, err));
  };

  /* --- preview + summary --- */

  var svgNS = "http://www.w3.org/2000/svg";
  var svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("id", "cp-preview");
  svg.setAttribute("viewBox", "0 0 400 120");
  var summary = el("div", { id: "cp-summary" });

  sections.preview = function () {
    secPreview.innerHTML = "";
    secPreview.appendChild(sectionHead("Preview"));
    secPreview.appendChild(svg);
    secPreview.appendChild(summary);
  };

  function svgEl(tag, attrs, text) {
    var n = document.createElementNS(svgNS, tag);
    Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    if (text != null) n.textContent = text;
    return n;
  }

  function renderPreview() {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var locs = model.locs;
    if (locs.length) {
      var xs = locs.map(function (l) { return l.x; }), ys = locs.map(function (l) { return l.y; });
      var minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs);
      var minY = Math.min.apply(null, ys), maxY = Math.max.apply(null, ys);
      var spanX = Math.max(1, maxX - minX), spanY = Math.max(1, maxY - minY);
      var scale = Math.min(300 / spanX, 70 / spanY);
      var offX = 200 - (spanX * scale) / 2, offY = 60 - (spanY * scale) / 2;
      var pos = function (l) { return [offX + (l.x - minX) * scale, offY + (l.y - minY) * scale]; };

      model.roads.forEach(function (r) {
        var a = byUid(locs, r.a), b = byUid(locs, r.b);
        if (!a || !b) return;
        var pa = pos(a), pb = pos(b);
        svg.appendChild(svgEl("line", { x1: pa[0], y1: pa[1], x2: pb[0], y2: pb[1], stroke: "#5d6d7e", "stroke-width": 2 }));
        svg.appendChild(svgEl("text", {
          x: (pa[0] + pb[0]) / 2, y: (pa[1] + pb[1]) / 2 - 4, fill: "#8a8a8a",
          "font-size": 8, "text-anchor": "middle"
        }, roadMiles(r) + " mi · " + roadHours(r) + " h"));
      });
      locs.forEach(function (l) {
        var p = pos(l);
        svg.appendChild(svgEl("circle", { cx: p[0], cy: p[1], r: 9, fill: "#2c3e50", stroke: "#85c1e9", "stroke-width": 1.5 }));
        svg.appendChild(svgEl("text", {
          x: p[0], y: p[1] + 3, fill: "#ecf0f1", "font-size": 8, "text-anchor": "middle"
        }, l.name));
      });
    } else {
      svg.appendChild(svgEl("text", { x: 200, y: 64, fill: "#777", "font-size": 11, "text-anchor": "middle" }, "empty map"));
    }

    var plural = function (n, w) { return n + " " + w + (n === 1 ? "" : "s"); };
    summary.textContent =
      plural(locs.length, "location") + " · " + plural(model.roads.length, "road") +
      " · " + plural(model.trucks.length, "truck") + " · " + plural(model.pkgs.length, "package") +
      " · " + plural(anomalies.length, "anomaly").replace("anomalys", "anomalies");
  }

  /* --- checks + the .pddl text to confirm --- */

  var checksList = el("div", { id: "cp-checks" });
  var previewBox = el("details", { id: "cp-pddl" });
  var previewPre = el("pre");
  previewBox.appendChild(el("summary", { text: "The .pddl that will be saved and run" }));
  previewBox.appendChild(previewPre);

  sections.checks = function () {
    secChecks.innerHTML = "";
    secChecks.appendChild(sectionHead("Checks"));
    secChecks.appendChild(checksList);
    secChecks.appendChild(previewBox);
    renderChecks();
  };

  function renderChecks() {
    checksList.innerHTML = "";
    lastCheck.errors.forEach(function (t) { checksList.appendChild(el("div", { class: "cp-chk bad", text: "✕ " + t })); });
    lastCheck.warnings.forEach(function (t) { checksList.appendChild(el("div", { class: "cp-chk warn", text: "⚠ " + t })); });
    (lastCheck.notes || []).forEach(function (t) { checksList.appendChild(el("div", { class: "cp-chk note", text: "ℹ " + t })); });
    if (!lastCheck.errors.length && !lastCheck.warnings.length && !(lastCheck.notes || []).length) {
      checksList.appendChild(el("div", { class: "cp-chk ok", text: lastCheck.text ? "✓ Ready to save or run." : "Checking…" }));
    }
    previewPre.textContent = lastCheck.text || "";
    updateRunButton();
  }

  /* ----------------------------------------------------------------- start */

  model = defaults();
  anomalies = [];
  renderAll();

  window.CreateProblem = { loadText: loadText, open: openPanel };
})();
