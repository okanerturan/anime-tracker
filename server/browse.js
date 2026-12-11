'use strict';
// The Browse tab: every anime in catalog_anime, one row per franchise (its seasons, movies, OVAs and
// specials in release order), A-Z, with what you have watched of each.
//
// Franchises: entries are joined when AniList calls one the other's sequel, prequel or parent, or
// when the file links them both ways and they share a title word ("Mob Psycho 100" and "Mob Psycho
// 100 II"). The shared word keeps crossovers apart: Isekai Quartet links to KonoSuba, Re:ZERO, Tanya
// and Overlord, but none of them is called "Isekai".
const { db, catalog, MULTI } = require('./db');
const { normalizeTitle, parseJSONField } = require('./util');

const STOP = new Set(['the', 'gekijouban', 'movie', 'shin', 'new', 'kidou', 'eiga', 'zoku', 'anime', 'special', 'specials']);
const isLatin = (t) => /^[\x20-\x7EÀ-ſ]+$/.test(t);
/** The first real word of each title a show goes by ("grimgar", "mob"). */
function stems(titles) {
  const out = new Set();
  for (const t of titles) {
    if (!t || !isLatin(t)) continue;
    const w = t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((x) => x && !STOP.has(x));
    // Short leading words join up until they make three letters: "K-ON!" is "kon", "Mob Psycho" is "mob".
    let stem = '';
    for (const x of w) { stem += x; if (stem.length >= 3) break; }
    if (stem.length >= 3) out.add(stem);
  }
  return out;
}

const FORMAT_RANK = { TV: 0, ONA: 1, MOVIE: 2, OVA: 3, SPECIAL: 4 };

/** Group catalog_anime into franchises and store franchise_id (the group's first TV season, else first entry). */
function rebuildFranchises() {
  const rows = catalog.prepare(`SELECT c.mal_id, c.title, c.synonyms, c.related, c.strong, c.format, c.year, m.title_english
    FROM catalog_anime c LEFT JOIN media m ON m.mal_id = c.mal_id`).all();
  const byId = new Map(rows.map((r) => [r.mal_id, { ...r, rel: new Set(parseJSONField(r.related, [])), st: stems([r.title, r.title_english, ...parseJSONField(r.synonyms, [])]) }]));
  const parent = new Map([...byId.keys()].map((k) => [k, k]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const join = (a, b) => { if (byId.has(a) && byId.has(b)) parent.set(find(a), find(b)); };
  for (const e of byId.values()) {
    for (const o of parseJSONField(e.strong, [])) join(e.mal_id, o);
    for (const id of e.rel) {
      const o = byId.get(id);
      if (!o || !o.rel.has(e.mal_id)) continue;
      if ([...e.st].some((w) => o.st.has(w))) join(e.mal_id, id);
    }
  }
  // AniList's own sequel/prequel/parent links for shows we fetched in full.
  for (const r of catalog.prepare("SELECT mal_id, related_mal_id FROM media_relation WHERE relation_type IN ('SEQUEL','PREQUEL','PARENT')").all()) join(r.mal_id, r.related_mal_id);
  const groups = new Map();
  for (const id of byId.keys()) { const g = find(id); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(byId.get(id)); }
  const set = catalog.prepare('UPDATE catalog_anime SET franchise_id = ? WHERE mal_id = ?');
  catalog.transaction(() => {
    for (const members of groups.values()) {
      const head = [...members].sort((a, b) => (FORMAT_RANK[a.format] > 1) - (FORMAT_RANK[b.format] > 1) || (a.year ?? 9999) - (b.year ?? 9999) || a.mal_id - b.mal_id)[0];
      for (const m of members) set.run(head.mal_id, m.mal_id);
    }
  })();
  cache = null;
  return groups.size;
}

// --- The catalog side, cached: it changes weekly (and as AniList fills in English titles) ----------
let cache = null;
const SEASON_ORDER = { WINTER: 0, SPRING: 1, SUMMER: 2, FALL: 3 };
const letterOf = (t) => { const c = normalizeTitle(t).charAt(0).toUpperCase(); return /[A-Z]/.test(c) ? c : '#'; };

function load() {
  // Rebuilt hourly (or after a reload or regroup); AniList's answers are patched into it meanwhile.
  if (cache && Date.now() - cache.at < 3600e3) return cache;
  const rows = catalog.prepare(`SELECT c.mal_id, c.franchise_id, c.title, c.synonyms, c.format, c.episodes, c.status, c.season, c.year, c.picture, c.score,
      m.title_english, m.cover_url, m.cr_series_id, m.external_links, m.status AS m_status, m.episodes AS m_episodes, m.next_airing_episode, m.mal_id IS NOT NULL AS known
    FROM catalog_anime c LEFT JOIN media m ON m.mal_id = c.mal_id WHERE c.franchise_id IS NOT NULL`).all();
  const groups = new Map();
  for (const r of rows) {
    const display = r.title_english || r.title;
    const e = {
      malId: r.mal_id, title: display, romaji: r.title !== display ? r.title : null, format: r.format,
      episodes: r.m_episodes || r.episodes || null, status: r.m_status || r.status, year: r.year, season: r.season,
      image: sharp(r.cover_url) || sharp(r.picture) || null, score: r.score,
      onCrunchyroll: Boolean(r.cr_series_id) || /crunchyroll/i.test(r.external_links || ''),
      nextAiring: r.next_airing_episode || null, known: Boolean(r.known),
      // Each title on its own, so a search matches within one title, not across them.
      search: [r.title, r.title_english, ...parseJSONField(r.synonyms, [])].filter(Boolean).map((t) => ` ${normalizeTitle(t)} `)
    };
    if (!groups.has(r.franchise_id)) groups.set(r.franchise_id, []);
    groups.get(r.franchise_id).push(e);
  }
  const franchises = [];
  for (const [id, entries] of groups) {
    entries.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || (SEASON_ORDER[a.season] ?? 4) - (SEASON_ORDER[b.season] ?? 4) || (FORMAT_RANK[a.format] ?? 5) - (FORMAT_RANK[b.format] ?? 5) || a.malId - b.malId);
    const head = entries.find((e) => e.malId === id) || entries[0];
    franchises.push({ id, title: head.title, letter: letterOf(head.title), entries, score: Math.max(0, ...entries.map((e) => e.score || 0)) });
  }
  franchises.sort((a, b) => normalizeTitle(a.title).localeCompare(normalizeTitle(b.title)));
  // Crunchyroll's own catalog (read by the extension) adds what AniList's links leave out.
  const onCr = require('./crcatalog').onCrunchyroll(franchises);
  const byId = new Map();
  for (const f of franchises) for (const e of f.entries) { if (onCr.has(e.malId)) e.onCrunchyroll = true; byId.set(e.malId, { e, f }); }
  cache = { at: Date.now(), franchises, shows: rows.length, byId };
  return cache;
}

// --- Your side: what is in the library and how far you got ---------------------------------------
function userState() {
  const lib = new Map();
  for (const r of db.prepare(`SELECT w.mal_id, w.list_status, COALESCE(e.n, 0) AS n FROM watchlist w
      LEFT JOIN (SELECT mal_id, COUNT(*) n FROM episode_watch WHERE watched = 1 GROUP BY mal_id) e ON e.mal_id = w.mal_id`).all()) lib.set(r.mal_id, r);
  const crHistory = new Set(db.prepare('SELECT DISTINCT mal_id FROM cr_history WHERE mal_id > 0').all().map((r) => r.mal_id));
  return { lib, crHistory };
}

/** 'watched' | 'partial' | 'library' (added, nothing watched) | 'none' */
function stateOf(e, lib) {
  const w = lib.get(e.malId);
  if (!w) return 'none';
  if (!w.n) return 'library';
  const total = e.episodes || (e.nextAiring ? e.nextAiring - 1 : 0);
  return total && w.n >= total ? 'watched' : !total && e.status === 'FINISHED' ? 'watched' : 'partial';
}

const released = (e) => e.status !== 'NOT_YET_RELEASED';

/**
 * One page of franchises. show: all | new (nothing of it watched) | gaps (started, something left) |
 * watched (everything out is watched) | library (anything of it in the library).
 */
function browse({ letter = null, q = '', show = 'all', cr = false, specials = false, sort = 'az', offset = 0, limit = 30 } = {}) {
  const { franchises, shows } = load();
  const { lib, crHistory } = userState();
  const words = normalizeTitle(q).split(' ').filter(Boolean);
  const phrase = words.join(' ');
  const letters = {};
  const out = [];
  for (const f of franchises) {
    const entries = f.entries.filter((e) => specials || e.format !== 'SPECIAL' || lib.has(e.malId)).map((e) => {
      const st = stateOf(e, lib);
      return { ...e, state: st, inLibrary: lib.has(e.malId), onCrunchyroll: e.onCrunchyroll || crHistory.has(e.malId), watchedEpisodes: lib.get(e.malId)?.n || 0 };
    });
    if (!entries.length) continue;
    // Every word you type starts a word of one of a show's titles ("re zero" isn't anything with "re"
    // in it); the whole query at the start of a title ranks first, then as a phrase anywhere.
    let rank = 0;
    if (words.length) {
      for (const e of f.entries) for (const t of e.search) {
        if (!words.every((w) => t.includes(` ${w}`))) continue;
        rank = Math.max(rank, t.startsWith(` ${phrase}`) ? 3 : t.includes(` ${phrase}`) ? 2 : 1);
      }
      if (!rank) continue;
    }
    if (cr && !entries.some((e) => e.onCrunchyroll)) continue;
    const out_ = entries.filter(released);
    const seen = entries.filter((e) => e.state === 'watched' || e.state === 'partial');
    const watchedAll = out_.length > 0 && out_.every((e) => e.state === 'watched');
    if (show === 'new' && seen.length) continue;
    if (show === 'gaps' && (!seen.length || watchedAll)) continue;
    if (show === 'watched' && !watchedAll) continue;
    if (show === 'library' && !entries.some((e) => e.inLibrary)) continue;
    letters[f.letter] = (letters[f.letter] || 0) + 1;
    if (!words.length && letter && f.letter !== letter) continue;
    out.push({ id: f.id, rank, title: f.title, score: f.score, entries: entries.map(({ search: _, ...pub }) => pub), watched: out_.filter((e) => e.state === 'watched').length, released: out_.length });
  }
  if (sort === 'score') out.sort((a, b) => b.score - a.score);
  else if (words.length && sort === 'az') out.sort((a, b) => b.rank - a.rank || b.score - a.score);
  if (sort === 'year') out.sort((a, b) => (b.entries.at(-1).year ?? 0) - (a.entries.at(-1).year ?? 0));
  return { total: out.length, shows, offset, letters, franchises: out.slice(offset, offset + limit) };
}

/**
 * The larger version of a poster link: MAL's file entries point at the ~225px poster (12345.jpg; the
 * 'l' file is ~425px), AniList's 'large' cover at the 230px one (cover/medium/; extraLarge is cover/large/).
 * Cards are drawn ~200px wide at 2x, so the small ones looked soft.
 */
function sharp(url) {
  if (!url) return null;
  if (/cdn\.myanimelist\.net\/images\/anime\/\d+\/\d+\.(jpg|webp)$/.test(url)) return url.replace(/\.(jpg|webp)$/, 'l.$1');
  if (/anilist\.co\/file\/anilistcdn\/media\/anime\/cover\/medium\//.test(url)) return url.replace('/cover/medium/', '/cover/large/');
  return url;
}

// --- English titles and covers from AniList, for entries the catalog only knows by the file ------
const asked = new Map(); // mal id -> when we last asked AniList (it may not answer for every id)
const LIGHT_QUERY = `query($ids:[Int]){Page(perPage:50){media(idMal_in:$ids,type:ANIME){id idMal type format status episodes duration seasonYear
  title{romaji english} startDate{year month day} coverImage{large extraLarge color} genres averageScore popularity externalLinks{site url type}}}}`;

/** Put AniList's English titles and Crunchyroll links into the cached list without rebuilding it. */
function patch(list) {
  if (!cache) return;
  for (const m of list) {
    const hit = cache.byId.get(m.idMal);
    if (!hit) continue;
    const { e, f } = hit;
    const english = m.title?.english;
    if (english && english !== e.title) {
      const wasHead = f.title === e.title;
      e.romaji = e.romaji || e.title; e.title = english;
      e.search = [...e.search, ` ${normalizeTitle(english)} `];
      if (wasHead) { f.title = english; f.letter = letterOf(english); }
    }
    if ((m.externalLinks || []).some((l) => /crunchyroll/i.test(l.site || ''))) e.onCrunchyroll = true;
    e.known = true;
  }
}

/** Fetch light AniList rows for these ids (50 a request); ids asked within a day are skipped. */
async function enrich(malIds, { maxRequests = 4 } = {}) {
  if (MULTI) return 0;
  const anilist = require('./sources/anilist');
  if (anilist.isBlocked()) return 0;
  const now = Date.now();
  const ids = [...new Set(malIds)].filter((id) => now - (asked.get(id) || 0) > 86400e3);
  let n = 0;
  for (let i = 0; i < ids.length && i / 50 < maxRequests; i += 50) {
    const chunk = ids.slice(i, i + 50);
    chunk.forEach((id) => asked.set(id, now));
    const data = await anilist.gql(LIGHT_QUERY, { ids: chunk });
    const list = data?.Page?.media || [];
    anilist.storeLight(list);
    n += list.length;
    patch(list);
  }
  return n;
}

/** Entries on a page we have no AniList row for yet (no English title or Crunchyroll link known). */
const unknownOn = (page) => page.franchises.flatMap((f) => f.entries.filter((e) => !e.known).map((e) => e.malId));

/** The refresh cycle's share: the best-scored unknown entries, a few requests at a time. */
async function enrichBacklog(maxRequests = 30) {
  const ids = catalog.prepare(`SELECT c.mal_id FROM catalog_anime c LEFT JOIN media m ON m.mal_id = c.mal_id
    WHERE m.mal_id IS NULL ORDER BY c.score DESC NULLS LAST LIMIT ?`).all(maxRequests * 50).map((r) => r.mal_id);
  return enrich(ids, { maxRequests });
}

const invalidate = () => { cache = null; };
const notAskedRecently = (id) => Date.now() - (asked.get(id) || 0) > 86400e3;

module.exports = { sharp, rebuildFranchises, browse, enrich, enrichBacklog, unknownOn, notAskedRecently, stems, invalidate };
