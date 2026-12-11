'use strict';
// Crunchyroll history ingest. History rows arrive from the browser extension (or a manual export),
// are stored in cr_history, mapped to MAL entries, and applied as watched episodes.
//
// Mapping order for a row:
//   1. a season rule in cr_season_map (season id + episode range -> MAL id + offset)
//   2. episode-title match against episode titles already in the library
//   3. AniList search on "series + season" (auto rule, flagged for review)
const { db, catalog } = require('./db');
const anilist = require('./sources/anilist');
const library = require('./library');
const sync = require('./sync');
const { normalizeTitle, isWatchedPlay } = require('./util');

const upsertRowStmt = db.prepare(`
INSERT INTO cr_history (episode_id, series_id, series_title, season_id, season_title, season_number, episode_number,
  episode_title, duration_s, playhead, fully_watched, date_played, thumb_url, applied)
VALUES (@episode_id, @series_id, @series_title, @season_id, @season_title, @season_number, @episode_number,
  @episode_title, @duration_s, @playhead, @fully_watched, @date_played, @thumb_url, 0)
ON CONFLICT(episode_id) DO UPDATE SET
  playhead=excluded.playhead, fully_watched=MAX(cr_history.fully_watched, excluded.fully_watched),
  date_played=excluded.date_played, thumb_url=COALESCE(excluded.thumb_url, cr_history.thumb_url),
  applied=CASE WHEN excluded.date_played > cr_history.date_played OR excluded.fully_watched > cr_history.fully_watched THEN 0 ELSE cr_history.applied END
WHERE excluded.date_played >= cr_history.date_played
`);
const ruleStmt = db.prepare('SELECT * FROM cr_season_map WHERE season_id = ? AND ? BETWEEN ep_from AND ep_to ORDER BY ep_from DESC LIMIT 1');
const anyRuleStmt = db.prepare('SELECT * FROM cr_season_map WHERE season_id = ? LIMIT 1');
const insertRuleStmt = db.prepare(`INSERT OR REPLACE INTO cr_season_map (season_id, ep_from, ep_to, mal_id, ep_offset, source, series_title, season_title, needs_review)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const setMappingStmt = db.prepare('UPDATE cr_history SET mal_id = ?, mal_episode = ?, map_source = ? WHERE episode_id = ?');
const pendingStmt = db.prepare('SELECT * FROM cr_history WHERE applied = 0 ORDER BY date_played');
const markAppliedStmt = db.prepare('UPDATE cr_history SET applied = 1 WHERE episode_id = ?');
const getEpStmt = db.prepare('SELECT watched FROM episode_sync WHERE mal_id = ? AND episode_number = ?');
// A watched row (yours) for an episode the show didn't list yet; its title is a shared fact (merge).
const insertEpStmt = db.prepare(`INSERT INTO episode_watch (mal_id, episode_number, season, watched, watched_at, updated_at)
  VALUES (?, ?, 1, 1, ?, CURRENT_TIMESTAMP)`);
const episodeFacts = require('./episodes');
const markEpStmt = db.prepare('UPDATE episode_watch SET watched = 1, watched_at = COALESCE(watched_at, ?), updated_at = CURRENT_TIMESTAMP WHERE mal_id = ? AND episode_number = ? AND watched = 0');
const totalStmt = db.prepare('SELECT COALESCE(a.total_episodes, m.episodes) AS total FROM anime a LEFT JOIN media m USING(mal_id) WHERE a.mal_id = ?');
const logStmt = db.prepare('INSERT INTO sync_log (source, summary) VALUES (?, ?)');
const putLinkStmt = catalog.prepare(`INSERT INTO catalog_episode_links (mal_id, episode_number, audio, url, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(mal_id, episode_number, audio) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at`);

/** Accepts either raw Crunchyroll watch-history items or the extension's compact rows. */
function normalizeRow(x) {
  if (x.panel || x.date_played) {
    const m = x.panel?.episode_metadata;
    if (!m) return null;
    const thumbs = x.panel?.images?.thumbnail?.[0] || [];
    const thumb = (thumbs.find((t) => t.width >= 600) || thumbs[thumbs.length - 1] || {}).source || null;
    return {
      episode_id: x.id || x.panel.id, series_id: m.series_id || x.parent_id || null, series_title: m.series_title,
      season_id: m.season_id || null, season_title: m.season_title || null, season_number: m.season_number ?? null,
      episode_number: m.episode_number ?? null, episode_title: x.panel.title || null,
      duration_s: Math.round((m.duration_ms || 0) / 1000), playhead: x.playhead || 0,
      fully_watched: x.fully_watched ? 1 : 0, date_played: x.date_played, thumb_url: thumb
    };
  }
  if (!x.episodeId || !x.seriesTitle || !x.datePlayed) return null;
  return {
    episode_id: x.episodeId, series_id: x.seriesId || null, series_title: x.seriesTitle, season_id: x.seasonId || null,
    season_title: x.seasonTitle || null, season_number: x.seasonNumber ?? null, episode_number: x.episodeNumber ?? null,
    episode_title: x.episodeTitle || null, duration_s: Number(x.durationS || 0), playhead: Number(x.playhead || 0),
    fully_watched: x.fullyWatched ? 1 : 0, date_played: x.datePlayed, thumb_url: x.thumb || null
  };
}

function titleIndex() {
  const index = new Map();
  for (const r of db.prepare(`SELECT mal_id, episode_number, title FROM episode_sync WHERE title IS NOT NULL AND title NOT LIKE 'Episode %'`).all()) {
    const key = normalizeTitle(r.title);
    if (!key) continue;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push([r.mal_id, r.episode_number]);
  }
  return index;
}

/** Try to map a whole Crunchyroll season from episode titles; returns a rule or null. */
function ruleFromTitles(rows, index) {
  const votes = new Map();
  for (const r of rows) {
    for (const [mal, ep] of index.get(normalizeTitle(r.episode_title)) || []) {
      const v = votes.get(mal) || { n: 0, offsets: new Map() };
      v.n += 1;
      if (r.episode_number) v.offsets.set(r.episode_number - ep, (v.offsets.get(r.episode_number - ep) || 0) + 1);
      votes.set(mal, v);
    }
  }
  const best = [...votes.entries()].sort((a, b) => b[1].n - a[1].n)[0];
  if (!best) return null;
  const [mal, v] = best;
  if (v.n < Math.min(2, rows.length) || v.n / rows.length < 0.4) return null;
  const offset = [...v.offsets.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  return { mal, offset, source: 'title' };
}

function seasonQuery(row) {
  const st = row.season_title || '';
  if (!st || /^(season )?0?1$/i.test(st)) return row.series_title;
  if (normalizeTitle(st).includes(normalizeTitle(row.series_title).split(' ').slice(0, 2).join(' '))) return st;
  return `${row.series_title} ${st}`;
}

function pickCandidate(query, cands) {
  const q = normalizeTitle(query);
  const exact = cands.find((m) => [m.title?.english, m.title?.romaji].some((t) => normalizeTitle(t) === q));
  if (exact) return { media: exact, confident: true };
  const tv = cands.find((m) => ['TV', 'ONA', 'TV_SHORT'].includes(m.format));
  return { media: tv || cands[0], confident: false };
}

/**
 * A season rule from AniList search candidates, using only what the catalog already has. Returns
 * the rule, or { needFull: [malIds] } when the continuous-numbering offset needs prequel metadata
 * that isn't fetched yet (the caller fetches it, or queues it, and asks again).
 */
function ruleFromCandidates(row, minEpisode, cands) {
  if (!cands?.length) return null;
  const { media, confident } = pickCandidate(seasonQuery(row), cands);
  // Continuous numbering: season 2 starting at "13" after a 12-episode season 1 means offset 12.
  let offset = 0;
  if (minEpisode > 1) {
    const full = (id) => db.prepare('SELECT is_full FROM media WHERE mal_id = ?').get(id)?.is_full;
    if (!full(media.idMal)) return { needFull: [media.idMal], media };
    let sum = 0; let cur = media.idMal; const chain = [];
    for (let hops = 0; hops < 6; hops += 1) {
      const prev = db.prepare(`SELECT m.mal_id, m.episodes, m.is_full FROM media_relation r JOIN media m ON m.mal_id = r.related_mal_id
        WHERE r.mal_id = ? AND r.relation_type = 'PREQUEL' AND m.format IN ('TV','ONA','TV_SHORT') ORDER BY m.start_date DESC LIMIT 1`).get(cur);
      if (!prev || !prev.episodes) break;
      if (!prev.is_full) return { needFull: [prev.mal_id], media };
      sum += prev.episodes; chain.push(sum); cur = prev.mal_id;
    }
    // Use the largest prequel total that the first watched episode number lies beyond.
    offset = chain.filter((t) => minEpisode > t).pop() || 0;
  }
  return { media, rule: { mal: media.idMal, offset, source: confident ? 'anilist' : 'anilist-guess', needsReview: !confident } };
}

/** Single-user mode: search AniList now and fetch what the offset needs as it goes. */
async function ruleFromAniList(row, minEpisode) {
  const cands = await anilist.search(seasonQuery(row), 6);
  for (let round = 0; round < 8; round += 1) {
    const r = ruleFromCandidates(row, minEpisode, cands);
    if (!r) return null;
    if (r.needFull) {
      await anilist.fetchFullByMalIds(r.needFull).catch(() => {});
      // Without the prequel metadata a guessed offset would be saved for good.
      if (anilist.isBlocked() && !db.prepare('SELECT is_full FROM media WHERE mal_id = ?').get(r.needFull[0])?.is_full) throw new anilist.AniListBlockedError();
      continue;
    }
    if (!library.isInLibrary(r.media.idMal)) library.addToLibrary(anilist.toLibraryAnime(r.media));
    return r.rule;
  }
  return null;
}

/**
 * Hosted mode: a search job finished; match this account's waiting season from its candidates and
 * apply the plays that were waiting (no network). Returns { done } or { needFull } to try again later.
 */
async function resolveWaitingSeason(seasonKey, sample, minEpisode, cands) {
  const r = ruleFromCandidates(sample, minEpisode, cands);
  if (r?.needFull) return { needFull: r.needFull };
  const rule = r?.rule || { mal: 0, offset: 0, source: 'unresolved', needsReview: true };
  if (r?.media && !library.isInLibrary(r.media.idMal)) library.addToLibrary(anilist.toLibraryAnime(r.media));
  insertRuleStmt.run(seasonKey, 0, 100000, rule.mal, rule.offset, rule.source, sample.series_title, sample.season_title, rule.needsReview ? 1 : 0);
  // A confident match is this account's vote; a guess waits for the account to confirm it.
  if (rule.mal && !rule.needsReview) require('./catalog/claims').claimSeason(seasonKey, rule.mal, rule.offset);
  await ingest([]); // the waiting plays of this season now have a rule
  return { done: true, malId: rule.mal };
}

function ensureInLibrary(malId) {
  const media = db.prepare('SELECT * FROM media WHERE mal_id = ?').get(malId);
  library.addToLibrary({ malId, title: media?.title || `MAL ${malId}`, titleEnglish: media?.title_english || '', imageUrl: media?.cover_url || '',
    releaseDate: media?.start_date || null, totalEpisodes: media?.episodes ?? null });
}

const startDateStmt = db.prepare('SELECT start_date, status FROM media WHERE mal_id = ?');

function applyRow(row) {
  if (!row.mal_id || !row.mal_episode || row.mal_episode < 1) return 'unmapped';
  if (!isWatchedPlay({ fullyWatched: row.fully_watched, playhead: row.playhead, durationS: row.duration_s })) return 'partial';
  // Premiere guard: a play from before the show aired belongs to a different season, so it never counts here.
  const media = startDateStmt.get(row.mal_id);
  // A season that hasn't aired can't have been watched: old imports put earlier seasons' plays on
  // sequels with no start date yet, where the date check below can't help. Only plays older than two
  // weeks count as that; a recent play wins over a cached status that may lag a fresh premiere.
  if (media?.status === 'NOT_YET_RELEASED' && !media.start_date && row.date_played
    && Date.now() - new Date(row.date_played).getTime() > 14 * 86400000) return 'before-premiere';
  const start = media?.start_date;
  if (start && row.date_played && new Date(row.date_played).getTime() < new Date(start).getTime() - 2 * 86400000) return 'before-premiere';
  const existing = getEpStmt.get(row.mal_id, row.mal_episode);
  if (existing) {
    if (existing.watched) return 'already';
    markEpStmt.run(row.date_played, row.mal_id, row.mal_episode);
    return 'marked';
  }
  const total = totalStmt.get(row.mal_id)?.total;
  if (total && row.mal_episode > total) return 'beyond-total';
  insertEpStmt.run(row.mal_id, row.mal_episode, row.date_played);
  if (row.episode_title) episodeFacts.merge(row.mal_id, row.mal_episode, { title: row.episode_title }, 'crunchyroll');
  return 'marked';
}

/** Ingest rows, resolve mappings, apply watched state. */
/**
 * The tracker follows one Crunchyroll account: the first one that syncs. History from any other account
 * (someone else signed in to Crunchyroll in the same browser) is refused instead of merged into yours.
 * Returns the refusal message, or null when the history may come in. Extensions before 1.15.6 don't say
 * whose history it is and are let through.
 */
function otherAccount(account) {
  const id = account && typeof account.id === 'string' ? account.id.slice(0, 80) : '';
  if (!id) return null;
  const profile = typeof account.profile === 'string' && account.profile ? account.profile.slice(0, 80) : null;
  const state = require('./state');
  const known = state.get('crAccount');
  if (!known || !known.id) { state.set('crAccount', { id, profile }); return null; }
  const refuse = "Crunchyroll is signed in to a different account than the one Tsuzuku follows, so this sync was skipped. Sign back in to your own account (or use a separate Chrome profile for others).";
  if (known.id !== id) return refuse;
  if (profile && known.profile && profile !== known.profile) return refuse.replace('a different account', 'a different profile');
  if (profile && !known.profile) state.set('crAccount', { id, profile });
  return null;
}

async function ingest(rawRows, { source = 'extension' } = {}) {
  const rows = rawRows.map(normalizeRow).filter((r) => r && r.series_title && r.date_played);
  const store = db.transaction((list) => { for (const r of list) upsertRowStmt.run(r); });
  store(rows);

  const pending = pendingStmt.all();
  const index = titleIndex();
  const bySeason = new Map();
  for (const r of pending) {
    const key = r.season_id || `${r.series_title}|${r.season_title}`;
    if (!bySeason.has(key)) bySeason.set(key, []);
    bySeason.get(key).push(r);
  }

  const summary = { received: rawRows.length, stored: rows.length, pending: pending.length, marked: 0, already: 0, partial: 0, unmapped: 0, newRules: 0, newAnime: 0, needsReview: 0 };
  const touched = new Set();
  const libraryBefore = new Set(db.prepare('SELECT mal_id FROM watchlist').all().map((r) => r.mal_id));

  for (const [seasonKey, seasonRows] of bySeason) {
    const sample = seasonRows[0];
    // Only resolve unknown seasons when at least one episode was actually watched.
    const anyWatched = seasonRows.some((r) => isWatchedPlay({ fullyWatched: r.fully_watched, playhead: r.playhead, durationS: r.duration_s }));
    if (!anyRuleStmt.get(seasonKey) && anyWatched && !seasonRows.every((r) => r.mal_id)) {
      let rule = ruleFromTitles(seasonRows, index);
      // Hosted mode (D10): ingest never waits on the network. An unknown season becomes a search job
      // for the catalog worker; its plays stay pending until the season is resolved.
      // Hosted mode: what 3+ other accounts agreed on for this exact season comes before any search.
      if (!rule && require('./db').MULTI) {
        const agreed = require('./catalog/claims').seasonConsensus(seasonKey);
        if (agreed) {
          rule = { mal: agreed.mal, offset: agreed.offset, source: 'consensus', needsReview: false };
          if (!library.isInLibrary(agreed.mal)) ensureInLibrary(agreed.mal);
        }
      }
      // Then the Crunchyroll-series reverse index: the catalog knows which shows belong to this
      // Crunchyroll series (AniList links, promoted claims); its Nth TV season, by start date, is
      // season N. Used only when that gives a full answer from catalog data (no network).
      if (!rule && require('./db').MULTI && sample.series_id) {
        const entries = db.prepare(`SELECT * FROM media WHERE cr_series_id = ? AND format IN ('TV','TV_SHORT','ONA') ORDER BY start_date`).all(sample.series_id);
        const n = Number(sample.season_number) || (entries.length === 1 ? 1 : 0);
        const pick = n >= 1 && entries.length >= n ? entries[n - 1] : null;
        if (pick) {
          const minEp = Math.min(...seasonRows.map((r) => r.episode_number).filter((x) => x != null), Infinity);
          const cand = { idMal: pick.mal_id, title: { romaji: pick.title, english: pick.title_english }, format: pick.format, episodes: pick.episodes };
          const r = ruleFromCandidates(sample, Number.isFinite(minEp) ? minEp : 1, [cand]);
          if (r?.rule) {
            rule = { ...r.rule, source: 'cr-series', needsReview: false };
            if (!library.isInLibrary(pick.mal_id)) ensureInLibrary(pick.mal_id);
          } else if (r?.needFull) for (const id of r.needFull) require('./catalog/worker').enqueue('full', { malId: id }, { recency: 1 });
        }
      }
      if (!rule && require('./db').MULTI) {
        const minEp = Math.min(...seasonRows.map((r) => r.episode_number).filter((n) => n != null), Infinity);
        require('./catalog/worker').waitForSearch(seasonQuery(sample), seasonKey, { series_title: sample.series_title, season_title: sample.season_title }, Number.isFinite(minEp) ? minEp : 1);
        summary.deferred = (summary.deferred || 0) + seasonRows.length;
        continue;
      }
      if (!rule) {
        const minEp = Math.min(...seasonRows.map((r) => r.episode_number).filter((n) => n != null), Infinity);
        try { rule = await ruleFromAniList(sample, Number.isFinite(minEp) ? minEp : 1); }
        catch (err) {
          // AniList is blocking the server: leave these plays pending; the browser relay answers the
          // search and the next sync maps them properly instead of saving an "unresolved" rule.
          if (err.code === 'anilist_blocked') { summary.deferred = (summary.deferred || 0) + seasonRows.length; continue; }
          rule = null;
        }
      }
      if (!rule) rule = { mal: 0, offset: 0, source: 'unresolved', needsReview: true };
      insertRuleStmt.run(seasonKey, 0, 100000, rule.mal, rule.offset, rule.source, sample.series_title, sample.season_title, rule.needsReview ? 1 : 0);
      summary.newRules += 1;
      if (rule.needsReview) summary.needsReview += 1;
    }
    for (const r of seasonRows) {
      if (!r.mal_id && r.episode_number != null) {
        const rule = ruleStmt.get(seasonKey, r.episode_number);
        if (rule && rule.mal_id) {
          const resolved = library.resolveOverflow(rule.mal_id, r.episode_number - rule.ep_offset);
          if (resolved.malId !== rule.mal_id && !library.isInLibrary(resolved.malId)) ensureInLibrary(resolved.malId);
          r.mal_id = resolved.malId;
          r.mal_episode = resolved.episodeNumber;
          r.map_source = rule.source;
          setMappingStmt.run(r.mal_id, r.mal_episode, r.map_source, r.episode_id);
        }
      } else if (!r.mal_id && r.episode_number == null) {
        // Movies have no episode number: treat as episode 1.
        const rule = ruleStmt.get(seasonKey, 1);
        if (rule && rule.mal_id) { r.mal_id = rule.mal_id; r.mal_episode = 1; r.map_source = rule.source; setMappingStmt.run(r.mal_id, 1, rule.source, r.episode_id); }
      }
      if (!r.mal_id && ruleStmt.get(seasonKey, r.episode_number ?? 1)?.mal_id === 0) { markAppliedStmt.run(r.episode_id); summary.unmapped += 1; continue; }
      const result = applyRow(r);
      if (result === 'marked') { summary.marked += 1; touched.add(r.mal_id); }
      else if (result === 'already') summary.already += 1;
      else if (result === 'partial') summary.partial += 1;
      else if (result === 'unmapped') summary.unmapped += 1;
      else if (result === 'before-premiere') summary.beforePremiere = (summary.beforePremiere || 0) + 1;
      if (result !== 'unmapped') markAppliedStmt.run(r.episode_id);
    }
  }

  const newAnime = db.prepare('SELECT mal_id FROM watchlist').all().map((r) => r.mal_id).filter((id) => !libraryBefore.has(id));
  summary.newAnime = newAnime.length;
  if (newAnime.length) {
    try { await anilist.fetchFullByMalIds(newAnime); } catch {}
  }
  summary.reactivated = library.reactivate(touched);
  for (const id of new Set([...touched, ...newAnime])) sync.enqueue(id);
  logStmt.run(source, JSON.stringify(summary));
  return summary;
}

/** Crunchyroll seasons whose MAL entry still lacks episode titles/thumbnails, or is airing (new episodes). */
function wantedSeasons(limit = 30) {
  return db.prepare(`
    SELECT r.season_id AS id, MAX(h.date_played) AS last FROM cr_season_map r
    LEFT JOIN cr_history h ON h.season_id = r.season_id
    LEFT JOIN media m ON m.mal_id = r.mal_id
    LEFT JOIN cr_season_fetch f ON f.season_id = r.season_id
    WHERE r.mal_id > 0 AND r.season_id NOT LIKE '%|%' AND (h.season_id IS NOT NULL OR r.source = 'series-pick')
      AND ((
        (f.fetched_at IS NULL OR f.fetched_at < datetime('now', CASE WHEN m.status = 'RELEASING' THEN '-20 hours' ELSE '-14 days' END))
        AND (
        m.status = 'RELEASING'
        OR EXISTS (SELECT 1 FROM episode_sync e WHERE e.mal_id = r.mal_id AND ((e.image_blob IS NULL AND e.image_url IS NULL) OR e.title IS NULL OR e.title GLOB 'Episode [0-9]*'
          OR COALESCE(e.url, '') NOT LIKE '%crunchyroll.com/watch/%'))
        -- Every season you play is checked again every 60 days, so a link Crunchyroll changed later
        -- (it renumbers episode ids now and then) is replaced before you hit the dead one.
        OR f.fetched_at < datetime('now', '-60 days')
        -- A Crunchyroll link that didn't come from Crunchyroll itself (AniList's list, an old import):
        -- Crunchyroll renumbers episode ids, and those go dead (404). Ask for the season's real list.
        OR EXISTS (SELECT 1 FROM catalog_episodes c WHERE c.mal_id = r.mal_id AND c.url LIKE '%crunchyroll.com/watch/%'
          AND COALESCE(c.url_src, '') NOT IN ('crunchyroll', 'crunchyroll-other'))))
      -- Links to another audio version than the season you watched (ids end in their locale, e.g.
      -- GS00365133JAJP / GE00365134ENUS): ask again, at most hourly, until the extension sends matched ones.
      OR (r.season_id GLOB 'GS[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]?*'
        AND (f.fetched_at IS NULL OR f.fetched_at < datetime('now', '-1 hour'))
        AND EXISTS (SELECT 1 FROM episode_sync e WHERE e.mal_id = r.mal_id AND e.url GLOB '*crunchyroll.com/watch/GE[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]?*'
          AND substr(e.url, instr(e.url, '/watch/') + 17) <> substr(r.season_id, 11))))
    GROUP BY r.season_id ORDER BY last IS NULL, last DESC LIMIT ?`).all(limit).map((r) => r.id);
}

/**
 * Library shows you haven't played on Crunchyroll yet (so no season of theirs is known) but whose
 * Crunchyroll series is: the extension fetches that series' season list and the tracker picks the
 * season (chooseSeriesSeasons), so the show gets episode stills and exact Play links before you start.
 */
function wantedSeriesSeasons(limit = 10) {
  const crlinks = require('./crlinks');
  const rows = db.prepare(`
    SELECT w.mal_id AS malId FROM watchlist w JOIN media m ON m.mal_id = w.mal_id
    WHERE COALESCE(w.list_status, '') <> 'dropped' AND m.status IN ('RELEASING', 'FINISHED') AND m.format IN ('TV', 'TV_SHORT', 'ONA')
      AND NOT EXISTS (SELECT 1 FROM cr_season_map r WHERE r.mal_id = w.mal_id AND r.season_id NOT LIKE '%|%')
      AND EXISTS (SELECT 1 FROM episode_sync e WHERE e.mal_id = w.mal_id AND COALESCE(e.url, '') NOT LIKE '%crunchyroll.com/watch/%')
      AND NOT EXISTS (SELECT 1 FROM cr_season_fetch f WHERE f.season_id = 'series:' || w.mal_id AND f.fetched_at > datetime('now', '-3 days'))
    ORDER BY m.status = 'RELEASING' DESC, w.mal_id DESC LIMIT 60`).all();
  const out = [];
  for (const r of rows) {
    const s = crlinks.seriesFor(r.malId);
    if (s?.id) out.push({ malId: r.malId, seriesId: s.id });
    if (out.length >= limit) break;
  }
  return out;
}

/** How well a Crunchyroll season title fits a show's titles: exact beats containment; longer containment wins. */
function seasonFit(seasonTitle, titles) {
  const t = normalizeTitle(seasonTitle);
  if (!t) return 0;
  let best = 0;
  for (const raw of titles) {
    const x = normalizeTitle(raw);
    if (!x) continue;
    if (x === t) return 1e6;
    if (x.includes(t)) best = Math.max(best, t.length);
    else if (t.includes(x)) best = Math.max(best, x.length);
  }
  return best;
}

/**
 * The extension sends the season lists of the series asked for: [{ malId, seasons: [{ id, title,
 * seasonNumber }] }]. Pick each show's season by title (one season only: that one), store it as a
 * mapping rule, and return the season ids whose episode lists the extension should fetch now.
 */
function chooseSeriesSeasons(items) {
  const picked = [];
  const mediaStmt = db.prepare('SELECT title, title_english, synonyms FROM media WHERE mal_id = ?');
  for (const item of (items || []).slice(0, 20)) {
    const malId = Number(item?.malId);
    const seasons = Array.isArray(item?.seasons) ? item.seasons.filter((s) => s?.id) : [];
    if (!malId || !seasons.length) continue;
    catalog.prepare("INSERT OR REPLACE INTO cr_season_fetch (season_id, fetched_at) VALUES (?, CURRENT_TIMESTAMP)").run(`series:${malId}`);
    const m = mediaStmt.get(malId);
    if (!m) continue;
    let syn = []; try { syn = JSON.parse(m.synonyms || '[]'); } catch {}
    const titles = [m.title, m.title_english, ...syn].filter(Boolean);
    const scored = seasons.map((s) => ({ s, fit: seasonFit(s.title, titles) })).sort((a, b) => b.fit - a.fit);
    const best = scored[0];
    const tie = scored[1] && scored[1].fit === best.fit;
    const choice = seasons.length === 1 ? seasons[0] : (best.fit > 0 && !tie ? best.s : null);
    if (!choice) continue;
    const existing = db.prepare('SELECT mal_id FROM cr_season_map WHERE season_id = ?').get(choice.id);
    if (existing && existing.mal_id !== malId) continue; // that season already belongs to another show
    if (!existing) insertRuleStmt.run(choice.id, 0, 100000, malId, 0, 'series-pick', null, choice.title || null, 0);
    picked.push(choice.id);
  }
  return { seasonIds: picked };
}

const epRowStmt = db.prepare('SELECT title, (image_blob IS NOT NULL OR image_url IS NOT NULL) AS hasImage FROM episode_sync WHERE mal_id = ? AND episode_number = ?');
// An aired episode's row in your list (watched state); its facts go through the shared merge, where a
// Crunchyroll watch link outranks MyAnimeList and slug links, and a link the extension picked for the
// audio you watch (audioMatched) outranks one that may be another language's version.
const insertAiredStmt = db.prepare(`INSERT OR IGNORE INTO episode_watch (mal_id, episode_number, season, watched, updated_at)
  VALUES (?, ?, 1, 0, CURRENT_TIMESTAMP)`);

/** Apply full Crunchyroll season episode lists (titles, thumbnails, air dates) sent by the extension. */
async function applySeasonEpisodes(seasons) {
  const images = require('./images');
  const summary = { seasons: 0, titles: 0, images: 0, added: 0 };
  for (const season of seasons || []) {
    if (!season?.seasonId || !Array.isArray(season.episodes)) continue;
    summary.seasons += 1;
    catalog.prepare('INSERT OR REPLACE INTO cr_season_fetch (season_id, fetched_at) VALUES (?, CURRENT_TIMESTAMP)').run(season.seasonId);
    // A season picked from the series' list before you watched it: if Crunchyroll keeps counting
    // from the previous season (episodes 13–24), the first episode it lists is this show's episode 1.
    const picked = db.prepare("SELECT ep_offset FROM cr_season_map WHERE season_id = ? AND source = 'series-pick'").get(season.seasonId);
    if (picked && !picked.ep_offset) {
      const first = Math.min(...season.episodes.map((e) => Number(e.episodeNumber)).filter((n) => Number.isInteger(n) && n > 0), Infinity);
      if (Number.isFinite(first) && first > 1) db.prepare("UPDATE cr_season_map SET ep_offset = ? WHERE season_id = ? AND source = 'series-pick'").run(first - 1, season.seasonId);
    }
    for (const ep of season.episodes) {
      try {
      if (ep.episodeNumber == null) continue;
      const rule = ruleStmt.get(season.seasonId, ep.episodeNumber);
      if (!rule || !rule.mal_id) continue;
      const { malId, episodeNumber } = library.resolveOverflow(rule.mal_id, ep.episodeNumber - rule.ep_offset);
      if (episodeNumber < 1) continue;
      if (!library.isInLibrary(malId)) {
        // Only fill shows already in the library; a rolled-over sequel is added when you watch it.
        if (malId !== rule.mal_id) continue;
        ensureInLibrary(malId);
      }
      const aired = ep.airDate && new Date(ep.airDate).getTime() <= Date.now();
      const url = ep.episodeId ? `https://www.crunchyroll.com/watch/${ep.episodeId}` : '';
      let row = epRowStmt.get(malId, episodeNumber);
      if (!row && aired) {
        const total = totalStmt.get(malId)?.total;
        if (!total || episodeNumber <= total) {
          insertAiredStmt.run(malId, episodeNumber);
          summary.added += 1;
          row = epRowStmt.get(malId, episodeNumber);
        }
      }
      if (!row) continue;
      // Store where the still lives; the shared image cache fetches it once for everyone (/img/…).
      const changed = episodeFacts.merge(malId, episodeNumber, {
        title: ep.title || null, aired: ep.airDate || null, url: url || null,
        imageUrl: ep.thumb && images.isAllowed(ep.thumb) ? ep.thumb : null
      }, 'crunchyroll', { sources: { url: ep.audioMatched ? 'crunchyroll' : 'crunchyroll-other', image: 'crunchyroll' } });
      if (changed.includes('title')) summary.titles += 1;
      if (changed.includes('image')) summary.images += 1;
      // The link for this season's audio, kept beside the shared one (each account gets its own audio's).
      const audio = /^GS\d{8}([A-Z]{4})$/.exec(season.seasonId)?.[1];
      if (url && ep.audioMatched && audio) putLinkStmt.run(malId, episodeNumber, audio, url);
      } catch (err) { summary.errors = (summary.errors || 0) + 1; }
    }
  }
  logStmt.run('cr-episodes', JSON.stringify(summary));
  return summary;
}

/**
 * Sync state for the extension and for the website. `wants: false` leaves out the lists of what the
 * extension should fetch next (the season query is most of this function's time, and only the
 * extension uses them); the website asks that way.
 */
function status({ wants = true } = {}) {
  const last = db.prepare(`SELECT at, source, summary FROM sync_log WHERE source IN ('extension','manual','seed') ORDER BY id DESC LIMIT 1`).get();
  const counts = db.prepare('SELECT COUNT(*) AS rows, MAX(date_played) AS latestPlayed, SUM(applied = 0) AS unapplied FROM cr_history').get();
  const review = db.prepare(`SELECT r.season_id AS seasonId, r.series_title AS seriesTitle, r.season_title AS seasonTitle, r.mal_id AS malId,
      r.ep_offset AS offset, r.source, COALESCE(m.title_english, m.title, a.title) AS mappedTitle
    FROM cr_season_map r LEFT JOIN media m ON m.mal_id = r.mal_id LEFT JOIN anime a ON a.mal_id = r.mal_id
    WHERE r.needs_review = 1 ORDER BY r.series_title`).all();
  // Paused episodes. Not one you have watched since: marked on its show (malEpisode is the show's own
  // episode number; Crunchyroll may count on from earlier seasons), or finished in another version of
  // the same episode (opening it in the wrong audio for a minute leaves a "paused" play behind).
  const inProgress = db.prepare(`SELECT h.episode_id AS episodeId, h.series_title AS seriesTitle, h.season_title AS seasonTitle, h.episode_number AS episodeNumber,
      h.episode_title AS episodeTitle, h.playhead, h.duration_s AS durationS, h.date_played AS datePlayed, h.mal_id AS malId, h.mal_episode AS malEpisode,
      h.thumb_url AS thumb, h.season_id AS seasonId
    FROM cr_history h WHERE h.fully_watched = 0 AND h.duration_s > 0 AND h.playhead > 30 AND 1.0 * h.playhead / h.duration_s < 0.8 AND COALESCE(h.dismissed, 0) = 0
      AND h.date_played > datetime('now','-30 days')
      AND NOT EXISTS (SELECT 1 FROM episode_watch w WHERE h.mal_id > 0 AND w.mal_id = h.mal_id AND w.episode_number = COALESCE(h.mal_episode, h.episode_number) AND w.watched = 1)
      AND NOT EXISTS (SELECT 1 FROM cr_history b WHERE b.series_id = h.series_id AND b.episode_number = h.episode_number AND b.episode_id <> h.episode_id
        AND lower(trim(b.episode_title)) = lower(trim(h.episode_title))
        AND (b.fully_watched = 1 OR (b.duration_s > 0 AND 1.0 * b.playhead / b.duration_s >= 0.8)))
    ORDER BY h.date_played DESC LIMIT 12`).all();
  // Seasons with no rule that are another version of a season you track (Crunchyroll gives every audio
  // language its own season id): one of their episodes has the number and title of an episode in a
  // mapped season of the same series. They are not shows you sampled; your watching is on the other id.
  const otherVersions = db.prepare(`SELECT DISTINCT a.season_id AS id FROM cr_history a
    JOIN cr_history b ON b.series_id = a.series_id AND b.episode_number = a.episode_number AND b.season_id <> a.season_id
      AND lower(trim(b.episode_title)) = lower(trim(a.episode_title))
    JOIN cr_season_map rb ON rb.season_id = b.season_id AND rb.mal_id > 0
    LEFT JOIN cr_season_map ra ON ra.season_id = a.season_id
    WHERE a.series_id IS NOT NULL AND a.season_id IS NOT NULL AND (ra.season_id IS NULL OR ra.mal_id = 0)`).all().map((r) => r.id);
  const images = require('./images');
  for (const p of inProgress) p.thumb = images.localUrl(p.thumb);
  // Seasons you sampled that aren't tracked: no rule yet, or a rule that says "skip" (mal_id 0).
  const sampled = db.prepare(`
    SELECT h.season_id AS seasonId, MAX(h.series_id) AS seriesId, h.series_title AS seriesTitle, h.season_title AS seasonTitle, COUNT(*) AS plays,
           MAX(h.date_played) AS lastPlayed, MAX(h.thumb_url) AS thumb,
           SUM(h.fully_watched = 1 OR (h.duration_s > 0 AND 1.0 * h.playhead / h.duration_s >= 0.8)) AS watchedPlays
    FROM cr_history h LEFT JOIN cr_season_map r ON r.season_id = h.season_id
    WHERE h.season_id IS NOT NULL AND (r.season_id IS NULL OR r.mal_id = 0)
      AND h.season_title NOT LIKE '%Dub)%'
      AND h.season_id NOT IN (SELECT value FROM json_each(?))
    GROUP BY h.season_id ORDER BY lastPlayed DESC LIMIT 60`).all(JSON.stringify([...hiddenSampled(), ...otherVersions]));
  const imagesMod = require('./images');
  for (const s of sampled) s.thumb = imagesMod.localUrl(s.thumb);
  const seen = require('./state').get('extension');
  const extension = { seen: seen?.version || null, seenAt: seen?.at || null, latest: require('../extension/manifest.json').version };
  return { sampled, extension, wantSeasons: wants ? wantedSeasons() : [], wantSeriesSeasons: wants ? wantedSeriesSeasons() : [], wantSeries: wants ? require('./crlinks').wanted() : [], wantCrCatalog: wants && !require('./db').MULTI ? require('./crcatalog').wanted() : false, lastSync: last ? { at: last.at.replace(' ', 'T') + 'Z', source: last.source, summary: JSON.parse(last.summary) } : null, ...counts, needsReview: review, inProgress };
}

/** Manually fix a season mapping and re-apply its rows. */
async function remapSeason(seasonId, malId, offset = 0) {
  const sample = db.prepare('SELECT series_title, season_title FROM cr_history WHERE season_id = ? LIMIT 1').get(seasonId) || {};
  // Undo what the old mapping did: unmark episodes of the previously mapped show(s) that only this
  // season's plays marked, and drop such a show from the library if nothing else of it remains.
  const old = db.prepare(`SELECT DISTINCT mal_id, mal_episode FROM cr_history WHERE season_id = ? AND mal_id > 0 AND mal_id <> ?`).all(seasonId, malId);
  const otherPlay = db.prepare('SELECT 1 FROM cr_history WHERE mal_id = ? AND mal_episode = ? AND season_id <> ? LIMIT 1');
  const byShow = new Map();
  for (const r of old) { if (!otherPlay.get(r.mal_id, r.mal_episode, seasonId)) { if (!byShow.has(r.mal_id)) byShow.set(r.mal_id, []); byShow.get(r.mal_id).push(r.mal_episode); } }
  for (const [oldId, eps] of byShow) {
    library.unmarkEpisodes(oldId, eps);
    const stillUsed = db.prepare('SELECT 1 FROM cr_history WHERE mal_id = ? AND season_id <> ? LIMIT 1').get(oldId, seasonId)
      || db.prepare('SELECT 1 FROM episode_sync WHERE mal_id = ? AND watched = 1 LIMIT 1').get(oldId)
      || db.prepare('SELECT 1 FROM watchlist WHERE mal_id = ? AND (rating IS NOT NULL OR list_status IS NOT NULL)').get(oldId);
    if (!stillUsed) library.removeFromLibrary(oldId);
  }
  db.prepare('DELETE FROM cr_season_map WHERE season_id = ?').run(seasonId);
  insertRuleStmt.run(seasonId, 0, 100000, malId, offset, 'manual', sample.series_title || null, sample.season_title || null, 0);
  db.prepare('UPDATE cr_history SET mal_id = NULL, mal_episode = NULL, map_source = NULL, applied = 0 WHERE season_id = ?').run(seasonId);
  if (!library.isInLibrary(malId)) {
    ensureInLibrary(malId);
    await anilist.fetchFullByMalIds([malId]).catch(() => {});
  }
  // A fix on the Sync page is this account's vote for the mapping (hosted mode, 5.13).
  if (require('./db').MULTI) require('./catalog/claims').claimSeason(seasonId, malId, offset);
  return ingest([], { source: 'manual' });
}

/**
 * "Track this": a show the user only sampled (no play counted as watched) never gets resolved by
 * ingest. Resolve its season now, add it to the library, and apply whatever plays exist.
 */
async function trackSeason(seasonId) {
  const rows = db.prepare('SELECT * FROM cr_history WHERE season_id = ? ORDER BY episode_number').all(seasonId);
  if (!rows.length) throw Object.assign(new Error('unknown season'), { status: 404 });
  const existing = anyRuleStmt.get(seasonId);
  if (existing?.mal_id) {
    if (!library.isInLibrary(existing.mal_id)) ensureInLibrary(existing.mal_id);
    return { malId: existing.mal_id, title: db.prepare('SELECT COALESCE(title_english, title) AS t FROM media WHERE mal_id = ?').get(existing.mal_id)?.t || rows[0].series_title };
  }
  let rule = ruleFromTitles(rows, titleIndex());
  if (!rule) {
    const minEp = Math.min(...rows.map((r) => r.episode_number).filter((n) => n != null), Infinity);
    rule = await ruleFromAniList(rows[0], Number.isFinite(minEp) ? minEp : 1);
  }
  if (!rule || !rule.mal) throw Object.assign(new Error(`Couldn't find “${rows[0].series_title}” on AniList`), { status: 404 });
  db.prepare('DELETE FROM cr_season_map WHERE season_id = ?').run(seasonId);
  insertRuleStmt.run(seasonId, 0, 100000, rule.mal, rule.offset, rule.source, rows[0].series_title, rows[0].season_title, rule.needsReview ? 1 : 0);
  if (!library.isInLibrary(rule.mal)) ensureInLibrary(rule.mal);
  await anilist.fetchFullByMalIds([rule.mal]).catch(() => {});
  db.prepare('UPDATE cr_history SET applied = 0 WHERE season_id = ?').run(seasonId);
  await ingest([], { source: 'manual' });
  sync.enqueue(rule.mal);
  const title = db.prepare('SELECT COALESCE(title_english, title) AS t FROM media WHERE mal_id = ?').get(rule.mal)?.t || rows[0].series_title;
  return { malId: rule.mal, title, needsReview: Boolean(rule.needsReview) };
}

/** Hide (or bring back) a paused episode on the Started-on-Crunchyroll shelf. */
function dismissPlay(episodeId, undo = false) {
  const info = db.prepare('UPDATE cr_history SET dismissed = ? WHERE episode_id = ?').run(undo ? 0 : 1, episodeId);
  if (!info.changes) throw Object.assign(new Error('unknown play'), { status: 404 });
  return { ok: true, dismissed: !undo };
}

function confirmSeason(seasonId) {
  db.prepare('UPDATE cr_season_map SET needs_review = 0 WHERE season_id = ?').run(seasonId);
  // Confirming a guess on the Sync page is this account's vote for it (hosted mode, 5.13).
  if (require('./db').MULTI) {
    const r = db.prepare('SELECT mal_id, ep_offset FROM cr_season_map WHERE season_id = ? AND mal_id > 0 LIMIT 1').get(seasonId);
    if (r) require('./catalog/claims').claimSeason(seasonId, r.mal_id, r.ep_offset);
  }
  return { ok: true };
}

/** Sampled seasons the user said "not interested" to (kept in app_state). */
function hiddenSampled() { return require('./state').get('sampledHidden')?.ids || []; }
function hideSampled(seasonId, undo = false) {
  const ids = new Set(hiddenSampled());
  if (undo) ids.delete(seasonId); else ids.add(seasonId);
  require('./state').set('sampledHidden', { ids: [...ids].slice(-2000) });
  return { ok: true };
}

module.exports = { otherAccount, resolveWaitingSeason, ruleFromCandidates, hideSampled, ingest, status, remapSeason, confirmSeason, trackSeason, dismissPlay, normalizeRow, applySeasonEpisodes, wantedSeasons, wantedSeriesSeasons, chooseSeriesSeasons };
