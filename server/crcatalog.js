'use strict';
// Crunchyroll's whole catalog, for Browse's "On Crunchyroll". AniList lists Crunchyroll for many shows but
// not all, and the server can't ask Crunchyroll itself (it needs a signed-in browser), so the extension
// reads Crunchyroll's A-Z list of series about once a week (status.wantCrCatalog) and posts it here.
// Titles are matched to the catalog's: a Crunchyroll series is one franchise's seasons together, so a
// match marks that entry and the TV/ONA seasons of its franchise.
const { catalog } = require('./db');
const state = require('./state');
const { normalizeTitle } = require('./util');

const WEEK_MS = 7 * 86400e3;
const ASK_GAP_MS = 6 * 3600e3; // a failed or unanswered read is asked for again after this

/** Should the next extension sync read the catalog? Marks the ask so one sync does it, not every one. */
function wanted(now = Date.now()) {
  const s = state.get('crCatalog') || {};
  if (s.loadedAt && now - Date.parse(s.loadedAt) < WEEK_MS) return false;
  if (s.askedAt && now - Date.parse(s.askedAt) < ASK_GAP_MS) return false;
  state.set('crCatalog', { ...s, askedAt: new Date(now).toISOString() });
  return true;
}

const putStmt = catalog.prepare(`INSERT INTO catalog_cr_series (series_id, title, slug, kind, norm, seen_at) VALUES (@id, @title, @slug, @kind, @norm, @at)
  ON CONFLICT(series_id) DO UPDATE SET title = excluded.title, slug = excluded.slug, kind = excluded.kind, norm = excluded.norm, seen_at = excluded.seen_at`);

/**
 * Store a full read ([{ id, title, slug, type }]). A read much shorter than the last one is taken as cut
 * short and changes nothing; series gone from a full read are dropped.
 */
function store(items, now = new Date().toISOString()) {
  const rows = (Array.isArray(items) ? items : [])
    .filter((x) => x && typeof x.id === 'string' && /^[A-Z0-9]{6,20}$/i.test(x.id) && typeof x.title === 'string' && x.title.trim())
    .map((x) => ({ id: x.id, title: x.title.trim().slice(0, 300), slug: typeof x.slug === 'string' ? x.slug.slice(0, 200) : null,
      kind: x.type === 'movie_listing' ? 'movie' : 'series', norm: normalizeTitle(x.title), at: now }));
  const before = state.get('crCatalog') || {};
  if (rows.length < 300 || (before.count && rows.length < before.count * 0.8)) return { stored: 0, reason: `only ${rows.length} series in the read` };
  catalog.transaction(() => {
    for (const r of rows) putStmt.run(r);
    catalog.prepare('DELETE FROM catalog_cr_series WHERE seen_at <> ?').run(now);
  })();
  state.set('crCatalog', { ...before, loadedAt: now, count: rows.length, askedAt: null });
  require('./browse').invalidate();
  return { stored: rows.length };
}

/** Crunchyroll series id by normalized title. */
function titles() {
  const m = new Map();
  for (const r of catalog.prepare('SELECT series_id, norm FROM catalog_cr_series').all()) if (r.norm && !m.has(r.norm)) m.set(r.norm, r.series_id);
  return m;
}

const SEASONS = new Set(['TV', 'ONA']);
// "Digimon Adventure: (2020)": a year in brackets tells remakes apart, it isn't part of the name. Other
// labels stay ("Akagi (Drama)" is the live-action show, not the anime).
const unbracket = (title) => normalizeTitle(String(title).replace(/\(\s*(19|20)\d\d\s*\)/g, ' '));

/**
 * The catalog entries on Crunchyroll: mal_id -> series id, given Browse's franchises (each entry's
 * `search` holds its titles, normalized and padded with spaces). An exact title match first; then,
 * for Crunchyroll titles that matched nothing, the same without a bracketed label, and a series name
 * of two words or more that starts a TV/ONA title ("Code Geass" for "Code Geass: Lelouch of the
 * Rebellion") when at most three franchises have such a title.
 */
function onCrunchyroll(franchises) {
  const rows = catalog.prepare('SELECT series_id, title, norm FROM catalog_cr_series').all();
  const out = new Map();
  if (!rows.length) return out;
  const byTitle = new Map(); // normalized title -> [{ e, f }]
  for (const f of franchises) for (const e of f.entries) for (const t of e.search) {
    const k = t.trim();
    if (!byTitle.has(k)) byTitle.set(k, []);
    byTitle.get(k).push({ e, f });
  }
  const hits = new Map(); // franchise -> series id (from a TV/ONA match)
  const mark = (e, f, id) => { if (!out.has(e.malId)) out.set(e.malId, id); if (SEASONS.has(e.format) && !hits.has(f)) hits.set(f, id); };
  const left = [];
  for (const r of rows) {
    const found = byTitle.get(r.norm) || byTitle.get(unbracket(r.title));
    if (found) for (const { e, f } of found) mark(e, f, r.series_id);
    else left.push(r);
  }
  if (left.length) {
    const keys = [...byTitle.keys()];
    for (const r of left) {
      const name = unbracket(r.title);
      if (name.split(' ').length < 2) continue;
      const fr = new Map();
      for (const k of keys) {
        if (!k.startsWith(`${name} `)) continue;
        for (const { e, f } of byTitle.get(k)) if (SEASONS.has(e.format)) { if (!fr.has(f)) fr.set(f, []); fr.get(f).push(e); }
      }
      if (!fr.size || fr.size > 3) continue;
      for (const [f, es] of fr) for (const e of es) mark(e, f, r.series_id);
    }
  }
  // A Crunchyroll series is the franchise's seasons together.
  for (const [f, id] of hits) for (const e of f.entries) if (SEASONS.has(e.format) && !out.has(e.malId)) out.set(e.malId, id);
  return out;
}

module.exports = { wanted, store, onCrunchyroll, titles };
