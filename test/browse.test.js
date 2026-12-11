'use strict';
// The Browse tab: loading the offline anime database, grouping franchises, and the filters.
process.env.ANIME_DB = ':memory:';
process.env.TIMEZONE = 'UTC';
global.fetch = async () => { throw new Error('network disabled in tests'); };

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { db } = require('../server/db');
const manami = require('../server/sources/manami');
const browse = require('../server/browse');
const library = require('../server/library');

const entry = (mal, al, title, extra = {}) => ({
  sources: [`https://myanimelist.net/anime/${mal}`, ...(al ? [`https://anilist.co/anime/${al}`] : [])],
  title, type: 'TV', episodes: 12, status: 'FINISHED', animeSeason: { season: 'SPRING', year: 2016 },
  picture: `https://cdn.myanimelist.net/images/anime/1/${mal}.jpg`, duration: { value: 1440, unit: 'SECONDS' },
  score: { arithmeticMean: 7.5 }, synonyms: [], relatedAnime: [], tags: [], ...extra
});
const rel = (...ids) => ids.map((id) => `https://myanimelist.net/anime/${id}`);

test('entries without both a MAL and an AniList id, 18+ entries, and short music or ad specials are left out', () => {
  assert.ok(manami.rowFrom(entry(9101, 1, 'Kept')));
  assert.equal(manami.rowFrom(entry(9102, null, 'MAL only')), null);
  assert.equal(manami.rowFrom(entry(9103, 3, 'Adult', { tags: ['hentai'] })), null);
  assert.equal(manami.rowFrom(entry(9104, 4, 'MV', { type: 'SPECIAL', episodes: 1, duration: { value: 240, unit: 'SECONDS' }, tags: ['music'] })), null);
  // A full show about music stays.
  assert.ok(manami.rowFrom(entry(9105, 5, 'Band Show', { tags: ['music'] })));
  const r = manami.rowFrom(entry(9106, 6, 'Fields', { status: 'ONGOING', synonyms: ['Latin Alias', 'ラテン'], relatedAnime: rel(9106, 9101) }));
  assert.equal(r.status, 'RELEASING');
  assert.deepEqual(JSON.parse(r.synonyms), ['Latin Alias']);
  assert.deepEqual(JSON.parse(r.related), [9101]);
  assert.equal(r.duration, 24);
});

test('franchises join seasons that link both ways under a shared title word, and keep crossovers apart', async () => {
  const lines = [
    { lastUpdate: '2026-07-04' },
    entry(9201, 1201, 'Kono Subarashii Sekai', { synonyms: ['KonoSuba'], relatedAnime: rel(9202, 9204) }),
    entry(9202, 1202, 'Kono Subarashii Sekai 2', { animeSeason: { season: 'WINTER', year: 2017 }, relatedAnime: rel(9201, 9204) }),
    entry(9203, 1203, 'Re:Zero kara', { relatedAnime: rel(9204) }),
    // The crossover links every franchise it borrows from, and they link back.
    entry(9204, 1204, 'Isekai Quartet', { animeSeason: { season: 'SPRING', year: 2019 }, relatedAnime: rel(9201, 9202, 9203) }),
    entry(9205, 1205, 'Kono Subarashii Movie', { type: 'MOVIE', relatedAnime: rel(9202) }) // one-way link: not joined
  ];
  const buf = zlib.zstdCompressSync(Buffer.from(lines.map((x) => JSON.stringify(x)).join('\n')));
  const r = await manami.loadStream(new Response(buf).body, '2026-12-01T00:00:00Z');
  assert.equal(r.rows, 5);
  assert.equal(r.lastUpdate, '2026-07-04');
  // A newer season from AniList, linked to S2 as its sequel (no title word in common needed).
  const al = manami.rowFromAniList({ id: 1206, idMal: 9206, format: 'TV', title: { romaji: 'Totally Renamed 3' }, seasonYear: 2026, relations: { edges: [{ relationType: 'PREQUEL', node: { idMal: 9202, type: 'ANIME' } }] } });
  db.prepare(`INSERT INTO catalog_anime (mal_id, anilist_id, title, synonyms, format, year, related, strong, source) VALUES (@mal_id, @anilist_id, @title, @synonyms, @format, @year, @related, @strong, @source)`).run(al);
  browse.rebuildFranchises();
  const fid = (id) => db.prepare('SELECT franchise_id f FROM catalog_anime WHERE mal_id = ?').get(id).f;
  assert.equal(fid(9202), fid(9201));
  assert.equal(fid(9206), fid(9201));
  assert.notEqual(fid(9204), fid(9201));
  assert.notEqual(fid(9204), fid(9203));
  assert.notEqual(fid(9205), fid(9201));
  // The franchise is named after its first TV season.
  assert.equal(fid(9201), 9201);

  // Filters: watch S1 only, and the KonoSuba row has a gap (S2 and the new season left).
  library.addToLibrary({ malId: 9201, title: 'Kono Subarashii Sekai', totalEpisodes: 12 });
  const ep = db.prepare('INSERT OR IGNORE INTO episode_watch (mal_id, episode_number, season, watched) VALUES (9201, ?, 1, 0)');
  for (let n = 1; n <= 12; n += 1) ep.run(n);
  library.markWatchedThrough(9201, 12);
  const row = (page) => page.franchises.find((f) => f.id === 9201);
  const gaps = browse.browse({ show: 'gaps' });
  assert.ok(row(gaps));
  assert.deepEqual(row(gaps).entries.map((e) => e.state), ['watched', 'none', 'none']);
  assert.equal(row(browse.browse({ show: 'new' })), undefined);
  assert.equal(row(browse.browse({ show: 'watched' })), undefined);
  // Search covers aliases; a letter tab only shows its letter, but counts every letter.
  assert.ok(row(browse.browse({ q: 'konosuba' })));
  const k = browse.browse({ letter: 'I' });
  assert.equal(row(k), undefined);
  assert.equal(k.letters.K, 2); // KonoSuba and its movie
  assert.equal(k.letters.I, 1);
});

test("Crunchyroll's catalog marks matching entries and their franchise's seasons as on Crunchyroll; a short read changes nothing", () => {
  const crcatalog = require('../server/crcatalog');
  const filler = Array.from({ length: 500 }, (_, i) => ({ id: `GFILL${String(i).padStart(5, '0')}`, title: `Filler Show ${i}`, type: 'series' }));
  assert.equal(crcatalog.store(filler.slice(0, 10)).stored, 0);
  const r = crcatalog.store([...filler, { id: 'GKONOSUBA1', title: 'KonoSuba', slug: 'konosuba', type: 'series' }]);
  assert.equal(r.stored, 501);
  const row = (page) => page.franchises.find((f) => f.id === 9201);
  const k = row(browse.browse({ q: 'kono subarashii' }));
  const on = Object.fromEntries(k.entries.map((e) => [e.malId, e.onCrunchyroll]));
  assert.equal(on[9201], true); // matched by its alias
  assert.equal(on[9202], true); // a TV season of the same franchise
  // A read far shorter than the last one is taken as cut short.
  assert.equal(crcatalog.store(filler.slice(0, 350)).stored, 0);
  assert.equal(row(browse.browse({ q: 'kono subarashii' })).entries[0].onCrunchyroll, true);
});
