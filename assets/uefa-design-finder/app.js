// League-phase design finder. Static page: data in data/*.json, exact solving with MiniZinc (WebAssembly).
import * as MiniZinc from "https://cdn.jsdelivr.net/npm/minizinc@4.5.2/dist/minizinc.mjs";
import cytoscape from "https://cdn.jsdelivr.net/npm/cytoscape@3.30.4/dist/cytoscape.esm.min.mjs";

const $ = (id) => document.getElementById(id);
const FORMAT = { ucl: { pots: 4, size: 9, r: 2, floor: 6 }, uecl: { pots: 6, size: 6, r: 1, floor: 5 } };
const UEFA_BANNED = [["Armenia", "Azerbaijan"], ["Gibraltar", "Spain"], ["Kosovo", "Bosnia and Herzegovina"],
  ["Kosovo", "Serbia"], ["Kosovo", "Russia"], ["Russia", "Ukraine"], ["Belarus", "Ukraine"]];
const PALETTE = ["#2a78d6", "#eb6834", "#1f8a4c", "#8e44ad", "#c0392b", "#b8860b", "#0e7c86", "#d6338a", "#5d6d7e", "#7a5c3a"];
const SINGLE = "#b5b3ad";
const POT_SHAPE = ["ellipse", "round-rectangle", "triangle", "diamond", "pentagon", "hexagon"];
const WORKERS = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));

const state = { real: null, userLayout: null, format: "ucl", assocs: [], teams: [], fields: [], designs: {}, results: [], running: false,
                cancel: [], selected: null, cy: null };

// ------------------------------------------------------------------------------------------ field editing
function fmt() { return FORMAT[state.format]; }

function setField(teams, format) {
  state.format = format;
  $("format").value = format;
  const by = new Map();
  for (const t of teams) {
    if (!by.has(t.association)) by.set(t.association, Array(fmt().pots).fill(0));
    by.get(t.association)[t.pot - 1] += 1;
  }
  state.assocs = [...by.entries()].map(([name, counts]) => ({ name, counts }));
  sortAssocs();
  state.teams = teams.map((t) => ({ ...t }));
  renderGrid();
}

function sortAssocs() {
  state.assocs.sort((a, b) => total(b) - total(a) || a.name.localeCompare(b.name));
}
const total = (a) => a.counts.reduce((x, y) => x + y, 0);

function syncTeams() {
  // keep existing club names per (association, pot); add or drop generic ones to match the grid
  const keep = new Map();
  for (const t of state.teams) {
    const k = `${t.association}|${t.pot}`;
    if (!keep.has(k)) keep.set(k, []);
    keep.get(k).push(t.name);
  }
  const teams = [];
  for (const a of state.assocs) {
    a.counts.forEach((c, p) => {
      const names = keep.get(`${a.name}|${p + 1}`) || [];
      for (let i = 0; i < c; i++) teams.push({ name: names[i] || `${a.name} ${p + 1}.${i + 1}`, association: a.name, pot: p + 1 });
    });
  }
  state.teams = teams;
}

function renderGrid() {
  const P = fmt().pots, S = fmt().size, free = $("freePots").checked;
  $("potSizeHint").textContent = S;
  const g = $("grid");
  let h = "<thead><tr><th>Association</th>";
  for (let p = 1; p <= P; p++) h += `<th>Pot ${p}</th>`;
  h += "<th>Total</th><th></th></tr></thead><tbody>";
  state.assocs.forEach((a, i) => {
    h += `<tr><td><input type="text" data-i="${i}" data-k="name" value="${escapeHtml(a.name)}" aria-label="association name"></td>`;
    for (let p = 0; p < P; p++)
      h += `<td><input type="number" min="0" max="${S}" data-i="${i}" data-p="${p}" value="${a.counts[p] || 0}" ${free ? 'title="pots are free"' : ""} aria-label="pot ${p + 1}"></td>`;
    h += `<td>${total(a)}</td><td><button type="button" data-del="${i}" aria-label="remove">✕</button></td></tr>`;
  });
  const col = Array.from({ length: P }, (_, p) => state.assocs.reduce((s, a) => s + (a.counts[p] || 0), 0));
  const all = col.reduce((x, y) => x + y, 0);
  h += "</tbody><tfoot><tr><td>Total</td>";
  col.forEach((c) => (h += `<td class="${!free && c !== S ? "bad" : ""}">${c}</td>`));
  h += `<td class="${all !== 36 ? "bad" : ""}">${all}</td><td></td></tr></tfoot>`;
  g.innerHTML = h;
  g.querySelectorAll("tbody input").forEach((el) => (el.style.opacity = free && el.dataset.p ? 0.55 : 1));
  validate();
}

function validate() {
  const P = fmt().pots, S = fmt().size, free = $("freePots").checked;
  const msgs = [];
  const all = state.assocs.reduce((s, a) => s + total(a), 0);
  if (all !== 36) msgs.push(`the field has ${all} clubs, not 36`);
  if (!free) for (let p = 0; p < P; p++) {
    const c = state.assocs.reduce((s, a) => s + (a.counts[p] || 0), 0);
    if (c !== S) msgs.push(`pot ${p + 1} has ${c} clubs, not ${S}`);
  }
  const names = state.assocs.map((a) => a.name.trim());
  if (names.some((n) => !n)) msgs.push("every association needs a name");
  if (new Set(names).size !== names.length) msgs.push("association names must be different");
  const big = state.assocs.filter((a) => total(a) > 7);
  if (big.length) msgs.push(`${big[0].name} has more than 7 clubs, which no valid draw allows`);
  const warn = free ? [] : potConflicts();
  const el = $("gridStatus");
  el.textContent = msgs.length ? "Fix: " + msgs.join("; ") + "." :
    warn.length ? "No valid draw can exist for this pot placement: " + warn.join("; ") + "." :
    `${state.assocs.length} associations, 36 clubs. Ready.`;
  el.className = "status " + (msgs.length || warn.length ? "err" : "ok");
  $("run").disabled = !!msgs.length || state.running;
  renderFlags();
  return !msgs.length;
}

// Is this association-size profile one a league phase can have? Checked separately for the Champions League and the
// Europa League against the exact enumeration of the 2024-27 access lists (data/realistic.json): the exact profile, and
// the weaker test on the sizes of three or more clubs.
function renderFlags() {
  const el = $("realFlags");
  if (!state.real || state.format !== "ucl") { el.innerHTML = state.format === "uecl" ? '<p class="hint">The realistic-profile check covers the Champions and Europa League only.</p>' : ""; return; }
  const sizes = state.assocs.map(total).filter((x) => x > 0).sort((a, b) => b - a);
  if (sizes.reduce((x, y) => x + y, 0) !== 36) { el.innerHTML = ""; return; }
  const key = sizes.join("-"), big = sizes.filter((x) => x >= 3), pat = big.join(",");
  const line = (comp) => {
    const R = state.real[comp];
    const exact = R.profiles.includes(key);
    const okPattern = R.patterns.some((p) => p.join(",") === pat);
    const shown = big.length ? big.join(", ") : "none";
    if (exact) return `<div class="flag ok"><b>${R.name}</b><span>✔ Realistic: this exact profile can occur in the 2024–27 access list.</span></div>`;
    if (okPattern) return `<div class="flag warn"><b>${R.name}</b><span>⚠ Not an access-list profile: the sizes of three or more clubs (${shown}) can occur, but this exact profile does not appear in the enumeration.</span></div>`;
    return `<div class="flag err"><b>${R.name}</b><span>✘ Not realistic: sizes of three or more clubs of (${shown}) cannot occur in a ${R.name} league phase (${R.patterns.length} patterns can).</span></div>`;
  };
  el.innerHTML = line("ucl") + line("uel");
}

// Simple counting obstructions for one association (necessary conditions; the exact check runs before the search).
function potConflicts() {
  const { pots: P, size: S, r } = fmt(), cap = +$("cap").value, out = [];
  for (const a of state.assocs) {
    const c = a.counts.map((x) => x || 0);
    c.forEach((x, p) => {
      // its x clubs in pot p need r opponents each inside pot p, from the S - x other clubs, which take at most r each
      if (x * r > (S - x) * r) out.push(`${a.name} has ${x} clubs in pot ${p + 1}; each needs ${r} pot-${p + 1} opponents from another association, but only ${S - x} such clubs are there`);
    });
    for (let p = 0; p < P; p++) for (let q = p + 1; q < P; q++)
      if (c[p] + c[q] > S) out.push(`${a.name} has ${c[p] + c[q]} clubs in pots ${p + 1} and ${q + 1} together, more than ${S}`);
    if (P === 4 && r === 2 && cap === 2) {          // Guyon et al., Prop. C.1 (one association, 4 pots, 2 opponents per pot, cap 2)
      const n = [...c].sort((x, y) => y - x), rest = n[1] + n[2] + n[3];
      if (n[0] <= 4 && ((n[0] === 4 && rest >= 2) || (n[0] === 3 && rest >= 4) || n.join() === "2,2,2,2"))
        out.push(`${a.name}'s split ${c.join("/")} across the pots is impossible with a country cap of 2 (Guyon et al., Prop. C.1)`);
    }
  }
  return out;
}

function onGridInput(e) {
  const el = e.target, i = +el.dataset.i;
  if (el.dataset.k === "name") {
    const old = state.assocs[i].name;
    state.assocs[i].name = el.value;
    state.teams.forEach((t) => { if (t.association === old) t.association = el.value; });
    validate();
    return;
  }
  if (el.dataset.p !== undefined) {
    state.assocs[i].counts[+el.dataset.p] = Math.max(0, parseInt(el.value || "0", 10) || 0);
    syncTeams();
    renderGridKeepFocus(el);
  }
}

function renderGridKeepFocus(el) {
  const sel = `input[data-i="${el.dataset.i}"][data-p="${el.dataset.p}"]`;
  renderGrid();
  const n = $("grid").querySelector(sel);
  if (n) { n.focus(); n.select(); }
}

// ------------------------------------------------------------------------------------------ CSV
function parseCsv(text) {
  const rows = text.trim().split(/\r?\n/).map((l) => l.split(",").map((x) => x.trim()));
  if (!rows.length) throw new Error("empty CSV");
  const head = rows[0].map((x) => x.toLowerCase());
  const iN = head.indexOf("name"), iA = head.indexOf("association"), iP = head.indexOf("pot");
  if (iN < 0 || iA < 0 || iP < 0) throw new Error("header must contain name, association, pot");
  const teams = rows.slice(1).filter((r) => r.length > 2).map((r) => ({ name: r[iN], association: r[iA], pot: parseInt(r[iP], 10) }));
  const maxPot = Math.max(...teams.map((t) => t.pot));
  return { teams, format: maxPot > 4 ? "uecl" : "ucl" };
}

function toCsv() {
  return "name,association,pot\n" + state.teams.map((t) => `${t.name},${t.association},${t.pot}`).join("\n");
}

// ------------------------------------------------------------------------------------------ solver model
const MODEL_COMMON = `
constraint forall(v in 1..36, p in 1..P)( sum(u in nb[v])(bool2int(pot[u] = p)) = R );
constraint forall(e in 1..E)( assoc[eu[e]] != assoc[ev[e]] );
constraint forall(v in 1..36, a in 1..A where asize[a] > CAP)( sum(u in nb[v])(bool2int(assoc[u] = a)) <= CAP );
constraint forall(e in 1..E, k in 1..B)( not ((assoc[eu[e]] = ba[k] /\\ assoc[ev[e]] = bb[k]) \\/ (assoc[eu[e]] = bb[k] /\\ assoc[ev[e]] = ba[k])) );
constraint assoc[1] = 1;   % every position is equivalent, so a club of the largest association may sit at position 1
`;
const MODEL_HEAD = `include "globals.mzn";
int: P; int: R; int: CAP; int: A; int: E; int: B;
array[1..A] of int: asize;
array[1..E] of int: eu; array[1..E] of int: ev;
array[1..36] of set of int: nb;
array[1..B] of int: ba; array[1..B] of int: bb;
`;
const MODEL_FIXED = MODEL_HEAD + `int: T;
array[1..T] of int: tpot; array[1..T] of int: tassoc; array[1..T] of int: tcount;
array[1..36] of var 1..T: t;
array[1..36] of var 1..A: assoc = [tassoc[t[v]] | v in 1..36];
array[1..36] of var 1..P: pot = [tpot[t[v]] | v in 1..36];
constraint global_cardinality(t, [i | i in 1..T], tcount);
` + MODEL_COMMON + `solve satisfy;
output ["{\\"t\\": \\(t)}"];
`;
const MODEL_FREE = MODEL_HEAD + `
array[1..36] of var 1..A: assoc;
array[1..36] of var 1..P: pot;
constraint global_cardinality(assoc, [a | a in 1..A], asize);
constraint global_cardinality(pot, [p | p in 1..P], [36 div P | p in 1..P]);
` + MODEL_COMMON + `solve satisfy;
output ["{\\"assoc\\": \\(assoc), \\"pot\\": \\(pot)}"];
`;

const MODEL_ANY = `
int: P; int: R; int: CAP; int: A; int: B;
array[1..36] of int: pot; array[1..36] of int: assoc; array[1..A] of int: asize;
array[1..B] of int: ba; array[1..B] of int: bb;
array[1..36, 1..36] of var bool: x;
constraint forall(i, j in 1..36 where i < j)( x[i,j] = x[j,i] );
constraint forall(i in 1..36)( not x[i,i] );
constraint forall(i, j in 1..36 where i < j /\\ assoc[i] = assoc[j])( not x[i,j] );
constraint forall(i in 1..36, p in 1..P)( sum(j in 1..36 where pot[j] = p)(bool2int(x[i,j])) = R );
constraint forall(i in 1..36, a in 1..A where a != assoc[i] /\\ asize[a] > CAP)( sum(j in 1..36 where assoc[j] = a)(bool2int(x[i,j])) <= CAP );
constraint forall(i, j in 1..36, k in 1..B where i < j /\\ ((assoc[i] = ba[k] /\\ assoc[j] = bb[k]) \\/ (assoc[i] = bb[k] /\\ assoc[j] = ba[k])))( not x[i,j] );
solve satisfy;
output ["ok"];
`;

function anyDraw(opts) {
  // Is there ANY valid draw for this field (not necessarily a Cayley design)?
  const F = fmt();
  const names = state.assocs.map((a) => a.name.trim());
  const clubs = [];
  state.assocs.forEach((a, ai) => a.counts.forEach((c, p) => { for (let k = 0; k < c; k++) clubs.push({ assoc: ai + 1, pot: p + 1 }); }));
  const ban = opts.banned ? UEFA_BANNED.filter(([a, b]) => names.includes(a) && names.includes(b)) : [];
  const model = new MiniZinc.Model();
  model.addFile("any.mzn", MODEL_ANY);
  model.addJson({ P: F.pots, R: F.r, CAP: opts.cap, A: names.length, B: ban.length, pot: clubs.map((c) => c.pot),
    assoc: clubs.map((c) => c.assoc), asize: state.assocs.map(total),
    ba: ban.map(([a]) => names.indexOf(a) + 1), bb: ban.map(([, b]) => names.indexOf(b) + 1) });
  const run = model.solve({ options: { solver: opts.solver, "time-limit": 60000 } });
  state.cancel.push(() => run.cancel());
  return Promise.resolve(run).then((res) => res.status === "UNSATISFIABLE" ? "none" :
    (res.status === "SATISFIED" || res.status === "ALL_SOLUTIONS") ? "exists" : "unknown").catch(() => "unknown");
}

function problemData(design, opts) {
  const F = fmt();
  const assocs = state.assocs.map((a) => ({ name: a.name.trim(), size: total(a), counts: a.counts }));
  assocs.sort((a, b) => b.size - a.size);                       // association 1 is the largest
  const idx = new Map(assocs.map((a, i) => [a.name, i + 1]));
  const nb = Array.from({ length: 36 }, () => []);
  const eu = [], ev = [];
  for (let i = 0; i < design.edges.length; i += 2) {
    const u = design.edges[i], v = design.edges[i + 1];
    eu.push(u + 1); ev.push(v + 1); nb[u].push(v + 1); nb[v].push(u + 1);
  }
  const ban = opts.banned ? UEFA_BANNED.filter(([a, b]) => idx.has(a) && idx.has(b)) : [];
  const d = { P: F.pots, R: F.r, CAP: opts.cap, A: assocs.length, E: eu.length, B: ban.length,
    asize: assocs.map((a) => a.size), eu, ev, nb: nb.map((s) => ({ set: s })),
    ba: ban.map(([a]) => idx.get(a)), bb: ban.map(([, b]) => idx.get(b)) };
  const types = [];
  if (!opts.free) {
    assocs.forEach((a, ai) => a.counts.forEach((c, p) => { if (c > 0) types.push({ assoc: ai + 1, pot: p + 1, count: c, name: a.name }); }));
    Object.assign(d, { T: types.length, tpot: types.map((x) => x.pot), tassoc: types.map((x) => x.assoc), tcount: types.map((x) => x.count) });
  }
  return { data: d, assocs, types };
}

function solveDesign(design, opts) {
  const { data, assocs, types } = problemData(design, opts);
  const model = new MiniZinc.Model();
  model.addFile("seat.mzn", opts.free ? MODEL_FREE : MODEL_FIXED);
  model.addJson(data);
  const t0 = performance.now();
  const run = model.solve({ options: { solver: opts.solver, "time-limit": opts.timeLimit * 1000 } });
  state.cancel.push(() => run.cancel());
  return Promise.resolve(run).then((res) => {   // the solve handle is thenable but its then() returns nothing
    const secs = (performance.now() - t0) / 1000;
    const st = res.status;
    if ((st === "SATISFIED" || st === "OPTIMAL_SOLUTION" || st === "ALL_SOLUTIONS") && res.solution) {
      const out = JSON.parse(res.solution.output.default || res.solution.output.raw || "{}");
      return { status: "fits", secs, seating: decode(out, assocs, types, opts.free) };
    }
    if (st === "UNSATISFIABLE") return { status: "no", secs };
    return { status: "unknown", secs };
  }).catch((e) => ({ status: "error", secs: (performance.now() - t0) / 1000, error: String(e) }));
}

function decode(out, assocs, types, free) {
  // returns positions 0..35 -> {name, association, pot}
  if (free) {
    const used = new Map();
    return out.assoc.map((a, v) => {
      const name = assocs[a - 1].name, k = (used.get(name) || 0) + 1;
      used.set(name, k);
      return { name: `${name} ${k}`, association: name, pot: out.pot[v] };
    });
  }
  const pools = new Map();
  for (const t of state.teams) {
    const k = `${t.association.trim()}|${t.pot}`;
    if (!pools.has(k)) pools.set(k, []);
    pools.get(k).push(t.name);
  }
  return out.t.map((ti) => {
    const ty = types[ti - 1], k = `${ty.name}|${ty.pot}`;
    return { name: (pools.get(k) || []).shift() || ty.name, association: ty.name, pot: ty.pot };
  });
}

// ------------------------------------------------------------------------------------------ search
async function loadDesigns(format, which) {
  const file = format === "uecl" ? "designs-uecl.json" : which === "all" ? "designs-ucl-all.json" : "designs-ucl.json";
  if (!state.designs[file]) state.designs[file] = await (await fetch(`data/${file}`)).json();
  return state.designs[file];
}

async function runSearch() {
  if (!validate()) return;
  syncTeams();
  const opts = { cap: +$("cap").value, banned: $("banned").checked, free: $("freePots").checked,
    timeLimit: +$("timeLimit").value, solver: $("solver").value, stop: +$("stopAfter").value };
  const designs = await loadDesigns(state.format, $("candidates").value);
  state.results = designs.map((d) => ({ design: d, status: "queued" }));
  state.running = true; state.cancel = []; state.selected = null;
  $("run").disabled = true; $("stop").disabled = false; $("vizSection").hidden = true; $("split").classList.remove("has-viz");
  renderResults();
  state.anyDraw = null;
  if (!opts.free) {
    $("progress").textContent = "Checking whether any valid draw exists for this field…";
    state.anyDraw = await anyDraw(opts);
    if (state.anyDraw === "none") {
      state.results.forEach((r) => (r.status = "skipped"));
      renderResults();
      state.running = false; $("stop").disabled = true; validate();
      $("progress").textContent = "No valid draw exists for this field under these rules (exact check), so no design can fit. "
        + "Change the pot placement" + (opts.cap === 2 ? " or allow a country cap of 3." : ".");
      $("progress").className = "status err";
      return;
    }
  }
  $("progress").className = "status";
  $("progress").textContent = "Loading the solver…";
  let next = 0, fits = 0, done = 0;
  const worker = async () => {
    while (state.running && next < state.results.length) {
      const r = state.results[next++];
      r.status = "running"; renderResults();
      const out = await solveDesign(r.design, opts);
      Object.assign(r, out);
      done += 1; if (out.status === "fits") fits += 1;
      $("progress").textContent = `${done} of ${state.results.length} designs checked, ${fits} fit.`;
      renderResults();
      if (opts.stop && fits >= opts.stop) stopSearch(false);
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  finishSearch(fits, done);
}

function stopSearch(manual = true) {
  state.running = false;
  if (manual) state.cancel.forEach((c) => { try { c(); } catch (_) {} });
  state.results.forEach((r) => { if (r.status === "queued") r.status = "skipped"; });
  renderResults();
}

function finishSearch(fits, done) {
  state.running = false;
  $("stop").disabled = true;
  validate();
  const tail = fits ? "Click a fitting design to see its schedule." :
    (state.anyDraw === "exists" ? "Valid draws exist for this field, but no Cayley design fits it. " : "No design fits. ")
    + "Try a country cap of 3, all designs, or a longer time limit.";
  $("progress").textContent = `${done} of ${state.results.length} designs checked, ${fits} fit. ${tail}`;
  const first = state.results.find((r) => r.status === "fits");
  if (first) showDesign(first);
}

function renderResults() {
  const floor = fmt().floor;
  let rank = 0;
  const label = { queued: "", running: "solving…", skipped: "not checked", fits: "✓ fits", no: "✗ cannot", unknown: "? time limit", error: "error" };
  const cls = { fits: "yes", no: "no", unknown: "unk", error: "no" };
  $("results").querySelector("tbody").innerHTML = state.results.map((r, i) => {
    const d = r.design, ok = r.status === "fits";
    if (ok) rank += 1;
    return `<tr data-i="${i}" class="${ok ? "fits" : ""} ${state.selected === i ? "selected" : ""}">
      <td>${ok ? rank : ""}</td><td>${escapeHtml(d.name)}</td><td>${d.triangle_free ? "yes" : "no"}</td>
      <td>${d.D5}${d.D5 === floor ? " ●" : ""}</td><td>${d.at_D5.toLocaleString()}</td><td>${d.D6 ?? "–"}</td>
      <td class="${cls[r.status] || ""}" title="${escapeHtml(r.error || "")}">${label[r.status] || r.status}</td>
      <td>${r.secs != null ? r.secs.toFixed(1) + " s" : ""}</td></tr>`;
  }).join("");
}

// ------------------------------------------------------------------------------------------ visualisation
const GEN_COLORS = ["#2a78d6", "#eb6834", "#1f8a4c", "#8e44ad", "#b8860b", "#d6338a"];

function densestAll(adj) {
  // every five-position group with the maximum number of internal matches
  let best = -1, sets = [];
  for (let a = 0; a < 36; a++) for (let b = a + 1; b < 36; b++) {
    const ab = adj[a][b];
    for (let c = b + 1; c < 36; c++) {
      const abc = ab + adj[a][c] + adj[b][c];
      for (let d = c + 1; d < 36; d++) {
        const abcd = abc + adj[a][d] + adj[b][d] + adj[c][d];
        for (let e = d + 1; e < 36; e++) {
          const m = abcd + adj[a][e] + adj[b][e] + adj[c][e] + adj[d][e];
          if (m > best) { best = m; sets = []; }
          if (m === best) sets.push([a, b, c, d, e]);
        }
      }
    }
  }
  const per = Array(36).fill(0);
  sets.forEach((g) => g.forEach((v) => (per[v] += 1)));
  return { best, sets, per };
}

function structureLabel(d) {
  if (d.layout === "ring") return "Circulant: position i at angle i";
  if (d.layout === "tworing") return "Cayley graph of Z18×Z2: two rings";
  return "Positions 0–35 in a circle";
}

function showDesign(r) {
  state.selected = state.results.indexOf(r);
  renderResults();
  const d = r.design, seat = r.seating;
  const adj = Array.from({ length: 36 }, () => Array(36).fill(0));
  const pairs = [];
  for (let i = 0; i < d.edges.length; i += 2) {
    const u = d.edges[i], v = d.edges[i + 1];
    adj[u][v] = adj[v][u] = 1; pairs.push([u, v]);
  }
  const dense = densestAll(adj);
  const sizes = new Map();
  seat.forEach((s) => sizes.set(s.association, (sizes.get(s.association) || 0) + 1));
  const multi = [...sizes.entries()].filter(([, c]) => c > 1).sort((a, b) => b[1] - a[1]).map(([n]) => n);
  const color = (a) => (multi.indexOf(a) >= 0 ? PALETTE[multi.indexOf(a) % PALETTE.length] : SINGLE);
  const shortName = (s) => (s.length > 14 ? s.slice(0, 13) + "…" : s);

  // layout choices depend on the design
  const lay = $("layout"), prev = lay.value;
  const hasRings = !!(d.pos && d.rings), isCayleyLayout = d.layout === "ring" || d.layout === "tworing";
  lay.innerHTML = `<option value="structure">${structureLabel(d)}</option>`
    + (hasRings ? `<option value="rings">${d.rings.k} rings of ${d.rings.L}: turning a ring by one step is a symmetry</option>` : "")
    + `<option value="pot">Grouped by pot</option>`;
  // default: the circulant ring (or the Conference League's two rings) for Cayley designs with a layout of their own,
  // the rings layout for every other design; a layout the reader picked is kept from design to design
  const dflt = isCayleyLayout || !hasRings ? "structure" : "rings";
  lay.value = state.userLayout && [...lay.options].some((o) => o.value === state.userLayout) ? state.userLayout : dflt;
  $("genBox").hidden = !d.gen_of_edge;
  const pos = layoutPositions(lay.value, seat, d);
  const els = [];
  seat.forEach((s, v) => els.push({ data: { id: `v${v}`, label: shortName(s.name), full: s.name, assoc: s.association, pot: s.pot, color: color(s.association), shape: POT_SHAPE[s.pot - 1], posn: v }, position: pos[v] }));
  pairs.forEach(([u, v], k) => els.push({ data: { id: `e${k}`, source: `v${u}`, target: `v${v}`,
    gcolor: d.gen_of_edge ? GEN_COLORS[d.gen_of_edge[k] % GEN_COLORS.length] : "#999", gen: d.gen_of_edge ? d.gens[d.gen_of_edge[k]] : "" } }));

  $("vizSection").hidden = false;                // the container must be visible before cytoscape measures it
  $("split").classList.add("has-viz");           // schedule beside the list
  if (state.cy) state.cy.destroy();
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  state.cy = cytoscape({
    container: $("cy"), elements: els, layout: { name: "preset", fit: true, padding: 30 },
    style: [
      { selector: "node", style: { "background-color": "data(color)", shape: "data(shape)", width: 16, height: 16, label: "data(label)", "font-size": 9, color: dark ? "#ecebe7" : "#1d1d1b", "text-valign": "bottom", "text-margin-y": 3, "border-width": 1.5, "border-color": dark ? "#1f1f1d" : "#ffffff" } },
      { selector: "edge", style: { width: 0.8, "line-color": dark ? "#4a4945" : "#d5d3ce", "curve-style": "straight", opacity: 0.85 } },
      { selector: "edge.gencol", style: { "line-color": "data(gcolor)", width: 1.1, opacity: 0.75 } },
      { selector: ".dense", style: { "line-color": "#eb6834", width: 2.8, opacity: 1, "z-index": 9 } },
      { selector: "node.dense", style: { width: 22, height: 22, "border-color": "#eb6834", "border-width": 3 } },
      { selector: ".focus", style: { "line-color": "#2a78d6", width: 2.2, opacity: 1, "z-index": 10 } },
      { selector: "node.focus", style: { "border-color": "#2a78d6", "border-width": 3 } },
      { selector: ".faded", style: { opacity: 0.12 } },
    ],
  });
  state.cy.resize(); state.cy.fit(undefined, 30);
  state.vizData = { seat, adj, dense, pairs, design: d, groupIdx: 0, focusV: null };
  applyGen();
  applyDense();
  state.cy.on("tap", "node", (e) => focusNode(e.target));
  state.cy.on("tap", (e) => { if (e.target === state.cy) clearFocus(); });

  $("vizTitle").textContent = `Schedule on ${d.name}`;
  const each = dense.per[0], uniform = dense.per.every((x) => x === each);
  $("vizInfo").innerHTML = `<p><b>${escapeHtml(d.name)}</b>${d.structure ? ": " + escapeHtml(d.structure) : ""}.
    Every club plays ${fmt().r === 2 ? 8 : 6} matches, ${fmt().r} against each pot.</p>
    <p>The densest five-club groups have <b>${dense.best}</b> internal matches. There are <b>${dense.sets.length.toLocaleString()}</b> such groups${
      uniform ? `, and every club belongs to exactly ${each} of them, since all positions are equivalent` : ""}.
    The fewer such groups, the sparser the design. One group is highlighted at a time: step through them below, or click a club to step through only the groups that contain it.</p>`;
  $("teamInfo").innerHTML = "Click a club to see its opponents.";
  const genLegend = d.gen_of_edge ? "<p class='hint'>Match colours (when on): generator "
    + d.gens.map((g, i) => `<span style="color:${GEN_COLORS[i % GEN_COLORS.length]};font-weight:600">${escapeHtml(g)}</span>`).join(", ") + ".</p>" : "";
  $("legend").innerHTML = "<p class='hint'>Club colour: association (grey = single club). Shape: pot "
    + POT_SHAPE.slice(0, fmt().pots).map((s, i) => `${i + 1} ${shapeGlyph(s)}`).join(", ") + ".</p>" + genLegend
    + multi.map((a) => `<div class="item"><span class="sw" style="background:${color(a)}"></span>${escapeHtml(a)} (${sizes.get(a)})</div>`).join("");
  $("vizSection").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function shapeGlyph(s) { return { ellipse: "●", "round-rectangle": "■", triangle: "▲", diamond: "◆", pentagon: "⬟", hexagon: "⬢" }[s]; }

function layoutPositions(mode, seat, d) {
  const R = 300, pos = [];
  if (mode === "rings") return d.pos.map(([x, y]) => ({ x: R * x, y: R * y }));
  const at = (k, n, rad) => { const a = -Math.PI / 2 + (2 * Math.PI * k) / n; return { x: rad * Math.cos(a), y: rad * Math.sin(a) }; };
  if (mode === "structure") {
    if (d.layout === "tworing") {             // vertex v = (a, b): v < 18 -> (v, 0) outside, else (v - 18, 1) inside
      for (let v = 0; v < 36; v++) pos.push(v < 18 ? at(v, 18, R) : at(v - 18, 18, R * 0.58));
    } else for (let v = 0; v < 36; v++) pos.push(at(v, 36, R));
    return pos;
  }
  const P = fmt().pots, order = [];
  for (let p = 1; p <= P; p++) seat.forEach((s, v) => { if (s.pot === p) order.push(v); });
  const slots = 36 + P, place = new Array(36);
  let k = 0, prev = null;
  order.forEach((v) => { if (prev !== null && seat[v].pot !== prev) k += 1; place[v] = k++; prev = seat[v].pot; });
  for (let v = 0; v < 36; v++) pos.push(at(place[v], slots, R));
  return pos;
}

function groupList() {
  const { dense, focusV } = state.vizData;
  return focusV == null ? dense.sets : dense.sets.filter((g) => g.includes(focusV));
}

function applyDense() {
  const cy = state.cy, vd = state.vizData;
  cy.elements().removeClass("dense");
  const list = groupList();
  vd.groupIdx = Math.min(vd.groupIdx, list.length - 1);
  const on = $("showDense").checked && list.length;
  $("groupNav").hidden = !$("showDense").checked;
  if (!on) return;
  const g = list[vd.groupIdx];
  const ids = new Set(g.map((v) => `v${v}`));
  cy.nodes().filter((n) => ids.has(n.id())).addClass("dense");
  cy.edges().filter((e) => ids.has(e.data("source")) && ids.has(e.data("target"))).addClass("dense");
  const who = vd.focusV == null ? "" : ` containing ${escapeHtml(vd.seat[vd.focusV].name)}`;
  $("groupLabel").innerHTML = `Group ${vd.groupIdx + 1} of ${list.length.toLocaleString()}${who}: <i>${g.map((v) => escapeHtml(vd.seat[v].name)).join(", ")}</i>`;
}

function stepGroup(delta) {
  const vd = state.vizData, n = groupList().length;
  if (!n) return;
  vd.groupIdx = (vd.groupIdx + delta + n) % n;
  applyDense();
}

function applyGen() {
  const on = $("genColors").checked && state.vizData.design.gen_of_edge;
  state.cy.edges().toggleClass("gencol", !!on);
}

function focusNode(node) {
  const cy = state.cy, vd = state.vizData;
  cy.elements().removeClass("focus faded");
  const nbh = node.closedNeighborhood();
  cy.elements().not(nbh).addClass("faded");
  nbh.addClass("focus");
  vd.focusV = node.data("posn"); vd.groupIdx = 0;
  applyDense();
  const opps = node.neighborhood("node").map((n) => n.data()).sort((a, b) => a.pot - b.pot);
  const gen = (o) => { const e = node.edgesWith(cy.getElementById(`v${o.posn}`))[0]; return e && e.data("gen") ? ` <span class="hint inline">(${escapeHtml(e.data("gen"))})</span>` : ""; };
  $("teamInfo").innerHTML = `<p><b>${escapeHtml(node.data("full"))}</b> (${escapeHtml(node.data("assoc"))}, pot ${node.data("pot")}, position ${node.data("posn")}) plays:</p><ul>`
    + opps.map((o) => `<li>${escapeHtml(o.full)}: ${escapeHtml(o.assoc)}, pot ${o.pot}${gen(o)}</li>`).join("") + "</ul>";
}

function clearFocus() {
  state.cy.elements().removeClass("focus faded");
  state.vizData.focusV = null; state.vizData.groupIdx = 0;
  applyDense();
  $("teamInfo").innerHTML = "Click a club to see its opponents.";
}

function downloadSchedule() {
  const { seat, adj } = state.vizData;
  const lines = ["position,club,association,pot,opponents"];
  seat.forEach((s, v) => {
    const opp = seat.filter((_, u) => adj[v][u]).map((o) => o.name).join("; ");
    lines.push(`${v},"${s.name}","${s.association}",${s.pot},"${opp}"`);
  });
  const blob = new Blob([lines.join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `schedule-${state.results[state.selected].design.name.replace(/[^A-Za-z0-9]+/g, "_")}.csv`;
  a.click();
}

// ------------------------------------------------------------------------------------------ misc + init
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

async function init() {
  if (location.protocol === "file:") {
    document.querySelector("main").insertAdjacentHTML("afterbegin", '<p class="status err card">Open this page through a web server (for example GitHub Pages, or <code>python3 -m http.server</code> in this folder), not as a local file: browsers block the data files and the solver otherwise.</p>');
  }
  MiniZinc.init({ numWorkers: WORKERS }).catch(() => {});
  state.fields = await (await fetch("data/fields.json")).json();
  state.real = await (await fetch("data/realistic.json")).json();
  const pre = $("preset");
  pre.innerHTML = state.fields.map((f) => `<option value="${f.id}">${f.name}</option>`).join("")
    + `<option value="blank-ucl">Empty (4 pots of 9)</option><option value="blank-uecl">Empty (6 pots of 6)</option>`;
  pre.value = "ucl-25-26";
  const loadPreset = () => {
    const v = pre.value;
    if (v.startsWith("blank")) { setField([], v === "blank-ucl" ? "ucl" : "uecl"); state.assocs = [{ name: "Association 1", counts: Array(fmt().pots).fill(0) }]; renderGrid(); }
    else { const f = state.fields.find((x) => x.id === v); setField(f.teams, f.format); }
    $("csv").value = toCsv();
    $("candidates").querySelector('option[value="all"]').disabled = state.format === "uecl";
    if (state.format === "uecl") $("candidates").value = "trifree";
  };
  pre.addEventListener("change", loadPreset);
  loadPreset();
  $("format").addEventListener("change", () => { state.format = $("format").value; state.assocs.forEach((a) => (a.counts = Array(fmt().pots).fill(0))); syncTeams(); renderGrid(); $("candidates").querySelector('option[value="all"]').disabled = state.format === "uecl"; });
  $("grid").addEventListener("change", onGridInput);
  $("grid").addEventListener("click", (e) => { const i = e.target.dataset.del; if (i !== undefined) { state.assocs.splice(+i, 1); syncTeams(); renderGrid(); } });
  $("addAssoc").addEventListener("click", () => { state.assocs.push({ name: `Association ${state.assocs.length + 1}`, counts: Array(fmt().pots).fill(0) }); renderGrid(); });
  $("freePots").addEventListener("change", renderGrid);
  $("cap").addEventListener("change", validate);
  $("importCsv").addEventListener("click", () => { try { const r = parseCsv($("csv").value); setField(r.teams, r.format); } catch (e) { $("gridStatus").textContent = "CSV: " + e.message; $("gridStatus").className = "status err"; } });
  $("exportCsv").addEventListener("click", () => { syncTeams(); $("csv").value = toCsv(); });
  $("run").addEventListener("click", runSearch);
  $("stop").addEventListener("click", () => stopSearch(true));
  $("results").addEventListener("click", (e) => { const tr = e.target.closest("tr[data-i]"); if (tr) { const r = state.results[+tr.dataset.i]; if (r.status === "fits") showDesign(r); } });
  $("layout").addEventListener("change", () => { state.userLayout = $("layout").value; if (state.selected != null) showDesign(state.results[state.selected]); });
  $("showDense").addEventListener("change", applyDense);
  $("genColors").addEventListener("change", applyGen);
  $("prevGroup").addEventListener("click", () => stepGroup(-1));
  $("nextGroup").addEventListener("click", () => stepGroup(1));
  $("downloadSched").addEventListener("click", downloadSchedule);
}

init();
