//! Offline, deterministic cognitive engine. No AI, no network, no DB.
//! Per-note metadata lives in the note's YAML frontmatter (raw-preserving),
//! so vault git-sync keeps working untouched.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;

use chrono::{Local, Timelike};
use petgraph::graph::{NodeIndex, UnGraph};
use regex::Regex;
use serde::{Deserialize, Serialize};
use similar::{ChangeTag, TextDiff};
use walkdir::WalkDir;

use crate::{ensure_vault, extract_links, is_markdown, safe_path};

/* ============================ config ============================ */

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ExperimentalLabConfig {
    pub spreading_activation: bool,
    pub structural_holes: bool,
    pub small_world: bool,
    pub loci_pinning: bool,
    pub context_anchors: bool,
    pub blank_sheet_recall: bool,
    pub hard_recall_mode: bool,
    pub zeigarnik: bool,
}

impl Default for ExperimentalLabConfig {
    fn default() -> Self {
        Self {
            spreading_activation: true,
            structural_holes: true,
            small_world: true,
            loci_pinning: true,
            context_anchors: true,
            blank_sheet_recall: true,
            hard_recall_mode: false,
            zeigarnik: true,
        }
    }
}

/* ======================= frontmatter (raw) ======================= */

/// A Markdown document split into an optional YAML frontmatter block and body.
/// Lines we do not own are preserved verbatim on render (no data loss).
pub struct Frontmatter {
    lines: Vec<String>,
    body: String,
}

impl Frontmatter {
    pub fn parse(content: &str) -> Self {
        let raw: Vec<&str> = content.lines().collect();
        if raw.first().map(|l| l.trim()) == Some("---") {
            if let Some(close) = (1..raw.len()).find(|&i| raw[i].trim() == "---") {
                let lines = raw[1..close].iter().map(|s| s.to_string()).collect();
                let body = raw[close + 1..].join("\n");
                return Self { lines, body };
            }
        }
        Self { lines: Vec::new(), body: content.to_string() }
    }

    pub fn body(&self) -> &str { &self.body }

    pub fn get(&self, key: &str) -> Option<String> {
        let prefix = format!("{}:", key);
        self.lines.iter().find_map(|l| {
            l.strip_prefix(&prefix).map(|rest| rest.trim().to_string())
        })
    }

    pub fn set(&mut self, key: &str, value: &str) {
        let prefix = format!("{}:", key);
        for l in self.lines.iter_mut() {
            if l.starts_with(&prefix) {
                *l = format!("{}: {}", key, value);
                return;
            }
        }
        self.lines.push(format!("{}: {}", key, value));
    }

    pub fn remove(&mut self, key: &str) {
        let prefix = format!("{}:", key);
        self.lines.retain(|l| !l.starts_with(&prefix));
    }

    pub fn render(&self) -> String {
        if self.lines.is_empty() {
            self.body.clone()
        } else {
            let mut s = String::from("---\n");
            for l in &self.lines { s.push_str(l); s.push('\n'); }
            s.push_str("---\n");
            s.push_str(&self.body);
            s
        }
    }
}

fn parse_pair(s: &str) -> Option<[f64; 2]> {
    let t = s.trim().trim_start_matches('[').trim_end_matches(']');
    let parts: Vec<&str> = t.split(',').collect();
    if parts.len() == 2 {
        let x = parts[0].trim().parse().ok()?;
        let y = parts[1].trim().parse().ok()?;
        Some([x, y])
    } else {
        None
    }
}

/* ============================ graph ============================ */

pub struct VaultGraph {
    pub graph: UnGraph<String, f64>,
    pub index: HashMap<String, NodeIndex>,
    pub bodies: BTreeMap<String, String>,
}

pub fn build_vault_graph() -> Result<VaultGraph, String> {
    let dir = ensure_vault().map_err(|e| e.to_string())?;
    let mut bodies = BTreeMap::new();
    for entry in WalkDir::new(&dir).max_depth(1).into_iter().filter_map(|e| e.ok()) {
        let p = entry.path();
        if p.is_file() && is_markdown(p) {
            if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                let raw = fs::read_to_string(p).unwrap_or_default();
                let body = Frontmatter::parse(&raw).body().to_string();
                bodies.insert(stem.to_string(), body);
            }
        }
    }

    let mut graph = UnGraph::<String, f64>::new_undirected();
    let mut index = HashMap::new();
    for name in bodies.keys() {
        let idx = graph.add_node(name.clone());
        index.insert(name.clone(), idx);
    }
    for (name, body) in &bodies {
        let nidx = match index.get(name) { Some(i) => *i, None => continue };
        for target in extract_links(body) {
            if let Some(&tidx) = index.get(&target) {
                if let Some(e) = graph.find_edge(nidx, tidx) {
                    if let Some(w) = graph.edge_weight_mut(e) { *w += 1.0; }
                } else {
                    graph.add_edge(nidx, tidx, 1.0);
                }
            }
        }
    }
    Ok(VaultGraph { graph, index, bodies })
}

/* ===================== Subsystem A: metrics ===================== */

#[derive(Serialize)]
pub struct NodeActivationPayload {
    pub activations: HashMap<String, f64>,
}

pub fn activate_node_impl(note_id: &str, decay: f64, hops: usize) -> Result<NodeActivationPayload, String> {
    let vg = build_vault_graph()?;
    let start = match vg.index.get(note_id) {
        Some(i) => *i,
        None => return Ok(NodeActivationPayload { activations: HashMap::new() }),
    };

    let mut activation: HashMap<NodeIndex, f64> = HashMap::new();
    activation.insert(start, 1.0);
    let mut visited: HashSet<NodeIndex> = HashSet::new();
    visited.insert(start);
    let mut frontier: Vec<(NodeIndex, f64)> = vec![(start, 1.0)];

    for _ in 0..hops {
        let mut next: Vec<(NodeIndex, f64)> = Vec::new();
        for (node, a) in frontier.drain(..) {
            let neighbors: Vec<NodeIndex> = vg.graph.neighbors(node).collect();
            for nb in neighbors {
                let w = vg
                    .graph
                    .find_edge(node, nb)
                    .and_then(|e| vg.graph.edge_weight(e).copied())
                    .unwrap_or(1.0);
                let val = a * decay * w;
                if val > 0.01 {
                    let entry = activation.entry(nb).or_insert(0.0);
                    *entry = entry.max(val);
                    if visited.insert(nb) {
                        next.push((nb, val));
                    }
                }
            }
        }
        frontier = next;
        if frontier.is_empty() { break; }
    }

    let max = activation.values().copied().fold(0.0_f64, f64::max).max(1e-9);
    let mut out = HashMap::new();
    for (idx, a) in activation {
        if let Some(name) = vg.graph.node_weight(idx) {
            out.insert(name.clone(), (a / max).clamp(0.0, 1.0));
        }
    }
    Ok(NodeActivationPayload { activations: out })
}

fn clustering_coefficient<N>(g: &UnGraph<N, f64>) -> f64 {
    let n = g.node_count();
    if n < 3 { return 0.0; }
    let mut total = 0.0;
    for node in g.node_indices() {
        let neighbors: Vec<_> = g.neighbors(node).collect();
        let k = neighbors.len();
        if k < 2 { continue; }
        let mut links = 0usize;
        for i in 0..k {
            for j in (i + 1)..k {
                if g.contains_edge(neighbors[i], neighbors[j]) { links += 1; }
            }
        }
        total += (2.0 * links as f64) / (k as f64 * (k - 1) as f64);
    }
    total / n as f64
}

fn average_path_length<N>(g: &UnGraph<N, f64>) -> f64 {
    let n = g.node_count();
    if n < 2 { return 0.0; }
    let mut sum = 0.0;
    let mut count = 0usize;
    for start in g.node_indices() {
        let mut dist: HashMap<NodeIndex, usize> = HashMap::new();
        dist.insert(start, 0);
        let mut queue = vec![start];
        let mut qi = 0;
        while qi < queue.len() {
            let cur = queue[qi];
            qi += 1;
            let d = dist[&cur];
            let neighbors: Vec<NodeIndex> = g.neighbors(cur).collect();
            for nb in neighbors {
                if !dist.contains_key(&nb) {
                    dist.insert(nb, d + 1);
                    queue.push(nb);
                }
            }
        }
        for d in dist.values() {
            if *d > 0 { sum += *d as f64; count += 1; }
        }
    }
    if count == 0 { 0.0 } else { sum / count as f64 }
}

struct Lcg { s: u64 }
impl Lcg {
    fn new(seed: u64) -> Self { Self { s: seed } }
    fn next(&mut self) -> u64 {
        self.s = self.s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        self.s
    }
}

fn small_world<N>(g: &UnGraph<N, f64>, c: f64, l: f64) -> (f64, f64, f64) {
    let n = g.node_count();
    let m = g.edge_count();
    if n < 3 || m == 0 || l == 0.0 { return (0.0, 0.0, 0.0); }

    let mut rng = Lcg::new(0x9e37_79b9_7f4a_7c15u64 ^ n as u64);
    let mut rg = UnGraph::<usize, f64>::new_undirected();
    let idxs: Vec<NodeIndex> = (0..n).map(|_| rg.add_node(0)).collect();
    let mut placed = 0usize;
    let mut guard = 0usize;
    while placed < m && guard < m.saturating_mul(40) {
        guard += 1;
        let a = (rng.next() % n as u64) as usize;
        let b = (rng.next() % n as u64) as usize;
        if a == b { continue; }
        let ia = idxs[a];
        let ib = idxs[b];
        if !rg.contains_edge(ia, ib) {
            rg.add_edge(ia, ib, 1.0);
            placed += 1;
        }
    }
    let c_rand = clustering_coefficient(&rg);
    let l_rand = average_path_length(&rg);
    let sigma = if c_rand > 0.0 && l_rand > 0.0 {
        (c / c_rand) / (l / l_rand)
    } else {
        0.0
    };
    (c_rand, l_rand, sigma)
}

#[derive(Serialize)]
pub struct BridgeOpportunity {
    pub a: String,
    pub b: String,
    pub score: f64,
}

/// Brandes' algorithm for betweenness centrality on an unweighted graph.
/// Deterministic, dependency-free (no reliance on a feature-gated petgraph fn).
fn brandes_betweenness<N>(g: &UnGraph<N, f64>) -> HashMap<NodeIndex, f64> {
    let mut centrality: HashMap<NodeIndex, f64> = g.node_indices().map(|n| (n, 0.0)).collect();
    for s in g.node_indices() {
        let mut stack: Vec<NodeIndex> = Vec::new();
        let mut preds: HashMap<NodeIndex, Vec<NodeIndex>> = HashMap::new();
        let mut sigma: HashMap<NodeIndex, f64> = HashMap::new();
        let mut dist: HashMap<NodeIndex, i64> = HashMap::new();
        for v in g.node_indices() {
            preds.insert(v, Vec::new());
            sigma.insert(v, 0.0);
            dist.insert(v, -1);
        }
        sigma.insert(s, 1.0);
        dist.insert(s, 0);
        let mut queue: Vec<NodeIndex> = vec![s];
        let mut qi = 0;
        while qi < queue.len() {
            let v = queue[qi];
            qi += 1;
            stack.push(v);
            let dv = dist[&v];
            let neighbors: Vec<NodeIndex> = g.neighbors(v).collect();
            for w in neighbors {
                if dist[&w] < 0 {
                    dist.insert(w, dv + 1);
                    queue.push(w);
                }
                if dist[&w] == dv + 1 {
                    let sw = sigma[&w] + sigma[&v];
                    sigma.insert(w, sw);
                    preds.get_mut(&w).unwrap().push(v);
                }
            }
        }
        let mut delta: HashMap<NodeIndex, f64> = g.node_indices().map(|n| (n, 0.0)).collect();
        while let Some(w) = stack.pop() {
            let coeff = (1.0 + delta[&w]) / sigma[&w].max(1e-12);
            for v in preds[&w].clone() {
                let add = sigma[&v] * coeff;
                *delta.get_mut(&v).unwrap() += add;
            }
            if w != s {
                *centrality.get_mut(&w).unwrap() += delta[&w];
            }
        }
    }
    centrality
}

fn structural_holes(g: &UnGraph<String, f64>) -> Vec<BridgeOpportunity> {
    if g.node_count() < 2 { return Vec::new(); }
    let bc = brandes_betweenness(g);
    let mut scored: Vec<(NodeIndex, f64)> = g
        .node_indices()
        .map(|i| (i, *bc.get(&i).unwrap_or(&0.0)))
        .collect();
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    let top: Vec<NodeIndex> = scored.iter().take(8).map(|(i, _)| *i).collect();
    let mut out = Vec::new();
    for i in 0..top.len() {
        for j in (i + 1)..top.len() {
            let a = top[i];
            let b = top[j];
            if !g.contains_edge(a, b) {
                let score = bc.get(&a).copied().unwrap_or(0.0) + bc.get(&b).copied().unwrap_or(0.0);
                out.push(BridgeOpportunity {
                    a: g.node_weight(a).cloned().unwrap_or_default(),
                    b: g.node_weight(b).cloned().unwrap_or_default(),
                    score,
                });
            }
        }
    }
    out.sort_by(|x, y| y.score.partial_cmp(&x.score).unwrap_or(std::cmp::Ordering::Equal));
    out.truncate(5);
    out
}

/* ================== Subsystem C: Zeigarnik loops ================== */

#[derive(Serialize)]
pub struct OpenLoop {
    pub note: String,
    pub kind: String,
    pub text: String,
}

pub fn scan_zeigarnik() -> Result<Vec<OpenLoop>, String> {
    let vg = build_vault_graph()?;
    let task_re = Regex::new(r"^\s*-\s*\[ \]\s+(.*)$").unwrap();
    let link_re = Regex::new(r"\[\[([^\]]+)\]\]").unwrap();

    let mut out = Vec::new();
    for (name, body) in &vg.bodies {
        for line in body.lines() {
            if let Some(c) = task_re.captures(line) {
                out.push(OpenLoop {
                    note: name.clone(),
                    kind: "task".into(),
                    text: c[1].trim().to_string(),
                });
            }
            let trimmed = line.trim();
            if trimmed.ends_with('?')
                && !trimmed.starts_with('#')
                && !trimmed.starts_with("//")
                && trimmed.len() > 1
            {
                out.push(OpenLoop {
                    note: name.clone(),
                    kind: "question".into(),
                    text: trimmed.to_string(),
                });
            }
            for cap in link_re.captures_iter(line) {
                let target = cap[1]
                    .split('|')
                    .next()
                    .unwrap_or("")
                    .split('#')
                    .next()
                    .unwrap_or("")
                    .trim();
                if !target.is_empty() && !vg.bodies.contains_key(target) {
                    out.push(OpenLoop {
                        note: name.clone(),
                        kind: "unresolved_link".into(),
                        text: target.to_string(),
                    });
                }
            }
        }
    }
    Ok(out)
}

/* ============ Subsystem B: loci pinning + context anchors ============ */

pub fn toggle_pin_position_impl(note_id: &str, coords: Option<[f64; 2]>) -> Result<(), String> {
    let path = safe_path(note_id)?;
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut fm = Frontmatter::parse(&content);
    match coords {
        Some([x, y]) => fm.set("pinned_pos", &format!("[{:.2}, {:.2}]", x, y)),
        None => fm.remove("pinned_pos"),
    }
    fs::write(&path, fm.render()).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn get_pinned_pos(note_id: &str) -> Option<[f64; 2]> {
    let path = safe_path(note_id).ok()?;
    let content = fs::read_to_string(&path).ok()?;
    let fm = Frontmatter::parse(&content);
    fm.get("pinned_pos").and_then(|v| parse_pair(&v))
}

#[derive(Serialize)]
pub struct ContextAnchor {
    pub palette: Option<String>,
    pub time_bucket: Option<String>,
    pub tone_hz: Option<f64>,
}

fn time_bucket_now() -> String {
    match Local::now().hour() {
        5..=11 => "morning",
        12..=16 => "afternoon",
        17..=21 => "evening",
        _ => "night",
    }
    .to_string()
}

pub fn get_context_anchor_impl(note_id: &str) -> Result<ContextAnchor, String> {
    let path = safe_path(note_id)?;
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let fm = Frontmatter::parse(&content);
    Ok(ContextAnchor {
        palette: fm.get("palette"),
        time_bucket: fm.get("time_bucket"),
        tone_hz: fm.get("tone_hz").and_then(|s| s.parse().ok()),
    })
}

pub fn record_context_anchor_impl(note_id: &str, palette: &str, tone_hz: Option<f64>) -> Result<(), String> {
    let path = safe_path(note_id)?;
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut fm = Frontmatter::parse(&content);
    fm.set("palette", palette);
    fm.set("time_bucket", &time_bucket_now());
    if let Some(hz) = tone_hz {
        fm.set("tone_hz", &format!("{:.1}", hz));
    }
    fs::write(&path, fm.render()).map_err(|e| e.to_string())?;
    Ok(())
}

/* ============ Subsystem C: blank-sheet reconstruction diff ============ */

#[derive(Serialize)]
pub struct RecallDiffResult {
    pub note_id: String,
    pub score: f64,
    pub remembered: Vec<String>,
    pub missed: Vec<String>,
    pub extraneous: Vec<String>,
}

pub fn submit_recall_diff_impl(note_id: &str, attempt: &str) -> Result<RecallDiffResult, String> {
    let path = safe_path(note_id)?;
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut fm = Frontmatter::parse(&content);
    let body = fm.body().to_string();

    let attempt_owned = attempt.to_string();
    let diff = TextDiff::from_words(&body, &attempt_owned);
    let mut remembered = Vec::new();
    let mut missed = Vec::new();
    let mut extraneous = Vec::new();
    let mut equal_chars = 0usize;
    let mut source_chars = 0usize;

    for change in diff.iter_all_changes() {
        let val = change.value().to_string();
        let non_ws = val.chars().filter(|c| !c.is_whitespace()).count();
        match change.tag() {
            ChangeTag::Equal => {
                equal_chars += non_ws;
                source_chars += non_ws;
                remembered.push(val);
            }
            ChangeTag::Delete => {
                source_chars += non_ws;
                missed.push(val);
            }
            ChangeTag::Insert => extraneous.push(val),
        }
    }

    let score = if source_chars == 0 { 0.0 } else { equal_chars as f64 / source_chars as f64 };

    fm.set("last_recalled", &Local::now().format("%Y-%m-%d").to_string());
    fs::write(&path, fm.render()).map_err(|e| e.to_string())?;

    Ok(RecallDiffResult {
        note_id: note_id.to_string(),
        score,
        remembered,
        missed,
        extraneous,
    })
}

/// Deterministic per-note offset in 0..=span, derived from a seeded LCG whose
/// seed comes from the note name. Same note always yields the same offset, so
/// cold-start staggering is reproducible without writing anything to disk.
fn seeded_day_offset(note_id: &str, span: u64) -> u64 {
    let mut seed: u64 = 0xcbf2_9ce4_8422_2325; // FNV-1a offset basis
    for b in note_id.as_bytes() {
        seed ^= *b as u64;
        seed = seed.wrapping_mul(0x0000_0100_0000_01b3);
    }
    if span == 0 { return 0; }
    let mut rng = Lcg::new(seed | 1);
    rng.next() % (span + 1)
}

/// A note is "due for recall" when its last recall is at least 7 days old.
///
/// COLD-START SEMANTICS: a note with no `last_recalled` frontmatter is NOT
/// automatically due. Instead its age is measured from the file's modification
/// time (`fs::metadata().modified()`), and it becomes due once that age exceeds
/// a per-note threshold of 21–35 days, seeded from the note name. This means a
/// fresh vault (all recent files) presents nothing as due, while a note written
/// weeks ago and never revisited does come due — no storage, no new frontmatter
/// key, and no recomputation drift, because mtime is a fact on disk.
///
/// A `last_recalled` value that fails to parse is treated as absent (mtime path).
pub fn is_due_for_recall(note_id: &str) -> bool {
    let path = match safe_path(note_id) { Ok(p) => p, Err(_) => return false };
    let content = match fs::read_to_string(&path) { Ok(c) => c, Err(_) => return false };
    let fm = Frontmatter::parse(&content);

    // Cold-start: due when the file itself is old enough, threshold seeded per note.
    let cold_due = || -> bool {
        const MIN_AGE_DAYS: i64 = 21;
        const SPAN: u64 = 14; // 21..=35
        let threshold = MIN_AGE_DAYS + seeded_day_offset(note_id, SPAN) as i64;
        let modified = match fs::metadata(&path).and_then(|m| m.modified()) {
            Ok(t) => t,
            Err(_) => return false,
        };
        let modified_days = match modified.duration_since(std::time::UNIX_EPOCH) {
            Ok(d) => d.as_secs() as i64 / 86_400,
            Err(_) => return false,
        };
        let now_days = Local::now().timestamp() / 86_400;
        (now_days - modified_days) >= threshold
    };

    match fm.get("last_recalled") {
        None => cold_due(),
        Some(d) => match chrono::NaiveDate::parse_from_str(&d, "%Y-%m-%d") {
            Ok(date) => (Local::now().date_naive() - date).num_days() >= 7,
            Err(_) => cold_due(),
        },
    }
}

/* ============================ dashboard ============================ */

#[derive(Serialize)]
pub struct CognitiveDashboardPayload {
    pub node_count: usize,
    pub edge_count: usize,
    pub clustering: f64,
    pub avg_path: f64,
    pub clustering_random: f64,
    pub avg_path_random: f64,
    pub sigma: f64,
    pub small_world_label: String,
    pub structural_holes: Vec<BridgeOpportunity>,
    pub open_loops: Vec<OpenLoop>,
    pub open_loop_count: usize,
    pub config: ExperimentalLabConfig,
}

pub fn build_dashboard(cfg: &ExperimentalLabConfig) -> Result<CognitiveDashboardPayload, String> {
    let vg = build_vault_graph()?;
    let n = vg.graph.node_count();
    let m = vg.graph.edge_count();
    let c = clustering_coefficient(&vg.graph);
    let l = average_path_length(&vg.graph);
    let (c_rand, l_rand, sigma) = small_world(&vg.graph, c, l);
    let holes = if cfg.structural_holes { structural_holes(&vg.graph) } else { Vec::new() };
    let loops = if cfg.zeigarnik { scan_zeigarnik()? } else { Vec::new() };
    let count = loops.len();

    let label = if n < 3 {
        "too-small"
    } else if sigma >= 1.0 {
        "small-world"
    } else {
        "random-ish"
    }
    .to_string();

    Ok(CognitiveDashboardPayload {
        node_count: n,
        edge_count: m,
        clustering: c,
        avg_path: l,
        clustering_random: c_rand,
        avg_path_random: l_rand,
        sigma,
        small_world_label: label,
        structural_holes: holes,
        open_loops: loops,
        open_loop_count: count,
        config: cfg.clone(),
    })
}
