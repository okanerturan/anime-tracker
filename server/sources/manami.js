'use strict';
// Every anime, for the Browse tab: manami-project's anime-offline-database (github.com/manami-project/
// anime-offline-database, ODbL 1.0 + DbCL 1.0), one zstd-compressed JSON-lines file of ~40k entries
// cross-linked across MyAnimeList, AniList, Kitsu and others. We keep entries with both a MAL and an
// AniList id (MAL ids key everything here, and AniList answers for details), minus 18+ entries and
// music videos and ads. The file has gone months without an update (last 2026-07-04), so shows that
// started after it come from AniList's own listing (topUp). Loaded at most once a week, streamed line
// by line so the 60 MB file never sits in memory; a failed load keeps what we have.
const zlib = require('zlib');
const readline = require('readline');
const { Readable } = require('stream');
const { catalog } = require('../db');
const state = require('../state');

const RELEASE_API = 'https://api.github.com/repos/manami-project/anime-offline-database/releases/tags/latest';
const ASSET = 'anime-offline-database.jsonl.zst';
const WEEK_MS = 7 * 86400e3;
const UA = 'Tsuzuku (anime tracker; github.com/okanerturan/anime-tracker)';
const MAL_RE = /myanimelist\.net\/anime\/(\d+)/;
const AL_RE = /anilist\.co\/anime\/(\d+)/;
// Tags that mark an entry for adults only, and the ones that make a short special a music video or an ad.
const ADULT = new Set(['hentai', 'erotica', 'adult audience only', 'erotic game']);
const FILLER = new Set(['music', 'promotional', 'commercials', 'commercial', 'advertisement']);
const FORMATS = new Set(['TV', 'MOVIE', 'OVA', 'ONA', 'SPECIAL']);

const idIn = (urls, re) => { for (const u of urls || []) { const m = String(u).match(re); if (m) return Number(m[1]); } return null; };
// Search aliases we can type: Latin script only, like media.synonyms.
const latin = (list, n = 12) => [...new Set((list || []).filter((x) => x && x.length <= 100 && /^[\x20-\x7EÀ-ſ]+$/.test(x)))].slice(0, n);

/** A catalog_anime row from one file entry, or null for entries we leave out. */
function rowFrom(e) {
  const malId = idIn(e.sources, MAL_RE);
  const anilistId = idIn(e.sources, AL_RE);
  if (!malId || !anilistId || !FORMATS.has(e.type) || !e.title) return null;
  const tags = new Set(e.tags || []);
  if ([...ADULT].some((t) => tags.has(t))) return null;
  const seconds = e.duration?.unit === 'SECONDS' ? Number(e.duration.value) || 0 : 0;
  // A music video or ad: a short special, ONA or OVA (under 10 minutes, one or two of them) tagged so.
  if (['SPECIAL', 'ONA', 'OVA'].includes(e.type) && seconds < 600 && (e.episodes || 1) <= 2 && [...FILLER].some((t) => tags.has(t))) return null;
  const related = [...new Set((e.relatedAnime || []).map((u) => idIn([u], MAL_RE)).filter((x) => x && x !== malId))];
  return {
    mal_id: malId, anilist_id: anilistId, title: String(e.title), synonyms: JSON.stringify(latin(e.synonyms)),
    format: e.type, episodes: Number.isInteger(e.episodes) && e.episodes > 0 ? e.episodes : null,
    status: ({ FINISHED: 'FINISHED', ONGOING: 'RELEASING', UPCOMING: 'NOT_YET_RELEASED' })[e.status] || null,
    season: e.animeSeason?.season && e.animeSeason.season !== 'UNDEFINED' ? e.animeSeason.season : null,
    year: Number.isInteger(e.animeSeason?.year) ? e.animeSeason.year : null,
    duration: seconds ? Math.round(seconds / 60) : null,
    picture: e.picture && !/no_pic/i.test(e.picture) ? e.picture : null,
    score: Number.isFinite(e.score?.arithmeticMean) ? Math.round(e.score.arithmeticMean * 100) / 100 : null,
    related: JSON.stringify(related), strong: null, source: 'manami'
  };
}

const putStmt = catalog.prepare(`INSERT INTO catalog_anime (mal_id, anilist_id, title, synonyms, format, episodes, status, season, year, duration, picture, score, related, strong, source, loaded_at)
  VALUES (@mal_id, @anilist_id, @title, @synonyms, @format, @episodes, @status, @season, @year, @duration, @picture, @score, @related, @strong, @source, @loaded_at)
  ON CONFLICT(mal_id) DO UPDATE SET anilist_id = excluded.anilist_id, title = excluded.title, synonyms = excluded.synonyms, format = excluded.format,
    episodes = COALESCE(excluded.episodes, catalog_anime.episodes), status = excluded.status, season = excluded.season, year = excluded.year,
    duration = excluded.duration, picture = COALESCE(excluded.picture, catalog_anime.picture), score = COALESCE(excluded.score, catalog_anime.score),
    related = excluded.related, strong = COALESCE(excluded.strong, catalog_anime.strong), source = excluded.source, loaded_at = excluded.loaded_at`);
const putMany = catalog.transaction((rows, loadedAt) => { for (const r of rows) putStmt.run({ ...r, loaded_at: loadedAt }); });
const countStmt = catalog.prepare('SELECT COUNT(*) n FROM catalog_anime');

/** Read the file's entries from a (zstd) byte stream, a batch at a time. Returns { rows, lastUpdate }. */
async function loadStream(webBody, loadedAt) {
  const lines = readline.createInterface({ input: Readable.fromWeb(webBody).pipe(zlib.createZstdDecompress()), crlfDelay: Infinity });
  let batch = []; let rows = 0; let lastUpdate = null; let first = true;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    // The first line describes the file (licence, lastUpdate), not an anime.
    if (first) { first = false; if (!e.sources) { lastUpdate = e.lastUpdate || null; continue; } }
    const r = rowFrom(e);
    if (!r) continue;
    batch.push(r);
    if (batch.length >= 1000) { putMany(batch, loadedAt); rows += batch.length; batch = []; }
  }
  if (batch.length) { putMany(batch, loadedAt); rows += batch.length; }
  return { rows, lastUpdate };
}

// --- Newer shows from AniList ------------------------------------------------------------------
const TOPUP_QUERY = `query($p:Int,$from:FuzzyDateInt){Page(page:$p,perPage:50){pageInfo{hasNextPage}
  media(type:ANIME,isAdult:false,format_not_in:[MUSIC],startDate_greater:$from,sort:START_DATE){
    id idMal type format status episodes duration season seasonYear title{romaji english} synonyms
    startDate{year month day} coverImage{large extraLarge color} genres averageScore popularity externalLinks{site url type}
    relations{edges{relationType node{idMal type}}}}}}`;
const STRONG = new Set(['SEQUEL', 'PREQUEL', 'PARENT']);
const FORMAT_OF = { TV: 'TV', TV_SHORT: 'TV', MOVIE: 'MOVIE', OVA: 'OVA', ONA: 'ONA', SPECIAL: 'SPECIAL' };

function rowFromAniList(m) {
  if (!m?.idMal || !FORMAT_OF[m.format]) return null;
  const edges = (m.relations?.edges || []).filter((x) => x.node?.idMal && x.node.type === 'ANIME' && x.node.idMal !== m.idMal);
  return {
    mal_id: m.idMal, anilist_id: m.id, title: m.title?.romaji || m.title?.english || '', synonyms: JSON.stringify(latin([m.title?.english, ...(m.synonyms || [])])),
    format: FORMAT_OF[m.format], episodes: m.episodes || null, status: m.status || null, season: m.season || null,
    year: m.seasonYear || m.startDate?.year || null, duration: m.duration || null, picture: m.coverImage?.extraLarge || m.coverImage?.large || null,
    score: m.averageScore ? m.averageScore / 10 : null,
    related: JSON.stringify([...new Set(edges.map((x) => x.node.idMal))]),
    strong: JSON.stringify([...new Set(edges.filter((x) => STRONG.has(x.relationType)).map((x) => x.node.idMal))]),
    source: 'anilist'
  };
}

/** Shows that started since a little before the file's date, from AniList (50 a page, ~20 pages). */
async function topUp(fromDate, loadedAt, { gql = require('./anilist').gql, maxPages = 60 } = {}) {
  const d = new Date(fromDate || Date.now());
  d.setUTCDate(d.getUTCDate() - 120); // overlap: the file's newest entries may be stale
  const from = Number(d.toISOString().slice(0, 10).replace(/-/g, ''));
  const anilist = require('./anilist');
  let rows = 0;
  for (let p = 1; p <= maxPages; p += 1) {
    const data = await gql(TOPUP_QUERY, { p, from });
    const list = data?.Page?.media || [];
    // English titles and covers for the page too (light media rows, as for a search result).
    anilist.storeLight(list);
    const out = list.map(rowFromAniList).filter((r) => r && r.title);
    putMany(out, loadedAt);
    rows += out.length;
    if (!data?.Page?.pageInfo?.hasNextPage) break;
  }
  return rows;
}

/**
 * Load the file when the release changed or a week has passed (or `force`), top up newer shows from
 * AniList and regroup franchises. Returns { status: 'loaded' | 'unchanged' | 'fresh' | 'failed', rows }.
 */
async function refresh({ fetchImpl = require('../upstream').fetch, force = false, now = Date.now(), gql } = {}) {
  const last = state.get('manami');
  const have = countStmt.get().n;
  if (!force && have && last?.checkedAt && now - Date.parse(last.checkedAt) < WEEK_MS) return { status: 'fresh', rows: have };
  const checkedAt = new Date(now).toISOString();
  try {
    const headers = { 'User-Agent': UA, Accept: 'application/vnd.github+json' };
    const rel = await fetchImpl(RELEASE_API, { headers, signal: AbortSignal.timeout(30e3) });
    if (!rel.ok) throw new Error(`release lookup: HTTP ${rel.status}`);
    const asset = ((await rel.json()).assets || []).find((a) => a.name === ASSET);
    if (!asset?.browser_download_url) throw new Error(`release has no ${ASSET}`);
    let fileRows = last?.fileRows || 0; let lastUpdate = last?.lastUpdate || null;
    if (force || !have || asset.updated_at !== last?.assetUpdatedAt) {
      const res = await fetchImpl(asset.browser_download_url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(300e3) });
      if (!res.ok || !res.body) throw new Error(`download: HTTP ${res.status}`);
      const r = await loadStream(res.body, checkedAt);
      if (r.rows < 5000) throw new Error(`only ${r.rows} usable entries`);
      // Entries gone from the file (merged or removed upstream) go from here too; AniList top-ups stay.
      catalog.prepare("DELETE FROM catalog_anime WHERE source = 'manami' AND loaded_at <> ?").run(checkedAt);
      fileRows = r.rows; lastUpdate = r.lastUpdate || asset.updated_at?.slice(0, 10) || null;
    }
    let topped = 0; let topUpError = null;
    try { topped = await topUp(lastUpdate, checkedAt, gql ? { gql } : {}); } catch (err) { topUpError = String(err.message || err); }
    const groups = require('../browse').rebuildFranchises();
    state.set('manami', { checkedAt, loadedAt: checkedAt, assetUpdatedAt: asset.updated_at, lastUpdate, fileRows, topped, topUpError, franchises: groups, rows: countStmt.get().n });
    return { status: 'loaded', rows: countStmt.get().n, fileRows, topped, franchises: groups, topUpError };
  } catch (err) {
    state.set('manami', { ...(last || {}), lastError: String(err.message || err), failedAt: checkedAt });
    return { status: 'failed', rows: have, error: String(err.message || err) };
  }
}

module.exports = { refresh, rowFrom, rowFromAniList, loadStream, topUp };
