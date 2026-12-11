'use strict';
const { db } = require('./db');
const library = require('./library');
const images = require('./images');
const sync = require('./sync');
const crunchyroll = require('./crunchyroll');
const insights = require('./insights');
const anilist = require('./sources/anilist');
const { sendJSON, parseBody } = require('./http');

const num = (v) => Number(v) || 0;
/** One CSV cell: quoted when needed, and prefixed with ' when it would start a spreadsheet formula. */
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Requests that change data from outside the app (the extension) must carry this header.
// Browsers can't add custom headers cross-origin without a CORS preflight, which we never approve,
// so random websites cannot post fake history to the local server.
function requireClientHeader(req) {
  const value = req.headers['x-tracker-client'];
  if (value !== 'extension' && value !== 'app') { const e = new Error('missing X-Tracker-Client header'); e.status = 403; throw e; }
}

/**
 * Fetch the entries of a show's series whose relations were never fetched (a few rounds: each one
 * fetched can reveal the next, S1 -> movie -> S2), so every season shows, not only direct neighbours.
 */
async function fillSeries(malId) {
  // The sheet waits at most 4 s; a slow AniList finishes in the background for the next open.
  let timer;
  await Promise.race([fillRounds(malId), new Promise((r) => { timer = setTimeout(r, 4000); })]);
  clearTimeout(timer);
}
async function fillRounds(malId) {
  for (let round = 0; round < 3; round += 1) {
    const gaps = library.seriesGaps(malId);
    if (!gaps.length) return;
    const r = await anilist.fetchFullByMalIds(gaps).catch(() => null);
    if (!r || r.queued || r.deferred) return;
  }
}

const routes = {
  'GET /api/watchlist': (req, res, url) => sendJSON(res, 200, library.getWatchlist(url.searchParams.get('sort') || 'release_desc')),
  'GET /api/anime': async (req, res, url) => {
    // ?refresh=1 fetches full AniList metadata first (queued for the browser relay when AniList blocks us).
    if (url.searchParams.get('refresh') === '1') await anilist.fetchFullByMalIds([num(url.searchParams.get('malId'))]).catch(() => {});
    let a = library.getAnime(num(url.searchParams.get('malId')));
    // A show we only know from the Browse catalog: fetch it from AniList first.
    if (!a && num(url.searchParams.get('malId'))) {
      await anilist.fetchFullByMalIds([num(url.searchParams.get('malId'))]).catch(() => {});
      a = library.getAnime(num(url.searchParams.get('malId')));
    }
    return a ? sendJSON(res, 200, a) : sendJSON(res, 404, { error: 'not in library' });
  },
  'GET /api/anime/details': async (req, res, url) => {
    const malId = num(url.searchParams.get('malId'));
    await fillSeries(malId);
    return sendJSON(res, 200, library.getDetails(malId));
  },
  'GET /api/series': async (req, res, url) => {
    const malId = Number(url.searchParams.get('malId'));
    await fillSeries(malId);
    return sendJSON(res, 200, library.seriesEntries(malId));
  },
  'GET /api/watchlist-episodes': (req, res) => sendJSON(res, 200, library.getAllEpisodes()),
  'GET /api/thumbnails': (req, res, url) => sendJSON(res, 200, library.getEpisodes(num(url.searchParams.get('malId')))),

  'POST /api/watchlist/add': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    const anime = body.anime || body;
    if (!anime?.malId) return sendJSON(res, 400, { error: 'anime.malId required' });
    library.addToLibrary(anime);
    anilist.fetchFullByMalIds([anime.malId]).then(() => sync.enqueue(anime.malId)).catch(() => sync.enqueue(anime.malId));
    return sendJSON(res, 200, { ok: true });
  },
  'POST /api/watchlist/remove': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    if (!num(body.malId)) return sendJSON(res, 400, { error: 'malId required' });
    const removed = library.removeFromLibrary(num(body.malId));
    insights.invalidate();
    return sendJSON(res, 200, { ok: true, removed });
  },
  'POST /api/watchlist/restore': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    if (!library.restoreToLibrary(body.removed)) return sendJSON(res, 400, { error: 'nothing to restore' });
    insights.invalidate();
    return sendJSON(res, 200, { ok: true });
  },
  'POST /api/episode/toggle-watched': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    if (!num(body.malId) || !num(body.episodeNumber)) return sendJSON(res, 400, { error: 'malId and episodeNumber required' });
    // previousListStatus lets an Undo put a held/dropped show back the way it was.
    const previousListStatus = library.listStatusOf(num(body.malId));
    if (body.watched && !body.keepListStatus) library.reactivate([num(body.malId)]);
    return sendJSON(res, 200, { ...library.setWatched(num(body.malId), num(body.episodeNumber), Boolean(body.watched)), previousListStatus });
  },
  'POST /api/anime/list-status': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    const result = library.setListStatus(num(body.malId), body.status || null);
    insights.invalidate();
    return sendJSON(res, 200, result);
  },
  // Several shows at once (bulk hold/drop from the Library), capped to keep one request small.
  'POST /api/anime/list-status-batch': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    const ids = (Array.isArray(body.malIds) ? body.malIds : []).map(num).filter(Boolean).slice(0, 500);
    const status = body.status || null;
    let changed = 0;
    db.transaction(() => { for (const id of ids) { try { library.setListStatus(id, status); changed += 1; } catch {} } })();
    insights.invalidate();
    return sendJSON(res, 200, { ok: true, changed, status });
  },
  'POST /api/anime/rating': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    const result = library.setRating(num(body.malId), body.rating == null ? null : Number(body.rating));
    insights.invalidate();
    return sendJSON(res, 200, result);
  },
  'POST /api/anime/watched-elsewhere': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    const malId = num(body.malId);
    if (!malId) return sendJSON(res, 400, { error: 'malId required' });
    await anilist.fetchFullByMalIds([malId]).catch(() => {});
    const result = library.markWatchedElsewhere(malId);
    insights.invalidate(); // it now counts toward your taste and its franchise leaves Discover
    sync.enqueue(malId); // fill in titles + thumbnails in the background
    return sendJSON(res, 200, result);
  },
  // Browse: "Mark all watched" on a franchise row. One AniList round for all of them, then each is
  // marked like "Seen it"; unreleased ones are skipped. The result lists what changed, for Undo.
  'POST /api/anime/watched-elsewhere-batch': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    const ids = (Array.isArray(body.malIds) ? body.malIds : []).map(num).filter(Boolean).slice(0, 60);
    if (!ids.length) return sendJSON(res, 400, { error: 'malIds required' });
    await anilist.fetchFullByMalIds(ids).catch(() => {});
    const done = []; const skipped = [];
    for (const id of ids) {
      try { done.push(library.markWatchedElsewhere(id)); sync.enqueue(id); }
      catch (err) { skipped.push({ malId: id, reason: err.message }); }
    }
    insights.invalidate();
    return sendJSON(res, 200, { ok: true, done, skipped });
  },
  'GET /api/browse': async (req, res, url) => {
    const p = url.searchParams;
    const opts = { letter: p.get('letter') || null, q: String(p.get('q') || '').slice(0, 80), show: p.get('show') || 'all', cr: p.get('cr') === '1',
      specials: p.get('specials') === '1', sort: p.get('sort') || 'az', offset: Math.max(0, num(p.get('offset')) || 0), limit: Math.min(60, num(p.get('limit')) || 30) };
    const browse = require('./browse');
    const page = browse.browse(opts);
    // Answer at once; English titles and Crunchyroll links for what is on this page are fetched behind
    // it, and `pending` tells the page to ask again in a few seconds to show them.
    const unknown = browse.unknownOn(page).filter(browse.notAskedRecently);
    if (unknown.length) browse.enrich(unknown).catch(() => 0);
    page.pending = unknown.length > 0;
    const m = require('./state').get('manami');
    return sendJSON(res, 200, { ...page, catalog: m ? { lastUpdate: m.lastUpdate || null, loadedAt: m.loadedAt || null } : null });
  },
  'POST /api/episode/unmark': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    if (!num(body.malId) || !Array.isArray(body.episodes)) return sendJSON(res, 400, { error: 'malId and episodes required' });
    const r = library.unmarkEpisodes(num(body.malId), body.episodes.slice(0, 2000));
    if (body.removeFromLibrary) library.removeFromLibrary(num(body.malId));
    insights.invalidate();
    return sendJSON(res, 200, r);
  },
  'POST /api/episode/watched-through': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    if (!num(body.malId) || !num(body.episodeNumber)) return sendJSON(res, 400, { error: 'malId and episodeNumber required' });
    const previousListStatus = library.listStatusOf(num(body.malId));
    library.reactivate([num(body.malId)]);
    return sendJSON(res, 200, { ...library.markWatchedThrough(num(body.malId), num(body.episodeNumber)), previousListStatus });
  },

  'GET /api/search': async (req, res, url) => {
    const q = String(url.searchParams.get('q') || '').trim();
    if (q.length < 2) return sendJSON(res, 400, { error: 'q must be at least 2 chars' });
    const results = (await anilist.search(q, 10)).map(anilist.toLibraryAnime)
      .map((a) => ({ ...a, image: images.localUrl(a.imageUrl), inLibrary: library.isInLibrary(a.malId) }));
    return sendJSON(res, 200, results);
  },

  'GET /api/sync-status': (req, res) => sendJSON(res, 200, { ...sync.status(), anilist: anilist.relayStatus() }),
  // AniList relay: the extension and the web app run queued AniList requests from the browser.
  // Hosted mode: the catalog worker fetches AniList, so a browser is never handed relay jobs.
  'GET /api/anilist/relay': (req, res) => sendJSON(res, 200, require('./db').MULTI ? { blocked: false, blockedMessage: null, jobs: [] } : anilist.takeRelayJobs()),
  'POST /api/anilist/relay': async (req, res) => {
    requireClientHeader(req);
    // Hosted mode: a browser's answer must never become everyone's catalog (D3); the worker fetches.
    if (require('./db').MULTI) return sendJSON(res, 403, { error: 'The relay is only for the single-user tracker.' });
    const body = await parseBody(req);
    const stored = anilist.applyRelayAnswers(Array.isArray(body.answers) ? body.answers.slice(0, 40) : []);
    for (const id of stored) if (library.isInLibrary(id)) sync.enqueue(id);
    if (stored.length) insights.invalidate();
    return sendJSON(res, 200, { stored: stored.length, ...anilist.relayStatus() });
  },
  'POST /api/sync/run': async (req, res) => { requireClientHeader(req); sync.refreshCycle(); return sendJSON(res, 200, { ok: true }); },
  'POST /api/sync-episodes': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    const malId = num(body.malId);
    if (!malId) return sendJSON(res, 400, { error: 'malId required' });
    await anilist.fetchFullByMalIds([malId]).catch(() => {});
    await sync.syncEpisodes(malId);
    return sendJSON(res, 200, library.getEpisodes(malId));
  },

  'GET /api/up-next': (req, res) => sendJSON(res, 200, insights.upNext()),
  'GET /api/recommendations': async (req, res, url) => sendJSON(res, 200, await insights.recommendations({ refresh: url.searchParams.get('refresh') === '1' })),
  'POST /api/recommendations/dismiss': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    return sendJSON(res, 200, insights.dismiss(num(body.malId), { undo: Boolean(body.undo) }));
  },
  'GET /api/study': (req, res) => sendJSON(res, 200, insights.study()),
  // The whole history as CSV for spreadsheets: one row per episode, newest first.
  'GET /api/history.csv': (req, res) => {
    const { items } = insights.history({ limit: 100000 });
    const cell = csvCell;
    const lines = [['date_played', 'show', 'crunchyroll_series', 'season', 'episode', 'episode_title', 'percent_watched', 'myanimelist_id'].join(',')];
    for (const p of items) lines.push([p.datePlayed, p.title || p.seriesTitle, p.seriesTitle, p.seasonTitle, p.malEpisode || p.episodeNumber, p.episodeTitle, p.percent, p.malId > 0 ? p.malId : ''].map(cell).join(','));
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="crunchyroll-history-${new Date().toISOString().slice(0, 10)}.csv"`, 'Cache-Control': 'no-store' });
    res.end('\ufeff' + lines.join('\r\n'));
  },
  // The library as CSV: one row per show with your progress, status and rating.
  'GET /api/library.csv': (req, res) => {
    const cell = csvCell;
    const status = (x) => {
      const aired = x.airedEpisodes ?? x.episodesCount; const done = x.progress ?? x.watchedCount;
      if (x.listStatus === 'dropped') return 'dropped';
      if (x.listStatus === 'on_hold') return 'on hold';
      if (!done) return x.status === 'NOT_YET_RELEASED' ? 'upcoming' : 'not started';
      if (aired && done >= aired) return x.status === 'RELEASING' ? 'caught up' : 'completed';
      return 'watching';
    };
    const lines = [['title', 'english_title', 'format', 'year', 'status', 'watched', 'episodes_aired', 'total_episodes', 'my_rating', 'community_score', 'last_watched', 'myanimelist_url'].join(',')];
    for (const x of library.getWatchlist('title_asc')) {
      lines.push([x.title, x.titleEnglish, x.format, x.releaseDate?.slice(0, 4), status(x), x.progress ?? x.watchedCount, x.airedEpisodes ?? x.episodesCount, x.totalEpisodes,
        x.rating, x.averageScore, x.lastWatchedAt?.slice(0, 10), `https://myanimelist.net/anime/${x.malId}`].map(cell).join(','));
    }
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="anime-library-${new Date().toISOString().slice(0, 10)}.csv"`, 'Cache-Control': 'no-store' });
    res.end('\ufeff' + lines.join('\r\n'));
  },
  'GET /api/seasonal': async (req, res, url) => sendJSON(res, 200, await insights.seasonal({ refresh: url.searchParams.get('refresh') === '1' })),
  'GET /api/history': (req, res, url) => sendJSON(res, 200, insights.history({ before: url.searchParams.get('before') || null, limit: Math.min(200, Number(url.searchParams.get('limit')) || 60) })),

  // Account page of the single-passphrase tracker (the hub before accounts are on): the passphrase,
  // the extension and the Crunchyroll account the sync follows. Hosted accounts mode uses /auth/*.
  'GET /api/me': (req, res) => {
    if (require('./db').MULTI) return sendJSON(res, 404, { error: 'not found' });
    const st = require('./state');
    const cr = st.get('crAccount');
    const seen = st.get('extension');
    const last = db.prepare("SELECT at FROM sync_log WHERE source = 'extension' ORDER BY id DESC LIMIT 1").get();
    return sendJSON(res, 200, {
      mode: Boolean(process.env.APP_PASSPHRASE) ? 'passphrase' : 'open',
      crunchyroll: cr && cr.id ? { since: cr.at || null, profile: Boolean(cr.profile), ending: String(cr.id).slice(-4) } : null,
      extension: { seen: seen?.version || null, seenAt: seen?.at || null, latest: require('../extension/manifest.json').version, lastSyncAt: last ? `${last.at.replace(' ', 'T')}Z` : null }
    });
  },
  // Only the signed-in page asks (custom header, never set cross-site); the extension already has it.
  'POST /api/me/passphrase': (req, res) => {
    requireClientHeader(req);
    if (require('./db').MULTI || !Boolean(process.env.APP_PASSPHRASE)) return sendJSON(res, 404, { error: 'not found' });
    res.setHeader('Cache-Control', 'no-store');
    return sendJSON(res, 200, { passphrase: process.env.APP_PASSPHRASE });
  },
  // Forget the Crunchyroll account the sync follows: the next sync ties it to whoever is signed in then.
  'POST /api/crunchyroll/forget-account': (req, res) => {
    requireClientHeader(req);
    db.prepare("DELETE FROM app_state WHERE key = 'crAccount'").run();
    return sendJSON(res, 200, { ok: true });
  },
  // The website adds ?for=page: it shows the sync state and never fetches anything from Crunchyroll,
  // so it is spared the "what to fetch next" lists (most of the work). The extension gets everything.
  'GET /api/crunchyroll/status': (req, res, url) => sendJSON(res, 200, crunchyroll.status({ wants: url.searchParams.get('for') !== 'page' })),
  'POST /api/crunchyroll/ingest': async (req, res) => {
    requireClientHeader(req);
    if (req.headers['x-extension-version']) { try { require('./state').set('extension', { version: String(req.headers['x-extension-version']).slice(0, 20) }); } catch {} }
    const body = await parseBody(req);
    const rows = Array.isArray(body) ? body : body.rows;
    if (!Array.isArray(rows)) return sendJSON(res, 400, { error: 'rows array required' });
    // Hosted mode takes history in batches of 500 plays (the extension sends a first sync in pieces).
    if (require('./db').MULTI && rows.length > 500) return sendJSON(res, 413, { error: 'Send at most 500 plays per request.', maxRows: 500 });
    const other = crunchyroll.otherAccount(body.account);
    if (other) return sendJSON(res, 409, { error: other });
    return sendJSON(res, 200, await crunchyroll.ingest(rows, { source: body.source === 'manual' ? 'manual' : 'extension' }));
  },
  // Season lists of Crunchyroll series for library shows you haven't played yet: pick each show's season.
  'POST /api/crunchyroll/series-seasons': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    return sendJSON(res, 200, crunchyroll.chooseSeriesSeasons(body.items));
  },
  'POST /api/crunchyroll/episodes': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    return sendJSON(res, 200, await crunchyroll.applySeasonEpisodes(body.seasons));
  },
  // Crunchyroll series search results from the extension: [{ malId, candidates: [{ id, title }] }].
  'POST /api/crunchyroll/series': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    const result = require('./crlinks').applyResults(Array.isArray(body.results) ? body.results.slice(0, 50) : []);
    if (result.found) insights.invalidate();
    return sendJSON(res, 200, result);
  },
  // Crunchyroll's A-Z list of series, read by the extension about once a week (Browse: On Crunchyroll).
  'POST /api/crunchyroll/catalog': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    return sendJSON(res, 200, require('./crcatalog').store(Array.isArray(body.items) ? body.items.slice(0, 20000) : []));
  },
  // For the extension's card on crunchyroll.com series pages.
  // MyAnimeList export import (the page parses the XML and sends the entries).
  'POST /api/import/mal': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    const entries = Array.isArray(body.entries) ? body.entries.slice(0, 10000) : [];
    const summary = library.importMalList(entries);
    // Metadata, episode titles and thumbnails for the new shows fill in in the background.
    const ids = entries.map((e) => Number(e.malId)).filter(Boolean);
    anilist.fetchFullByMalIds(ids).catch(() => {}).finally(() => ids.slice(0, 300).forEach((id) => sync.enqueue(id)));
    insights.invalidate();
    return sendJSON(res, 200, summary);
  },
  'GET /api/library/suspicious': (req, res) => sendJSON(res, 200, library.suspiciousProgress()),
  'POST /api/library/odd-accept': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    if (!Number(body.malId)) return sendJSON(res, 400, { error: 'malId required' });
    return sendJSON(res, 200, library.acceptOddProgress(body.malId, Boolean(body.undo)));
  },
  'GET /api/crunchyroll/series-info': (req, res, url) => sendJSON(res, 200, require('./crlinks').showsForSeries(String(url.searchParams.get('seriesId') || ''))),
  'POST /api/crunchyroll/dismiss-play': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    if (!body.episodeId) return sendJSON(res, 400, { error: 'episodeId required' });
    return sendJSON(res, 200, crunchyroll.dismissPlay(String(body.episodeId), Boolean(body.undo)));
  },
  // Web Push (installed app on phones): key, subscribe, unsubscribe, test, and the latest message text.
  'GET /api/push/key': async (req, res) => { const push = require('./push'); sendJSON(res, 200, { publicKey: (await push.keys()).publicKey, devices: push.subscriptions().length }); },
  'POST /api/push/subscribe': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    const origin = req.headers.origin || (req.headers.host ? `https://${req.headers.host}` : '');
    return sendJSON(res, 200, require('./push').subscribe(body.subscription, origin));
  },
  'POST /api/push/unsubscribe': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    return sendJSON(res, 200, require('./push').unsubscribe(String(body.endpoint || '')));
  },
  'POST /api/push/test': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req).catch(() => ({}));
    // Only to the device that asked (when it says which); otherwise every device.
    return sendJSON(res, 200, await require('./push').sendAll({ title: 'Tsuzuku', body: 'Notifications work on this device. New episodes will show up here.', url: '/#/up-next' }, { only: typeof body.endpoint === 'string' ? body.endpoint : null }));
  },
  'GET /api/push/latest': (req, res) => sendJSON(res, 200, require('./state').get('pushLatest') || { title: 'Tsuzuku', body: 'Something new is waiting in Up Next.', url: '/#/up-next' }),
  'GET /api/calendar': (req, res) => sendJSON(res, 200, { path: `/calendar/${require('./calendar').token()}.ics` }),
  'POST /api/calendar/reset': async (req, res) => {
    requireClientHeader(req);
    return sendJSON(res, 200, { path: `/calendar/${require('./calendar').token(true)}.ics` });
  },
  'POST /api/crunchyroll/hide-sampled': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    if (!body.seasonId) return sendJSON(res, 400, { error: 'seasonId required' });
    return sendJSON(res, 200, crunchyroll.hideSampled(String(body.seasonId).slice(0, 40), Boolean(body.undo)));
  },
  'POST /api/crunchyroll/track': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    if (!body.seasonId) return sendJSON(res, 400, { error: 'seasonId required' });
    const result = await crunchyroll.trackSeason(String(body.seasonId));
    insights.invalidate();
    return sendJSON(res, 200, result);
  },
  'POST /api/crunchyroll/remap': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    if (!body.seasonId || !num(body.malId)) return sendJSON(res, 400, { error: 'seasonId and malId required' });
    return sendJSON(res, 200, await crunchyroll.remapSeason(String(body.seasonId), num(body.malId), num(body.offset)));
  },
  'POST /api/crunchyroll/confirm': async (req, res) => {
    requireClientHeader(req);
    const body = await parseBody(req);
    return sendJSON(res, 200, crunchyroll.confirmSeason(String(body.seasonId || '')));
  },

  'GET /api/stats': (req, res) => sendJSON(res, 200, {
    library: db.prepare('SELECT COUNT(*) n FROM watchlist').get().n,
    episodes: {
      ...db.prepare('SELECT COUNT(*) n, COALESCE(SUM(watched), 0) w FROM episode_watch').get(),
      i: db.prepare('SELECT COUNT(*) i FROM episode_sync WHERE image_blob IS NOT NULL OR image_url IS NOT NULL').get().i
    },
    images: images.stats()
  }),

  'GET /api/episode-image': (req, res, url) => {
    const malId = num(url.searchParams.get('malId'));
    const ep = num(url.searchParams.get('episodeNumber'));
    const row = library.getEpisodeImage(malId, ep);
    if (!row?.imageBlob || (process.env.AUTH_MODE === 'accounts' && require('./accounts/switches').thumbnailsOff())) { res.writeHead(404); return res.end(); }
    const etag = `"${malId}-${ep}-${String(row.updatedAt || '').replace(/\D/g, '')}"`;
    const headers = { 'Content-Type': row.imageMime || 'image/jpeg', ETag: etag,
      // Versioned URL (?v=) changes when the image changes, so it can be cached forever.
      'Cache-Control': url.searchParams.get('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=86400' };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, headers);
    return res.end(row.imageBlob);
  }
};

async function handle(req, res, url) {
  if (url.pathname.startsWith('/img/')) { await images.handle(req, res, url); return true; }
  // Airing calendar: the secret token in the path is the only credential (calendar apps can't log in).
  const cal = req.method === 'GET' && url.pathname.match(/^\/calendar\/([a-f0-9]{48})\.ics$/);
  if (cal) {
    const calendar = require('./calendar');
    if (!calendar.checkToken(cal[1])) { res.writeHead(404); res.end(); return true; }
    res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'private, max-age=1800' });
    res.end(calendar.feed());
    return true;
  }
  const handler = routes[`${req.method} ${url.pathname}`];
  if (!handler) return false;
  try {
    await handler(req, res, url);
  } catch (err) {
    sendJSON(res, err.status || 500, { error: String(err.message || err), ...(err.code ? { code: err.code } : {}), ...(err.relay ? { relay: err.relay } : {}) });
  }
  return true;
}

module.exports = { handle, csvCell, routeKeys: () => Object.keys(routes) };
