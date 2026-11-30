//! Offline ranked search: BM25 term scoring with character-trigram fuzzy
//! matching for typo tolerance. Pure std — no new crates.
//!
//! Kept deliberately dependency-free and IO-free so it can be unit-tested
//! and so `lib.rs` stays thin: lib.rs does the disk reads, this module only
//! scores text it is handed.

use serde::Serialize;
use std::collections::{HashMap, HashSet};

/// One ranked result returned to the frontend.
#[derive(Serialize, Clone)]
pub struct SearchHit {
    pub name: String,
    pub score: f64,
    /// Body excerpt with matches wrapped in U+0002 .. U+0003 so the UI can
    /// build highlight spans without re-parsing anything.
    pub snippet: String,
}

const K1: f64 = 1.2;
const B: f64 = 0.75;
const NAME_BOOST: f64 = 2.5;
const FUZZY_MIN: f64 = 0.62;
const FUZZY_WEIGHT: f64 = 0.55;
const SNIPPET_RADIUS: usize = 70;

/// Lowercase alphanumeric tokens, length >= 2 (drops single-letter noise).
fn tokenize(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in s.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                cur.push(lc);
            }
        } else if !cur.is_empty() {
            if cur.chars().count() >= 2 {
                out.push(std::mem::take(&mut cur));
            } else {
                cur.clear();
            }
        }
    }
    if cur.chars().count() >= 2 {
        out.push(cur);
    }
    out
}

fn trigrams(s: &str) -> HashSet<(char, char, char)> {
    let chars: Vec<char> = s.chars().collect();
    let mut set = HashSet::new();
    if chars.len() < 3 {
        if !chars.is_empty() {
            let mut p = chars.clone();
            while p.len() < 3 {
                p.push('\u{0}');
            }
            set.insert((p[0], p[1], p[2]));
        }
        return set;
    }
    for w in chars.windows(3) {
        set.insert((w[0], w[1], w[2]));
    }
    set
}

fn trigram_sim(a: &HashSet<(char, char, char)>, b: &HashSet<(char, char, char)>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = a.intersection(b).count() as f64;
    let union = a.union(b).count() as f64;
    if union == 0.0 { 0.0 } else { inter / union }
}

/// Classic Levenshtein edit distance over chars (small strings only).
fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let (n, m) = (a.len(), b.len());
    if n == 0 { return m; }
    if m == 0 { return n; }
    let mut prev: Vec<usize> = (0..=m).collect();
    let mut cur = vec![0usize; m + 1];
    for i in 1..=n {
        cur[0] = i;
        for j in 1..=m {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[m]
}

/// 1.0 = identical, 0.0 = totally different. Normalized by the longer length.
fn edit_sim(a: &str, b: &str) -> f64 {
    let max = a.chars().count().max(b.chars().count());
    if max == 0 { return 0.0; }
    1.0 - (levenshtein(a, b) as f64 / max as f64)
}

/// Build a case-insensitive snippet window around the first hit, with every
/// query-term occurrence inside the window marked by U+0002/U+0003.
fn make_snippet(body: &str, terms: &[String]) -> String {
    if body.is_empty() {
        return String::new();
    }
    let lower = body.to_lowercase();
    let mut first: Option<usize> = None;
    for t in terms {
        if let Some(pos) = lower.find(t.as_str()) {
            first = Some(first.map_or(pos, |f: usize| f.min(pos)));
            if pos == 0 { break; }
        }
    }
    let Some(hit) = first else {
        // no literal hit (fuzzy-only match): show the head of the note
        let head: String = body.chars().take(SNIPPET_RADIUS * 2).collect();
        return head.replace('\n', " ").trim().to_string();
    };
    let start = hit.saturating_sub(SNIPPET_RADIUS);
    let end = (hit + SNIPPET_RADIUS).min(body.len());
    // snap to char boundaries so we never slice mid-UTF-8
    let mut s = start;
    while s > 0 && !body.is_char_boundary(s) { s -= 1; }
    let mut e = end;
    while e < body.len() && !body.is_char_boundary(e) { e += 1; }
    let window = &body[s..e];

    // mark matches within the window (case-insensitive, byte-safe rebuild)
    let wl = window.to_lowercase();
    let mut marks: Vec<(usize, usize)> = Vec::new();
    for t in terms {
        let mut from = 0usize;
        while let Some(p) = wl[from..].find(t.as_str()) {
            let abs = from + p;
            marks.push((abs, abs + t.len()));
            from = abs + t.len().max(1);
            if from >= wl.len() { break; }
        }
    }
    marks.sort();

    let mut out = String::new();
    let mut cursor = 0usize;
    for (ms, me) in marks {
        if ms < cursor { continue; }
        out.push_str(&window[cursor..ms]);
        out.push('\u{2}');
        out.push_str(&window[ms..me]);
        out.push('\u{3}');
        cursor = me;
    }
    out.push_str(&window[cursor..]);

    let mut cleaned = out.replace('\n', " ").trim().to_string();
    if s > 0 { cleaned.insert_str(0, "\u{2026} "); }
    if e < body.len() { cleaned.push_str(" \u{2026}"); }
    cleaned
}

/// Rank `docs` (name, body) against `query`. Returns at most `limit` hits,
/// best first. Empty query yields an empty vec.
pub fn ranked_search(docs: &[(String, String)], query: &str, limit: usize) -> Vec<SearchHit> {
    let terms = tokenize(query);
    if terms.is_empty() || docs.is_empty() {
        return Vec::new();
    }

    let n_docs = docs.len() as f64;

    // Pre-tokenize every doc once (body + name share the same term space).
    struct Doc<'a> {
        name: &'a str,
        body: &'a str,
        terms: HashMap<String, f64>,
        len: f64,
        name_terms: HashSet<String>,
    }
    let mut prepared: Vec<Doc> = Vec::with_capacity(docs.len());
    for (name, body) in docs {
        let bt = tokenize(body);
        let mut tf: HashMap<String, f64> = HashMap::new();
        let mut len = 0f64;
        for t in &bt {
            *tf.entry(t.clone()).or_insert(0.0) += 1.0;
            len += 1.0;
        }
        let name_terms: HashSet<String> = tokenize(name).into_iter().collect();
        prepared.push(Doc { name, body, terms: tf, len, name_terms });
    }
    let avgdl = {
        let total: f64 = prepared.iter().map(|d| d.len).sum();
        if prepared.is_empty() { 0.0 } else { total / prepared.len() as f64 }
    };

    // Document frequency per *exact* term.
    let mut df: HashMap<&str, f64> = HashMap::new();
    for d in &prepared {
        for t in d.terms.keys() {
            *df.entry(t.as_str()).or_insert(0.0) += 1.0;
        }
    }

    // Fuzzy fallback per query term: precompute trigram sets of every doc term.
    let mut all_terms: HashSet<&str> = HashSet::new();
    for d in &prepared {
        for t in d.terms.keys() {
            all_terms.insert(t.as_str());
        }
    }
    let term_trigrams: HashMap<&str, HashSet<(char, char, char)>> =
        all_terms.iter().map(|t| (*t, trigrams(t))).collect();

    let mut hits: Vec<SearchHit> = Vec::new();

    for d in &prepared {
        let mut score = 0.0;
        for q in &terms {
            let q_tri = trigrams(q);
            let mut matched = false;

            // exact term
            if let Some(&tf) = d.terms.get(q) {
                let n_q = *df.get(q.as_str()).unwrap_or(&0.0);
                let idf = ((n_docs - n_q + 0.5) / (n_q + 0.5) + 1.0).ln();
                let denom = tf + K1 * (1.0 - B + B * (d.len / avgdl.max(1e-9)));
                score += idf * (tf * (K1 + 1.0)) / denom;
                matched = true;
            } else {
                // fuzzy: trigram prefilter, then precise edit-distance
                let q_len = q.chars().count();
                let mut best = 0.0f64;
                for t in d.terms.keys() {
                    let t_len = t.chars().count();
                    // cheap length guard: skip wildly different lengths
                    if (q_len as isize - t_len as isize).abs() > 3 { continue; }
                    if let Some(tt) = term_trigrams.get(t.as_str()) {
                        // trigram gate — cheap reject, then confirm with edit distance
                        if trigram_sim(&q_tri, tt) < 0.05 { continue; }
                    }
                    let sim = edit_sim(q, t);
                    if sim > best { best = sim; }
                    if best >= 0.999 { break; }
                }
                if best >= FUZZY_MIN {
                    let tf = d.terms.values().copied().fold(0.0, f64::max).min(1.0);
                    score += best * FUZZY_WEIGHT * tf;
                    matched = true;
                }
            }

            if d.name_terms.contains(q) {
                score *= 1.0; // handled below with a flat boost
                score += NAME_BOOST;
            }
            let _ = matched;
        }
        if score <= 0.0 { continue; }
        hits.push(SearchHit {
            name: d.name.to_string(),
            score,
            snippet: make_snippet(d.body, &terms),
        });
    }

    hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    hits.truncate(limit.max(1));
    hits
}

#[cfg(test)]
mod tests {
    use super::*;

    fn docs() -> Vec<(String, String)> {
        vec![
            ("forgetting.md".into(), "Notes on memory and how memory decays over time.".into()),
            ("git.md".into(), "How to commit and push with git.".into()),
            ("fox.md".into(), "A vulpine phosphor terminal theme.".into()),
        ]
    }

    #[test]
    fn exact_term_ranks() {
        let r = ranked_search(&docs(), "memory", 5);
        assert_eq!(r.first().map(|h| h.name.as_str()), Some("forgetting.md"));
    }

    #[test]
    fn fuzzy_typo_matches() {
        let r = ranked_search(&docs(), "memry", 5);
        assert!(r.iter().any(|h| h.name == "forgetting.md"));
    }

    #[test]
    fn name_boost_wins() {
        let r = ranked_search(&docs(), "fox", 5);
        assert_eq!(r.first().map(|h| h.name.as_str()), Some("fox.md"));
    }

    #[test]
    fn snippet_marks_matches() {
        let r = ranked_search(&docs(), "git", 5);
        assert!(r[0].snippet.contains('\u{2}'));
    }

    #[test]
    fn empty_query_is_empty() {
        assert!(ranked_search(&docs(), "   ", 5).is_empty());
    }
}
