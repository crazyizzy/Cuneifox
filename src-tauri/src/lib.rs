use serde::Serialize;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use walkdir::WalkDir;
use std::sync::Mutex;

pub mod cognitive_engine;
pub mod search_engine;
use cognitive_engine::{
    CognitiveDashboardPayload, ContextAnchor, ExperimentalLabConfig, NodeActivationPayload,
    OpenLoop, RecallDiffResult,
};

/// Resolve the vault directory deterministically, independent of the process
/// CWD. `CARGO_MANIFEST_DIR` points at `src-tauri/` at compile time; the vault
/// lives one level up in the project root as `<root>/vault`. This keeps GUI
/// launches (cwd = $HOME) and terminal launches pointing at the same vault.
fn vault_dir() -> PathBuf {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if let Some(root) = manifest.parent() {
        return root.join("vault");
    }
    PathBuf::from("vault")
}

pub(crate) fn ensure_vault() -> std::io::Result<PathBuf> {
    let dir = vault_dir();
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

pub(crate) fn is_markdown(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("md"))
        .unwrap_or(false)
}

/// Guard against path traversal: only plain file names inside the vault.
/// Also rejects NUL bytes and refuses to follow symlinks (a malicious or
/// cloned vault could contain `evil.md -> ~/.ssh/authorized_keys`).
pub(crate) fn safe_path(name: &str) -> Result<PathBuf, String> {
    let cleaned = name.trim().trim_end_matches(".md");
    if cleaned.is_empty()
        || cleaned.contains('/')
        || cleaned.contains('\\')
        || cleaned.contains("..")
        || cleaned.contains('\0')
        || cleaned.starts_with('.')
    {
        return Err(format!("invalid note name: {name}"));
    }
    let path = vault_dir().join(format!("{cleaned}.md"));
    // If the entry exists, make sure it is a regular file and not a symlink.
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() {
            return Err(format!("refusing to follow symlink: {name}"));
        }
    }
    Ok(path)
}

#[derive(Serialize)]
struct NoteMeta {
    name: String,
    size: u64,
    modified: u64,
}

#[derive(Serialize)]
struct GraphNode {
    id: String,
    label: String,
    link_count: usize,
    tags: Vec<String>,
}

#[derive(Serialize)]
struct GraphEdge {
    source: String,
    target: String,
}

#[derive(Serialize)]
struct GraphData {
    nodes: Vec<GraphNode>,
    edges: Vec<GraphEdge>,
}

fn modified_secs(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/* ============================ notes ============================ */

#[tauri::command]
fn list_notes() -> Result<Vec<NoteMeta>, String> {
    let dir = ensure_vault().map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for entry in WalkDir::new(&dir)
        .max_depth(1)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        let path = entry.path();
        if !path.is_file() || !is_markdown(path) {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let name = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("untitled")
            .to_string();
        out.push(NoteMeta {
            name,
            size: meta.len(),
            modified: modified_secs(&meta),
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

#[tauri::command]
fn read_note(name: String) -> Result<String, String> {
    let path = safe_path(&name)?;
    fs::read_to_string(&path).map_err(|e| format!("could not read {name}: {e}"))
}

#[tauri::command]
fn save_note(name: String, content: String) -> Result<(), String> {
    ensure_vault().map_err(|e| e.to_string())?;
    let path = safe_path(&name)?;
    fs::write(&path, content).map_err(|e| format!("could not save {name}: {e}"))
}

#[tauri::command]
fn delete_note(name: String) -> Result<(), String> {
    let path = safe_path(&name)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| format!("could not delete {name}: {e}"))?;
    }
    Ok(())
}

/// Rename a note on disk. Refuses to overwrite an existing note.
/// Returns the final (possibly de-duplicated) name.
#[tauri::command]
fn rename_note(from: String, to: String) -> Result<String, String> {
    let from_path = safe_path(&from)?;
    if !from_path.exists() {
        return Err(format!("note does not exist: {from}"));
    }

    // Normalise the requested target name.
    let base = to.trim().trim_end_matches(".md").trim();
    if base.is_empty() {
        return Err("new name cannot be empty".into());
    }

    // Validate through safe_path (this also rejects traversal).
    safe_path(base)?;

    // If the target differs only in case, a straight fs::rename works on Linux
    // but collides on case-insensitive filesystems. Route through a temp file.
    let same_ci = from.eq_ignore_ascii_case(base);
    let mut final_name = base.to_string();

    if same_ci && from != base {
        let tmp = vault_dir().join(format!(".__cuneifox_tmp_{}.md", std::process::id()));
        fs::rename(&from_path, &tmp).map_err(|e| format!("could not rename: {e}"))?;
        let dest = safe_path(&final_name)?;
        fs::rename(&tmp, &dest).map_err(|e| format!("could not rename: {e}"))?;
        return Ok(final_name);
    }

    if from == base {
        return Ok(final_name);
    }

    let mut dest = safe_path(&final_name)?;
    if dest.exists() {
        // De-dupe: "Name 2", "Name 3", ...
        let mut n = 2;
        loop {
            final_name = format!("{base} {n}");
            dest = safe_path(&final_name)?;
            if !dest.exists() {
                break;
            }
            n += 1;
            if n > 999 {
                return Err("too many name collisions".into());
            }
        }
    }

    fs::rename(&from_path, &dest).map_err(|e| format!("could not rename: {e}"))?;
    Ok(final_name)
}

/// Create (or open) today's daily note, `YYYY-MM-DD.md`, from a template.
#[tauri::command]
fn daily_note() -> Result<String, String> {
    ensure_vault().map_err(|e| e.to_string())?;
    let date = match Command::new("date").arg("+%Y-%m-%d").output() {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        _ => return Err("could not determine today's date".into()),
    };
    let path = safe_path(&date)?;
    if !path.exists() {
        let body = format!(
            "# {date}\n\n## Journal\n\n\n## Notes\n\n\n## Links\n\n",
        );
        fs::write(&path, body).map_err(|e| format!("could not create daily note: {e}"))?;
    }
    Ok(date)
}

/// Notes that the given note links out to (forward links).
#[tauri::command]
fn outgoing_links(name: String) -> Result<Vec<String>, String> {
    let path = safe_path(&name)?;
    let body = fs::read_to_string(&path).map_err(|e| format!("could not read {name}: {e}"))?;
    Ok(extract_links(&body))
}

#[tauri::command]
fn search_notes(query: String) -> Result<Vec<NoteMeta>, String> {
    let q = query.to_lowercase();
    let all = list_notes()?;
    if q.is_empty() {
        return Ok(all);
    }
    let mut hits = Vec::new();
    for note in all {
        let path = safe_path(&note.name)?;
        let body = fs::read_to_string(&path).unwrap_or_default().to_lowercase();
        if note.name.to_lowercase().contains(&q) || body.contains(&q) {
            hits.push(note);
        }
    }
    Ok(hits)
}

/// Ranked full-text search: BM25 term scoring + character-trigram fuzzy
/// matching, with marked snippets. Reads the vault, delegates all scoring
/// to `search_engine` (kept pure/testable).
#[tauri::command]
fn ranked_search(query: String, limit: Option<usize>) -> Result<Vec<search_engine::SearchHit>, String> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let all = list_notes()?;
    let mut docs: Vec<(String, String)> = Vec::with_capacity(all.len());
    for note in all {
        let path = safe_path(&note.name)?;
        let body = fs::read_to_string(&path).unwrap_or_default();
        docs.push((note.name, body));
    }
    let cap = limit.unwrap_or(20).clamp(1, 100);
    Ok(search_engine::ranked_search(&docs, &query, cap))
}

/// Extract `::tag` tokens from markdown text (word-boundary, skips fenced code).
/// `::` is used instead of `#` so markdown headings never register as tags.
fn extract_tags(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_code = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            if chars[i] == ':' && i + 1 < chars.len() && chars[i + 1] == ':' {
                let at_start = i == 0 || chars[i - 1].is_whitespace() || chars[i - 1] == '(';
                if at_start {
                    let mut j = i + 2;
                    let mut tag = String::new();
                    while j < chars.len()
                        && (chars[j].is_alphanumeric() || chars[j] == '-' || chars[j] == '_' || chars[j] == '/')
                    {
                        tag.push(chars[j]);
                        j += 1;
                    }
                    if !tag.is_empty() && tag.chars().any(|c| c.is_alphabetic()) {
                        out.push(tag.to_lowercase());
                    }
                    i = j;
                    continue;
                }
            }
            i += 1;
        }
    }
    out.sort();
    out.dedup();
    out
}

/// Extract [[wikilink]] targets from markdown text.
pub(crate) fn extract_links(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut links = Vec::new();
    let mut i = 0;
    while i + 1 < chars.len() {
        if chars[i] == '[' && chars[i + 1] == '[' {
            let mut j = i + 2;
            let mut buf = String::new();
            while j + 1 < chars.len() && !(chars[j] == ']' && chars[j + 1] == ']') {
                buf.push(chars[j]);
                j += 1;
            }
            if j + 1 < chars.len() {
                let target = buf
                    .split('|')
                    .next()
                    .unwrap_or("")
                    .split('#')
                    .next()
                    .unwrap_or("")
                    .trim();
                if !target.is_empty() {
                    links.push(target.to_string());
                }
                i = j + 2;
                continue;
            }
        }
        i += 1;
    }
    links
}

#[tauri::command]
fn get_graph_data() -> Result<GraphData, String> {
    let dir = ensure_vault().map_err(|e| e.to_string())?;
    let mut bodies: BTreeMap<String, String> = BTreeMap::new();

    for entry in WalkDir::new(&dir)
        .max_depth(1)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        let path = entry.path();
        if !path.is_file() || !is_markdown(path) {
            continue;
        }
        if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
            let body = fs::read_to_string(path).unwrap_or_default();
            bodies.insert(stem.to_string(), body);
        }
    }

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut tag_map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (name, body) in &bodies {
        counts.insert(name.clone(), extract_links(body).len());
        tag_map.insert(name.clone(), extract_tags(body));
    }

    let mut nodes: Vec<GraphNode> = bodies
        .keys()
        .map(|name| GraphNode {
            id: name.clone(),
            label: name.clone(),
            link_count: *counts.get(name).unwrap_or(&0),
            tags: tag_map.get(name).cloned().unwrap_or_default(),
        })
        .collect();

    let mut edges: Vec<GraphEdge> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();

    for (name, body) in &bodies {
        for target in extract_links(body) {
            if !bodies.contains_key(&target) && !nodes.iter().any(|n| n.id == target) {
                nodes.push(GraphNode {
                    id: target.clone(),
                    label: target.clone(),
                    link_count: 0,
                    tags: Vec::new(),
                });
            }
            if seen.insert((name.clone(), target.clone())) {
                edges.push(GraphEdge {
                    source: name.clone(),
                    target,
                });
            }
        }
    }

    Ok(GraphData { nodes, edges })
}

/* ============================ git sync ============================ */

#[derive(Serialize)]
struct GitState {
    is_repo: bool,
    branch: String,
    dirty: bool,
    ahead: u32,
    behind: u32,
    last_commit: String,
    remote: String,
}

fn run_git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .map_err(|e| format!("git spawn failed: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("git {:?} failed", args)
        } else {
            err
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn git_state_blocking() -> GitState {
    let dir = ensure_vault().unwrap_or_else(|_| vault_dir());
    let empty = GitState {
        is_repo: false,
        branch: String::new(),
        dirty: false,
        ahead: 0,
        behind: 0,
        last_commit: String::new(),
        remote: String::new(),
    };

    if !dir.join(".git").exists() {
        return empty;
    }

    let branch = run_git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    let status = run_git(&dir, &["status", "--porcelain"]).unwrap_or_default();
    let dirty = !status.trim().is_empty();

    // ahead/behind relative to upstream, if one exists
    let mut ahead = 0;
    let mut behind = 0;
    if let Ok(out) = run_git(&dir, &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]) {
        let mut parts = out.split_whitespace();
        if let (Some(a), Some(b)) = (parts.next(), parts.next()) {
            ahead = a.parse().unwrap_or(0);
            behind = b.parse().unwrap_or(0);
        }
    }

    let last_commit = run_git(&dir, &["log", "-1", "--pretty=%s"])
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    let remote = run_git(&dir, &["remote", "get-url", "origin"])
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    GitState {
        is_repo: true,
        branch,
        dirty,
        ahead,
        behind,
        last_commit,
        remote,
    }
}

#[tauri::command]
async fn git_status() -> Result<GitState, String> {
    tauri::async_runtime::spawn_blocking(git_state_blocking)
        .await
        .map_err(|e| format!("git status task failed: {e}"))
}

#[derive(Serialize)]
struct SyncResult {
    ok: bool,
    steps: Vec<String>,
    error: Option<String>,
    state: GitState,
}

fn sync_vault_blocking() -> SyncResult {
    let dir = match ensure_vault() {
        Ok(d) => d,
        Err(e) => {
            return SyncResult {
                ok: false,
                steps: vec![],
                error: Some(format!("vault dir: {e}")),
                state: git_state_blocking(),
            }
        }
    };
    let mut steps: Vec<String> = Vec::new();

    if !dir.join(".git").exists() {
        return SyncResult {
            ok: false,
            steps,
            error: Some("vault is not a git repository (use git init)".into()),
            state: git_state_blocking(),
        };
    }

    // Step 1: pull --rebase --autostash. Missing upstream / no remote is
    // not fatal — we just note it and continue.
    match run_git(&dir, &["pull", "--rebase", "--autostash"]) {
        Ok(_) => steps.push("pull: ok".into()),
        Err(e) => steps.push(format!("pull: skipped ({})", e.lines().next().unwrap_or("").to_string())),
    }

    // Step 2: stage everything.
    match run_git(&dir, &["add", "-A"]) {
        Ok(_) => steps.push("add: ok".into()),
        Err(e) => {
            return SyncResult {
                ok: false,
                steps,
                error: Some(format!("add: {e}")),
                state: git_state_blocking(),
            }
        }
    }

    // Step 3: commit — skip quietly if nothing staged.
    let status = run_git(&dir, &["status", "--porcelain"]).unwrap_or_default();
    if status.trim().is_empty() {
        steps.push("commit: nothing to commit".into());
        // Still try push in case there are unpushed local commits.
    } else {
        let msg = format!(
            "cuneifox autosync {}",
            chrono_like_timestamp()
        );
        match run_git(&dir, &["commit", "-m", &msg]) {
            Ok(_) => steps.push("commit: ok".into()),
            Err(e) => steps.push(format!("commit: {}", e.lines().next().unwrap_or("").to_string())),
        }
    }

    // Step 4: push. No upstream => note and stop, not fatal.
    match run_git(&dir, &["push"]) {
        Ok(_) => steps.push("push: ok".into()),
        Err(e) => steps.push(format!("push: skipped ({})", e.lines().next().unwrap_or("").to_string())),
    }

    SyncResult {
        ok: true,
        steps,
        error: None,
        state: git_state_blocking(),
    }
}

/// UTC timestamp as `YYYY-MM-DD HH:MM:SS UTC`. Uses chrono directly — no
/// subprocess spawn, and no `date` binary dependency on mobile targets.
fn chrono_like_timestamp() -> String {
    chrono::Utc::now().format("%Y-%m-%d %H:%M:%S UTC").to_string()
}

/* ==================== related notes (token similarity) ==================== */

#[derive(Serialize)]
struct RelatedNote {
    name: String,
    score: f64,
}

/// Lowercase alphanumeric words of 3+ chars. Deliberately dumb: no stemming,
/// no stopword list. Jaccard over this is cheap and deterministic.
fn tokenize_for_similarity(s: &str) -> std::collections::HashSet<String> {
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() >= 3)
        .map(|w| w.to_lowercase())
        .collect()
}

fn related_notes_impl(note_id: &str, limit: usize) -> Result<Vec<RelatedNote>, String> {
    let dir = ensure_vault().map_err(|e| e.to_string())?;
    let target_path = safe_path(note_id)?;
    let target = fs::read_to_string(&target_path).map_err(|e| e.to_string())?;
    let target_tokens = tokenize_for_similarity(&target);
    if target_tokens.is_empty() {
        return Ok(Vec::new());
    }

    let mut out: Vec<RelatedNote> = Vec::new();
    let entries = fs::read_dir(&dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() || !is_markdown(&p) {
            continue;
        }
        let stem = match p.file_stem().and_then(|s| s.to_str()) {
            Some(s) => s,
            None => continue,
        };
        if stem.eq_ignore_ascii_case(note_id) {
            continue;
        }
        let body = fs::read_to_string(&p).unwrap_or_default();
        let toks = tokenize_for_similarity(&body);
        if toks.is_empty() {
            continue;
        }
        let inter = target_tokens.intersection(&toks).count() as f64;
        let union = target_tokens.union(&toks).count() as f64;
        let score = if union > 0.0 { inter / union } else { 0.0 };
        if score > 0.02 {
            out.push(RelatedNote { name: stem.to_string(), score });
        }
    }

    out.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    out.truncate(limit);
    Ok(out)
}

#[tauri::command]
async fn related_notes(name: String, limit: Option<usize>) -> Result<Vec<RelatedNote>, String> {
    let lim = limit.unwrap_or(8).clamp(1, 50);
    tauri::async_runtime::spawn_blocking(move || related_notes_impl(&name, lim))
        .await
        .map_err(|e| format!("related task failed: {e}"))?
}

/* ==================== backlinks with context ==================== */

#[derive(Serialize)]
struct BacklinkHit {
    note: String,
    line_no: usize,
    context: String,
    linked: bool,   // true = real [[wikilink]], false = bare mention
}

/// Find every note that references `name`, either as a [[wikilink]] or as a
/// bare word. Returns one hit per matching line so the UI can show context.
fn backlinks_impl(name: &str, include_mentions: bool) -> Result<Vec<BacklinkHit>, String> {
    let dir = ensure_vault().map_err(|e| e.to_string())?;
    let needle = name.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let mention_re = regex::Regex::new(&format!(r"(?i)\b{}\b", regex::escape(&needle)))
        .map_err(|e| e.to_string())?;

    let mut out: Vec<BacklinkHit> = Vec::new();
    let entries = fs::read_dir(&dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() || !is_markdown(&p) { continue; }
        let stem = match p.file_stem().and_then(|s| s.to_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        if stem.eq_ignore_ascii_case(name) { continue; }
        let body = match fs::read_to_string(&p) { Ok(b) => b, Err(_) => continue };
        let links = extract_links(&body);
        let links_this = links.iter().any(|l| l.eq_ignore_ascii_case(name));

        for (i, line) in body.lines().enumerate() {
            let has_link = line.to_lowercase().contains(&format!("[[{}", needle));
            if has_link {
                out.push(BacklinkHit {
                    note: stem.clone(),
                    line_no: i + 1,
                    context: line.trim().chars().take(160).collect(),
                    linked: true,
                });
            } else if include_mentions && !links_this && mention_re.is_match(line) {
                out.push(BacklinkHit {
                    note: stem.clone(),
                    line_no: i + 1,
                    context: line.trim().chars().take(160).collect(),
                    linked: false,
                });
            }
        }
    }

    out.sort_by(|a, b| a.note.cmp(&b.note).then(a.line_no.cmp(&b.line_no)));
    Ok(out)
}

#[tauri::command]
async fn backlinks_with_context(name: String, include_mentions: Option<bool>) -> Result<Vec<BacklinkHit>, String> {
    let mentions = include_mentions.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || backlinks_impl(&name, mentions))
        .await
        .map_err(|e| format!("backlinks task failed: {e}"))?
}

#[tauri::command]
async fn sync_vault() -> Result<SyncResult, String> {
    tauri::async_runtime::spawn_blocking(sync_vault_blocking)
        .await
        .map_err(|e| format!("sync task failed: {e}"))
}

/// `git init` the vault (plus an initial commit). Used by the UI's
/// "initialise repo" affordance when the vault isn't tracked yet.
#[tauri::command]
async fn git_init() -> Result<SyncResult, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let dir = match ensure_vault() {
            Ok(d) => d,
            Err(e) => {
                return SyncResult {
                    ok: false,
                    steps: vec![],
                    error: Some(format!("vault dir: {e}")),
                    state: git_state_blocking(),
                }
            }
        };
        let mut steps = Vec::new();
        if dir.join(".git").exists() {
            steps.push("init: already a repo".into());
        } else {
            match run_git(&dir, &["init"]) {
                Ok(_) => steps.push("init: ok".into()),
                Err(e) => {
                    return SyncResult {
                        ok: false,
                        steps,
                        error: Some(format!("init: {e}")),
                        state: git_state_blocking(),
                    }
                }
            }
            let _ = run_git(&dir, &["add", "-A"]);
            let _ = run_git(&dir, &["commit", "-m", "cuneifox: initial vault snapshot"]);
            steps.push("commit: initial".into());
        }
        SyncResult {
            ok: true,
            steps,
            error: None,
            state: git_state_blocking(),
        }
    })
    .await
    .map_err(|e| format!("git init task failed: {e}"))
}

/* ============================ seed + run ============================ */

fn seed_vault_if_empty() -> std::io::Result<()> {
    let dir = ensure_vault()?;
    let has_md = WalkDir::new(&dir)
        .max_depth(1)
        .into_iter()
        .filter_map(|e| e.ok())
        .any(|e| e.path().is_file() && is_markdown(e.path()));
    if has_md {
        return Ok(());
    }

    let samples: [(&str, &str); 3] = [
        (
            "Welcome",
            "# Welcome to cuneifox\n\nA local-first markdown vault with a phosphor glow.\n\nStart here: [[Getting Started]]\n\nThen explore the [[Graph Theory]] note to see how links connect.\n",
        ),
        (
            "Getting Started",
            "# Getting Started\n\n- **Ctrl+K** opens the command palette.\n- Type in the editor; the preview updates instantly.\n- Use `[[Note Name]]` to link between notes.\n- Double-click a note in the sidebar to rename it.\n\nBack to [[Welcome]]. Related ideas live in [[Graph Theory]].\n",
        ),
        (
            "Graph Theory",
            "# Graph Theory\n\nEvery `[[wikilink]]` becomes an edge in the node graph.\n\nThis note links back to [[Welcome]] and forward to [[Getting Started]].\n\nTry dragging the glowing nodes, scroll to zoom, or drag empty space to pan.\n",
        ),
    ];

    for (name, body) in samples {
        fs::write(dir.join(format!("{name}.md")), body)?;
    }
    Ok(())
}

/* ==================== cognitive engine commands ==================== */

pub struct LabState(pub Mutex<ExperimentalLabConfig>);

#[tauri::command]
fn get_lab_config(state: tauri::State<'_, LabState>) -> Result<ExperimentalLabConfig, String> {
    Ok(state.0.lock().map_err(|e| e.to_string())?.clone())
}

#[tauri::command]
fn set_lab_config(config: ExperimentalLabConfig, state: tauri::State<'_, LabState>) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    *guard = config;
    Ok(())
}

#[tauri::command]
async fn get_cognitive_dashboard(state: tauri::State<'_, LabState>) -> Result<CognitiveDashboardPayload, String> {
    let cfg = state.0.lock().map_err(|e| e.to_string())?.clone();
    tauri::async_runtime::spawn_blocking(move || cognitive_engine::build_dashboard(&cfg))
        .await
        .map_err(|e| format!("dashboard task failed: {e}"))?
}

#[tauri::command]
async fn activate_node(note_id: String) -> Result<NodeActivationPayload, String> {
    tauri::async_runtime::spawn_blocking(move || cognitive_engine::activate_node_impl(&note_id, 0.6, 3))
        .await
        .map_err(|e| format!("activation task failed: {e}"))?
}

#[tauri::command]
async fn submit_recall_diff(note_id: String, attempt: String) -> Result<RecallDiffResult, String> {
    tauri::async_runtime::spawn_blocking(move || cognitive_engine::submit_recall_diff_impl(&note_id, &attempt))
        .await
        .map_err(|e| format!("recall diff task failed: {e}"))?
}

#[tauri::command]
fn toggle_pin_position(note_id: String, coords: Option<[f64; 2]>) -> Result<(), String> {
    cognitive_engine::toggle_pin_position_impl(&note_id, coords)
}

#[tauri::command]
fn get_pinned_position(note_id: String) -> Option<[f64; 2]> {
    cognitive_engine::get_pinned_pos(&note_id)
}

#[tauri::command]
fn get_context_anchor(note_id: String) -> Result<ContextAnchor, String> {
    cognitive_engine::get_context_anchor_impl(&note_id)
}

#[tauri::command]
fn record_context_anchor(note_id: String, palette: String, tone_hz: Option<f64>) -> Result<(), String> {
    cognitive_engine::record_context_anchor_impl(&note_id, &palette, tone_hz)
}

#[tauri::command]
fn note_due_for_recall(note_id: String) -> bool {
    cognitive_engine::is_due_for_recall(&note_id)
}

#[tauri::command]
async fn scan_open_loops() -> Result<Vec<OpenLoop>, String> {
    tauri::async_runtime::spawn_blocking(cognitive_engine::scan_zeigarnik)
        .await
        .map_err(|e| format!("scan task failed: {e}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|_app| {
            if let Err(e) = seed_vault_if_empty() {
                eprintln!("[cuneifox] vault seed failed: {e}");
            }
            Ok(())
        })
        .manage(LabState(Mutex::new(ExperimentalLabConfig::default())))
        .invoke_handler(tauri::generate_handler![
            list_notes,
            read_note,
            save_note,
            delete_note,
            rename_note,
            search_notes,
            get_graph_data,
            daily_note,
            outgoing_links,
            git_status,
            sync_vault,
            git_init,
            get_lab_config,
            set_lab_config,
            get_cognitive_dashboard,
            activate_node,
            submit_recall_diff,
            toggle_pin_position,
            get_pinned_position,
            get_context_anchor,
            record_context_anchor,
            note_due_for_recall,
            scan_open_loops,
            related_notes,
            backlinks_with_context,
            ranked_search
        ])
        .run(tauri::generate_context!())
        .expect("error while running cuneifox");
}
