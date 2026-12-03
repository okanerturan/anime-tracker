import { api } from '../api.js';
import { h, fill, icon, media, progress, cardLink, statusPill, ago, toast, FORMAT_LABEL, titleMatches } from '../ui.js';
import { openAnime } from '../drawer.js';
import { bus } from '../bus.js';
import { rememberPlay } from '../playcheck.js';
import { showCard, playPill } from '../components.js';

const FILTERS = [
  ['all', 'All'], ['watching', 'Watching'], ['almost', 'Almost done'], ['unfinished', 'Unfinished'], ['completed', 'Completed'], ['sequel', 'Sequel out'],
  ['airing', 'Airing'], ['not-started', 'Not started'], ['upcoming', 'Upcoming'], ['on-hold', 'On hold'], ['dropped', 'Dropped'], ['rated', 'Rated']
];
// What each empty filter means, so an empty grid explains itself.
const EMPTY = {
  all: 'Your library is empty. Sync Crunchyroll or add a show from Discover.',
  watching: 'Nothing in progress right now.',
  almost: 'No show is within three episodes of its finale.',
  unfinished: 'No unfinished shows: everything you started is either done or still active.',
  completed: 'Nothing finished yet.',
  sequel: 'No finished show has a new season waiting.',
  airing: 'None of your shows is airing at the moment.',
  'not-started': 'Everything in your library has at least one episode watched.',
  upcoming: 'No upcoming seasons in your library. New seasons of finished shows appear on Up Next.',
  'on-hold': 'Nothing on hold. “Put on hold” lives in a show’s details and on Up Next cards.',
  dropped: 'Nothing dropped. Shows you quietly stopped watching are under Unfinished; “Drop” hides one from Up Next for good.',
  rated: 'No ratings yet. Open a show from the library and tap a star; ratings steer your recommendations.'
};
const DAY = 86400000;
// Seasons of one series are stacked into one card unless you split them (the "Stack seasons" chip).
const state = { filter: 'all', query: '', sort: 'activity_desc', group: true, items: null, part: 'all' };
// Inside Unfinished: the ones a sitting away from done, and the ones you only sampled.
const PARTS = [['all', 'All'], ['near', '1–2 left'], ['barely', 'Barely started']];
function partOf(x) {
  const left = progressState(x).left;
  if (left >= 1 && left <= 2) return 'near';
  if ((x.progress ?? x.watchedCount) <= 1) return 'barely';
  return 'mid';
}
// Select mode: tap cards to pick them, then Hold / Drop / Back to active for all of them at once.
const select = { on: false, ids: new Set(), onChange: () => {} };
// Remember the last filter and sort per browser.
try { const saved = JSON.parse(localStorage.getItem('library:view') || 'null'); if (saved) { state.filter = saved.filter || state.filter; state.sort = saved.sort || state.sort; state.group = saved.split !== true; } } catch {}
// "split" (not "group"): stacking is the default, so only a choice to split is worth remembering, and
// a view saved when stacking was opt-in doesn't keep it off.
const remember = () => { try { localStorage.setItem('library:view', JSON.stringify({ filter: state.filter, sort: state.sort, split: !state.group })); } catch {} };
// Something changed (a tick, a rating, a removal, relayed metadata). If the Library is on screen,
// fetch the fresh list quietly and redraw just the cards, so the search box keeps focus and text;
// otherwise drop the list so the next visit fetches it.
let liveDraw = null;
bus.on('library-changed', () => {
  if (!(mounted?.isConnected && liveDraw && state.items)) { state.items = null; return; }
  const serverSort = serverSortOf(state.sort);
  api.watchlist(serverSort).then((fresh) => {
    writeSnap(serverSort, fresh);
    if (serverSortOf(state.sort) !== serverSort || !mounted?.isConnected) return;
    state.items = fresh;
    liveDraw();
  }).catch(() => { state.items = null; });
});

// Last known list per sort, so the page paints before the network answers.
const snapKey = (sort) => `library:snapshot:${sort}`;
function readSnap(sort) { try { const s = JSON.parse(localStorage.getItem(snapKey(sort)) || 'null'); return s && Date.now() - s.at < 86400000 ? s.items : null; } catch { return null; } }
function writeSnap(sort, items) { try { localStorage.setItem(snapKey(sort), JSON.stringify({ at: Date.now(), items })); } catch {} }

function matches(x) {
  const st = progressState(x).key;
  const wanted = {
    watching: ['watching', 'almost', 'caught-up'], almost: ['almost'], unfinished: ['unfinished'], completed: ['completed'],
    'not-started': ['not-started'], upcoming: ['upcoming'], 'on-hold': ['on-hold'], dropped: ['dropped']
  }[state.filter];
  if (state.filter === 'rated' && !x.rating) return false;
  if (state.filter === 'sequel' && !(x.sequel && progressState(x).key === 'completed')) return false;
  if (state.filter === 'airing' && x.status !== 'RELEASING') return false;
  if (wanted && !wanted.includes(st)) return false;
  if (state.filter === 'unfinished' && state.part !== 'all' && partOf(x) !== state.part) return false;
  if (state.query && !titleMatches(x, state.query, (x.genres || []).join(' '))) return false;
  return true;
}

/** One visual state per show: completed, caught up (airing), almost done, watching, not started, upcoming. */
function progressState(x) {
  const aired = x.airedEpisodes ?? x.episodesCount;
  const left = aired ? Math.max(0, aired - (x.progress ?? x.watchedCount)) : x.unwatchedCount;
  if (x.listStatus === 'dropped') return { key: 'dropped', label: 'Dropped', left };
  if (x.listStatus === 'on_hold') return { key: 'on-hold', label: 'On hold', left };
  if (x.status === 'NOT_YET_RELEASED') return { key: 'upcoming', label: 'Upcoming', left };
  if (!(x.progress ?? x.watchedCount)) return { key: 'not-started', label: aired ? `${aired} eps` : 'Not started', left };
  if (!left) {
    if (x.status !== 'RELEASING') return { key: 'completed', label: '✓ Completed', left };
    const at = x.nextAiringAt ? x.nextAiringAt * (x.nextAiringAt < 1e12 ? 1000 : 1) : null;
    const days = at ? Math.max(0, Math.round((at - Date.now()) / 86400000)) : null;
    return { key: 'caught-up', label: days === null ? 'Caught up' : days === 0 ? 'New today' : days === 1 ? 'New tomorrow' : `Next in ${days} days`, left };
  }
  // Unfinished = started, episodes waiting, and no activity for months (same rule as Up Next's "Paused a while ago").
  const ageDays = x.lastWatchedAt ? (Date.now() - new Date(x.lastWatchedAt).getTime()) / DAY : 9999;
  const progress = aired ? (x.progress ?? x.watchedCount) / aired : 0;
  if (ageDays > 120 && !(progress >= 0.5 && ageDays <= 365)) return { key: 'unfinished', label: `${left} left${x.lastWatchedAt ? ` · ${ago(x.lastWatchedAt)}` : ''}`, left };
  // Almost done = close to the end of the season, judged by its announced length, not by aired episodes.
  const seasonLeft = x.totalEpisodes ? Math.max(0, x.totalEpisodes - (x.progress ?? x.watchedCount)) : null;
  if (seasonLeft != null && seasonLeft <= 3 && left <= 3) return { key: 'almost', label: `Almost done · ${seasonLeft} left`, left };
  return { key: 'watching', label: `${left} new`, left };
}

/**
 * What the entries of a series have in common at the start of their titles ("JUJUTSU KAISEN"), and
 * how many words that is; else the first one's title and 0.
 */
function seriesName(items) {
  const titles = items.map((y) => (y.titleEnglish || y.title || '').trim()).filter(Boolean);
  const words = titles.map((t) => t.split(/\s+/));
  // "KAISEN:" and "Kaisen" are the same word.
  const bare = (w) => w.replace(/[:,\-–~!?.]+$/, '').toLowerCase();
  const shared = [];
  for (let i = 0; words.length > 1 && words.every((w) => w[i] != null && bare(w[i]) === bare(words[0][i])); i += 1) shared.push(words[0][i]);
  // "X Season" is "X": the season word belongs to each entry's own part of the name.
  while (shared.length && /^(season|part|cour|the|movie)$/i.test(bare(shared.at(-1)))) shared.pop();
  const name = shared.join(' ').replace(/[\s:,\-–~]+$/, '');
  return name.length >= 4 ? { name, words: shared.length } : { name: titles[0] || 'Series', words: 0 };
}

/** An entry's own part of the name once the series name is said above it: "Season 2", "0", "The movie". */
function partName(y, sharedWords) {
  const full = (y.titleEnglish || y.title || '').trim();
  if (!sharedWords) return full;
  const rest = full.split(/\s+/).slice(sharedWords).join(' ').replace(/^[\s:,\-–~]+/, '').trim();
  if (rest) return rest;
  return y.format === 'MOVIE' ? 'The movie' : ['TV', 'TV_SHORT', 'ONA'].includes(y.format) ? 'Season 1' : (FORMAT_LABEL[y.format] || full);
}

/**
 * A stack opened: every entry of the series in release order, dealt out as cards in a sheet over the
 * page. Each card is the ordinary library card (progress, Play, ✓) and opens that entry's details;
 * the sheet stays underneath, so closing the details brings you back to pick another season.
 */
let seriesSheet = null;
/** A season of the series that isn't in your library: its poster, when it came out, and Add (once it has aired). */
function missingCard(y, shownTitle) {
  const soon = y.status === 'NOT_YET_RELEASED' || !y.aired;
  const add = soon ? null : h('button', { type: 'button', class: 'btn small primary' }, 'Add to library');
  const el = showCard({ show: { malId: y.malId, title: y.titleEnglish || y.title, image: y.imageUrl }, eager: true, title: shownTitle, cls: 'is-missing',
    badges: [h('div', { class: 'badge-end' }, h('span', { class: `pill ${soon ? 'upcoming' : 'accent'}` }, soon ? 'Coming' : y.status === 'RELEASING' ? 'Airing · not added' : 'Not added'))],
    meta: h('div', { class: 'card-meta' }, h('span', {}, [y.releaseDate?.slice(0, 4), FORMAT_LABEL[y.format] || y.format, y.totalEpisodes ? `${y.totalEpisodes} eps` : null].filter(Boolean).join(' · '))),
    actions: add ? [add] : null });
  add?.addEventListener('click', async () => {
    add.disabled = true; add.textContent = 'Adding…';
    try {
      await api.add({ malId: y.malId, title: y.title, titleEnglish: y.titleEnglish, imageUrl: y.imageUrl, releaseDate: y.releaseDate, totalEpisodes: y.totalEpisodes });
      add.textContent = 'Added'; el.classList.remove('is-missing'); bus.emit('library-changed');
      toast(`Added ${y.titleEnglish || y.title}`);
    } catch (err) { add.disabled = false; add.textContent = 'Add to library'; toast(err.message); }
  });
  return el;
}

async function openSeries(top, members) {
  seriesSheet?.remove();
  // Every season of the series, yours or not (a new season out shows up here even before you add it).
  const all = await api.series(top.malId).catch(() => []);
  const have = new Set(members.map((y) => y.malId));
  const extra = all.filter((y) => !have.has(y.malId) && ['TV', 'TV_SHORT', 'ONA', 'MOVIE', 'OVA', 'SPECIAL'].includes(y.format));
  const ordered = [...members, ...extra.map((y) => ({ ...y, missing: true }))]
    .sort((a, b) => String(a.releaseDate || '9999').localeCompare(String(b.releaseDate || '9999')) || a.malId - b.malId);
  const { name, words } = seriesName(ordered);
  const missingCount = extra.length;
  const close = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', title: 'Close' }, icon('close'));
  const sheet = h('dialog', { class: 'series-sheet', 'aria-label': `${name}: ${ordered.length} in the series` },
    h('div', { class: 'series-head' },
      h('div', {}, h('h2', {}, name), h('p', { class: 'sub' }, `${members.length} in your library${missingCount ? `, ${missingCount} more in the series` : ''} · numbered in release order`)),
      close),
    h('div', { class: 'cards series-cards', style: { '--rows': '4' } }, ordered.map((y, i) => {
      // The series name is the sheet's heading, so each card says only its own part of it.
      const c = y.missing ? missingCard(y, partName(y, words)) : card(y, 1, true, [], null, partName(y, words));
      c.style.setProperty('--i', String(i));
      c.append(h('span', { class: 'order-badge num', 'aria-label': `${i + 1} in order` }, String(i + 1)));
      if (y.malId === top.malId) c.classList.add('is-current');
      return c;
    })));
  close.addEventListener('click', () => sheet.close());
  // A click on the dimmed page around the sheet closes it (the dialog element itself is the only target there).
  sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });
  // Removed once its closing transition has had time to run.
  sheet.addEventListener('close', () => setTimeout(() => { sheet.remove(); if (seriesSheet === sheet) seriesSheet = null; }, 400));
  seriesSheet = sheet;
  document.body.append(sheet);
  sheet.showModal();
}

// Esc folds an open fan back up (it stays folded until the pointer leaves that stack).
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
  const open = document.querySelector('.card.is-stack:hover');
  if (open) open.dataset.folded = '';
});

/** `inSeries`: with "Group seasons" on, how many library entries share this card's series. */
function card(x, inSeries = 1, eager = false, behind = [], openStack = null, shownTitle = null) {
  const aired = x.airedEpisodes ?? x.episodesCount;
  const title = x.titleEnglish || x.title;
  const st = progressState(x);
  // Upcoming: the start date is what matters ("Jan 2027"; the day once it's known and near).
  const startLabel = st.key === 'upcoming' && x.releaseDate ? (() => {
    const d = new Date(x.releaseDate); if (Number.isNaN(d.getTime())) return null;
    const far = (d.getTime() - Date.now()) / 86400000 > 60;
    return d.toLocaleDateString(undefined, /-01$/.test(x.releaseDate) && far ? { month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' });
  })() : null;
  const badge = h('span', { class: `pill state-${st.key} num`, title: startLabel ? `Starts ${startLabel}` : null }, startLabel || st.label);
  // Finished, and the next season is out but untouched: a button on the poster that opens it.
  const sequel = st.key === 'completed' && x.sequel
    ? h('button', { type: 'button', class: 'play-overlay sequel-pill', title: `Open ${x.sequel.title}`, onclick: (e) => { e.stopPropagation(); openAnime({ malId: x.sequel.malId, title: x.sequel.title }); } },
        icon('play'), h('span', {}, x.sequel.airing ? 'Sequel airing' : 'Sequel out'))
    : null;
  // In-progress shows get a Play pill straight to the next episode, like Up Next.
  const play = x.nextEpisodeUrl && ['watching', 'almost', 'unfinished', 'not-started'].includes(st.key)
    ? playPill(x.nextEpisodeUrl, x.nextEpisodeUrlIsExact ? `E${x.nextEpisode}` : x.nextEpisodeSite === 'Crunchyroll' ? (st.key === 'not-started' ? 'Start' : 'Open') : x.nextEpisodeSite, {
        label: x.nextEpisodeUrlIsExact ? `Play episode ${x.nextEpisode} of ${title} on Crunchyroll` : `Open ${title} on ${x.nextEpisodeSite}`,
        onClick: () => { if (x.nextEpisodeUrlIsExact) rememberPlay({ malId: x.malId, title }, x.nextEpisode); } })
    : null;
  // Same tick as Up Next: mark the next episode watched from the card.
  const tick = x.nextEpisode && ['watching', 'almost', 'unfinished', 'caught-up'].includes(st.key) && st.left > 0
    ? h('button', { type: 'button', class: 'icon-btn card-tick card-tick--bottom', 'aria-label': `Mark episode ${x.nextEpisode} of ${title} watched`, title: `Mark E${x.nextEpisode} watched` }, icon('check'))
    : null;
  if (tick) tick.addEventListener('click', async () => {
    tick.disabled = true;
    try {
      const r = await api.watchedThrough(x.malId, x.nextEpisode); bus.emit('library-changed'); redrawIfShown();
      toast(`E${x.nextEpisode} of ${title} marked watched`, { label: 'Undo', onClick: async () => { try { await api.unmark(x.malId, r.episodes || [x.nextEpisode]); await api.restoreListStatus(x.malId, r.previousListStatus); bus.emit('library-changed'); redrawIfShown(); } catch (err) { toast(err.message); } } });
    }
    catch (err) { tick.disabled = false; toast(err.message); }
  });
  // A stack says how many entries it stands for, on the poster where it can't be cut short.
  const stackCount = inSeries > 1
    ? h('span', { class: 'pill dark stack-count num', role: 'img', 'aria-label': `${inSeries} in this series`, title: `${inSeries} in this series in your library (seasons, movies, specials). Open it to see them all.` }, icon('stack'), String(inSeries))
    : null;
  const el = showCard({ show: { ...x, title, image: x.imageUrl }, eager, title: shownTitle || '',
    // A stack stands for several entries: clicking it deals them out (openSeries) instead of opening one.
    open: inSeries > 1 && openStack ? () => openStack(x) : null, cls: `is-${st.key} ${inSeries > 1 ? 'is-stack' : ''} ${select.on && select.ids.has(x.malId) ? 'is-selected' : ''}`,
    // A stack's count and the state share one row, so a long state ("Almost done · 1 left") shortens
    // instead of running under the count on a narrow card.
    badges: [stackCount ? h('div', { class: 'badge-row' }, stackCount, badge) : h('div', { class: 'badge-end' }, badge), play || sequel, tick],
    progress: aired ? Math.min((x.progress ?? x.watchedCount), aired) / aired : 0,
    // One short line: an airing tag says enough on its own, so the year and format only show without it.
    meta: h('div', { class: 'card-meta' },
      st.key === 'upcoming' ? null : statusPill(x.status),
      st.key !== 'upcoming' && statusPill(x.status) ? null
        : h('span', {}, [x.releaseDate?.slice(0, 4), FORMAT_LABEL[x.format] || x.format].filter(Boolean).join(' · ')),
      x.rating ? h('span', { class: 'num rating', title: `Your rating: ${x.rating}/5` }, `★${x.rating}`) : null,
      // Out of the season's length, as on Up Next ("8/12" while airing, not "8/8" of what has aired so far).
      st.key === 'upcoming' && !(x.progress ?? x.watchedCount) ? null : h('span', {
        class: 'num push-end',
        title: x.totalEpisodes && aired != null && aired < x.totalEpisodes ? `${aired} of ${x.totalEpisodes} episodes out so far` : null
      }, `${(x.progress ?? x.watchedCount)}/${x.totalEpisodes || aired || '?'}`)),
    actions: state.filter === 'unfinished' ? triage(x, title) : null });
  // A stack: the other entries' posters fanned behind the card, and the card's own face drawn above them
  // (styles.css, "Library stacks"). The furthest poster comes first so the nearer one paints over it.
  if (inSeries > 1) {
    el.prepend(
      // --k: how far back the layer sits (1 is the nearest); the furthest comes first in the page.
      // Each fanned poster is that entry: a click opens it. Mouse only (the deck is hidden from screen
      // readers and keyboards, which open the stack's sheet with every entry instead).
      h('div', { class: 'stack-deck', 'aria-hidden': 'true' }, behind.map((y, i) => {
        const b = h('button', { type: 'button', tabindex: '-1', class: 'stack-card', title: y.title, style: { '--k': String(i + 1) } },
          h('img', { src: y.image, alt: '', loading: 'lazy', decoding: 'async' }), h('span', { class: 'stack-card-label' }, y.title));
        b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); delete el.dataset.folded; openAnime({ malId: y.malId, title: y.title, image: y.image }); });
        return b;
      }).reverse()),
      h('div', { class: 'stack-face', 'aria-hidden': 'true' }));
    // The fan opens to the side with more room and spreads only as far as that room allows, so the
    // last poster never runs off the page (each poster steps --fan-open of a card width further out).
    el.addEventListener('pointerenter', () => {
      const r = el.getBoundingClientRect();
      const n = behind.length || 1;
      const right = document.documentElement.clientWidth - 8 - r.right;
      const left = r.left - 8;
      const side = right >= r.width * 0.45 * n || right >= left ? 'right' : 'left';
      const room = side === 'right' ? right : left;
      // The rotation swings a poster's outer corner out by about a fifth of its width at the far end.
      const step = Math.max(0.16, Math.min(0.45, (room - r.width * 0.2) / (r.width * n)));
      el.dataset.fan = side;
      el.style.setProperty('--fan-open', `${Math.round(step * 100)}%`);
    });
    el.addEventListener('pointerleave', () => { delete el.dataset.folded; });
  }
  // In select mode a click anywhere on the card toggles it (capture phase, before links and buttons).
  el.addEventListener('click', (e) => {
    if (!select.on) return;
    e.preventDefault(); e.stopPropagation();
    if (select.ids.has(x.malId)) select.ids.delete(x.malId); else select.ids.add(x.malId);
    paintSelected();
    select.onChange();
  }, true);
  // Screen readers: a hidden "Selected" label, since the outline alone isn't announced.
  const srSel = h('span', { class: 'sr-only' });
  el.append(srSel);
  const paintSelected = () => { const on = select.on && select.ids.has(x.malId); el.classList.toggle('is-selected', on); srSel.textContent = on ? 'Selected' : ''; };
  paintSelected();
  return el;
}

/** Hold / Drop straight from an Unfinished card, with Undo in the toast. */
function triage(x, title) {
  const act = (label, status, cls) => {
    const b = h('button', { type: 'button', class: cls }, label);
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await api.setListStatus(x.malId, status);
        x.listStatus = status;
        bus.emit('library-changed');
        redrawIfShown();
        toast(status === 'dropped' ? `Dropped ${title}` : `${title} is on hold`, { label: 'Undo', onClick: async () => {
          try { await api.setListStatus(x.malId, null); x.listStatus = null; bus.emit('library-changed'); redrawIfShown(); } catch (err) { toast(err.message); }
        } });
      } catch (err) { b.disabled = false; toast(err.message); }
    });
    return b;
  };
  return h('div', { class: 'card-actions card-actions--pair' }, act('Hold', 'on_hold', 'btn small'), act('Drop', 'dropped', 'btn small ghost'));
}

// The container this page last rendered into; async redraws only touch it while it's on screen.
let mounted = null;
const redrawIfShown = () => { if (mounted?.isConnected) render(mounted); };
const serverSortOf = (sort) => (['left_asc', 'rating_desc'].includes(sort) ? 'activity_desc' : sort);

export async function render(view) {
  mounted = view;
  // Deep link: #/library?filter=unfinished&sort=left_asc
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  if (params.get('filter') && FILTERS.some(([k]) => k === params.get('filter'))) state.filter = params.get('filter');
  if (params.get('sort')) { if (state.sort !== params.get('sort')) state.items = null; state.sort = params.get('sort'); }
  if (!state.items) {
    const serverSort = ['left_asc', 'rating_desc'].includes(state.sort) ? 'activity_desc' : state.sort;
    const snap = readSnap(serverSort);
    if (snap) {
      // Paint the snapshot now; swap in the fresh list when it arrives.
      state.items = snap;
      api.watchlist(serverSort).then((fresh) => {
        writeSnap(serverSort, fresh);
        if (serverSortOf(state.sort) !== serverSort) return; // the sort changed meanwhile; that change fetched its own list
        state.items = fresh;
        if (view.isConnected) render(view);
      }).catch(() => {});
    } else {
      view.replaceChildren(h('div', { class: 'skeleton' }));
      state.items = await api.watchlist(serverSort);
      writeSnap(serverSort, state.items);
    }
  }
  const grid = h('div', { class: 'cards', style: { '--rows': state.filter === 'unfinished' ? '5' : '4' } });
  const count = h('span', { class: 'sub num' });
  // How many shows each filter would show, so a filter never looks broken when it's simply empty.
  const countFor = (key) => { const was = state.filter; const q = state.query; const part = state.part; state.filter = key; state.query = ''; state.part = 'all'; const n = state.items.filter(matches).length; state.filter = was; state.query = q; state.part = part; return n; };
  let drawSeq = 0;
  const draw = () => {
    grid.style.setProperty('--rows', state.filter === 'unfinished' ? '5' : '4');
    let list = state.items.filter(matches);
    if (state.sort === 'rating_desc') {
      // Your stars first, highest up; unrated shows after, by recent activity.
      list = [...list].sort((a, b) => ((b.rating || 0) - (a.rating || 0)) || String(b.lastWatchedAt || '').localeCompare(String(a.lastWatchedAt || '')));
    }
    if (state.sort === 'left_asc') {
      // Closest to the finish line first; ties broken by most recent activity. Finished shows go last.
      list = list.map((x) => ({ x, st: progressState(x) }))
        .sort((a, b) => ((a.st.left || Infinity) - (b.st.left || Infinity)) || String(b.x.lastWatchedAt || '').localeCompare(String(a.x.lastWatchedAt || '')))
        .map((e) => e.x);
    }
    // For in-progress views, how long it would take to finish everything shown.
    let tail = '';
    if (['watching', 'almost', 'unfinished'].includes(state.filter)) {
      const minutes = list.reduce((n, x) => n + (progressState(x).left || 0) * (x.episodeMinutes || 24), 0);
      const hrs = Math.round(minutes / 60);
      tail = minutes ? ` · ~${hrs >= 1 ? `${hrs} h` : `${Math.round(minutes)} min`} to finish them all` : '';
    }
    // Group seasons: one card per series, the entry this sort puts first (most recently watched, etc.).
    // Select mode works on what you can see: grouping is paused while selecting, and the selection
    // is trimmed to the shows on screen (a filter, search or fresh data never leaves hidden picks).
    let sizes = null;
    let members = null; // series -> every entry of it in the library, for the posters behind a stack
    if (state.group && !select.on) {
      sizes = new Map(); members = new Map();
      for (const x of state.items) {
        const k = x.series ?? x.malId;
        sizes.set(k, (sizes.get(k) || 0) + 1);
        if (!members.has(k)) members.set(k, []);
        members.get(k).push(x);
      }
      const seen = new Set();
      list = list.filter((x) => { const k = x.series ?? x.malId; if (seen.has(k)) return false; seen.add(k); return true; });
    }
    if (select.on) { const shown = new Set(list.map((x) => x.malId)); for (const id of [...select.ids]) if (!shown.has(id)) select.ids.delete(id); select.onChange(); }
    const grouped = state.group && !select.on;
    count.textContent = `${list.length}${grouped ? ' series' : ''} of ${state.items.length}${grouped ? ' shows' : ''}${tail}`;
    // Draw what fills the screen now and the rest in batches right after, so a filter tap or a
    // keystroke never waits on 400 cards; a newer draw cancels the batches still queued.
    // Up to three other entries' posters sit behind a stack's card.
    const behind = (x) => (members ? members.get(x.series ?? x.malId).filter((y) => y.malId !== x.malId && y.imageUrl).slice(0, 3).map((y) => ({ malId: y.malId, title: y.titleEnglish || y.title, image: y.imageUrl })) : []);
    const make = (x, i) => card(x, sizes ? sizes.get(x.series ?? x.malId) : 1, i < 6, behind(x), (top) => openSeries(top, members.get(top.series ?? top.malId)));
    const myDraw = ++drawSeq;
    if (list.length > 48) {
      const rest = list.slice(48);
      const more = () => {
        if (myDraw !== drawSeq || !grid.isConnected) return;
        grid.append(...rest.splice(0, 120).map((x) => make(x, Infinity)));
        if (rest.length) requestAnimationFrame(more);
      };
      requestAnimationFrame(more);
    }
    fill(grid, list.length ? list.slice(0, 48).map(make)
      : h('div', { class: 'empty' }, h('b', {}, 'Nothing here'), h('span', {}, state.query ? `No show in your library matches “${state.query}”${state.filter !== 'all' ? ' in this filter' : ''}.` : EMPTY[state.filter] || 'Nothing matches.'),
        // Not in the library: one step to find it on AniList and add it.
        state.query.trim().length >= 2 ? h('a', { class: 'btn small', href: `#/discover?q=${encodeURIComponent(state.query.trim())}` }, `Search AniList for “${state.query.trim()}”`) : null));
  };
  const search = h('input', { type: 'search', class: 'search', placeholder: 'Filter by title or genre…', value: state.query, 'aria-label': 'Filter library' });
  search.addEventListener('input', () => { state.query = search.value.trim(); draw(); });
  const chips = h('div', { class: 'chips segmented', role: 'group', 'aria-label': 'Show' }, FILTERS.map(([key, label]) => {
    const n = countFor(key);
    const b = h('button', { type: 'button', class: 'chip-toggle', 'aria-pressed': String(state.filter === key), disabled: n === 0 && key !== state.filter },
      h('span', {}, label), key === 'all' ? null : h('span', { class: 'chip-count num' }, String(n)));
    b.addEventListener('click', () => {
      state.filter = key; state.part = 'all';
      remember();
      paintBulk();
      chips.querySelectorAll('.chip-toggle').forEach((c) => c.setAttribute('aria-pressed', String(c === b)));
      draw();
    });
    return b;
  }));
  const sort = h('select', { 'aria-label': 'Sort' }, [['activity_desc', 'Recently watched'], ['left_asc', 'Fewest episodes left'], ['rating_desc', 'Your rating'], ['release_desc', 'Newest release'], ['release_asc', 'Oldest release'], ['added_desc', 'Recently added'], ['title_asc', 'Title A–Z']]
    .map(([v, l]) => h('option', { value: v, selected: state.sort === v }, l)));
  // Select mode and its action bar.
  const selectBtn = h('button', { type: 'button', class: 'chip-toggle group-toggle', 'aria-pressed': String(select.on), title: 'Pick several shows, then hold, drop or reactivate them together' }, 'Select');
  const selCount = h('span', { class: 'num', 'aria-live': 'polite' });
  const applyStatus = async (status, label) => {
    const ids = [...select.ids];
    if (!ids.length) return;
    const before = new Map(state.items.filter((x) => select.ids.has(x.malId)).map((x) => [x.malId, x.listStatus || null]));
    try {
      await api.setListStatusBatch(ids, status);
      for (const x of state.items) if (select.ids.has(x.malId)) x.listStatus = status;
      select.ids.clear(); select.onChange(); bus.emit('library-changed'); draw();
      toast(`${ids.length} show${ids.length === 1 ? '' : 's'} ${label}`, { label: 'Undo', onClick: async () => {
        try {
          // Put each show back to its own previous state, grouped by state.
          const groups = new Map(); for (const [id, st] of before) { if (!groups.has(st)) groups.set(st, []); groups.get(st).push(id); }
          for (const [st, list] of groups) await api.setListStatusBatch(list, st);
          for (const x of state.items) if (before.has(x.malId)) x.listStatus = before.get(x.malId);
          bus.emit('library-changed'); draw();
        } catch (err) { toast(err.message); }
      } });
    } catch (err) { toast(err.message); }
  };
  const bar = h('div', { class: 'select-bar', hidden: true, role: 'toolbar', 'aria-label': 'Selected shows' },
    selCount,
    h('button', { type: 'button', class: 'btn small', onclick: () => applyStatus('on_hold', 'put on hold') }, 'Hold'),
    h('button', { type: 'button', class: 'btn small', onclick: () => applyStatus('dropped', 'dropped') }, 'Drop'),
    h('button', { type: 'button', class: 'btn small ghost', onclick: () => applyStatus(null, 'back to active') }, 'Back to active'),
    h('button', { type: 'button', class: 'btn small ghost', onclick: () => { select.on = false; select.ids.clear(); selectBtn.setAttribute('aria-pressed', 'false'); select.onChange(); draw(); } }, 'Done'));
  select.onChange = () => {
    bar.hidden = !select.on;
    selCount.textContent = select.ids.size ? `${select.ids.size} selected` : 'Tap shows to select them';
    for (const b of bar.querySelectorAll('button')) if (b.textContent !== 'Done') b.disabled = !select.ids.size;
  };
  selectBtn.addEventListener('click', () => {
    select.on = !select.on; if (!select.on) select.ids.clear();
    selectBtn.setAttribute('aria-pressed', String(select.on)); select.onChange(); draw();
  });
  select.onChange();
  const groupBtn = h('button', { type: 'button', class: 'chip-toggle group-toggle', 'aria-pressed': String(state.group), title: 'One card per series (its seasons, movies and specials stacked) instead of one per season' }, 'Stack seasons');
  groupBtn.addEventListener('click', () => { state.group = !state.group; groupBtn.setAttribute('aria-pressed', String(state.group)); remember(); draw(); });
  sort.addEventListener('change', async () => {
    state.sort = sort.value;
    remember();
    // "Fewest left" is ordered here from the activity list; every other sort comes from the server.
    const serverSort = ['left_asc', 'rating_desc'].includes(state.sort) ? 'activity_desc' : state.sort;
    const fresh = await api.watchlist(serverSort);
    if (serverSortOf(state.sort) !== serverSort) return; // changed again while this one loaded
    state.items = fresh;
    draw();
  });
  // Unfinished view: one button to shelve everything untouched for a year.
  const bulk = h('button', { type: 'button', class: 'btn small ghost', hidden: true });
  const staleIds = () => state.items.filter((x) => progressState(x).key === 'unfinished' && (!x.lastWatchedAt || Date.now() - new Date(x.lastWatchedAt).getTime() > 365 * DAY)).map((x) => x.malId);
  const parts = h('div', { class: 'chips unfinished-parts', role: 'group', 'aria-label': 'Which unfinished shows' });
  const paintParts = () => {
    parts.hidden = state.filter !== 'unfinished';
    if (parts.hidden) return;
    const all = state.items.filter((x) => progressState(x).key === 'unfinished');
    fill(parts, PARTS.map(([k, label]) => {
      const n = k === 'all' ? all.length : all.filter((x) => partOf(x) === k).length;
      const b = h('button', { type: 'button', class: 'chip-toggle', 'aria-pressed': String(state.part === k), disabled: n === 0 && k !== state.part }, h('span', {}, label), h('span', { class: 'chip-count num' }, String(n)));
      b.addEventListener('click', () => { state.part = k; draw(); paintParts(); });
      return b;
    }));
  };
  const paintBulk = () => { paintParts(); const n = state.filter === 'unfinished' ? staleIds().length : 0; bulk.hidden = !n; bulk.textContent = `Review the ${n} untouched for a year (hold or drop them)`; };
  // Opens Select mode with those shows already picked: untick any you still mean to finish, then
  // Hold or Drop the rest (one Undo puts each back).
  bulk.addEventListener('click', () => {
    const ids = staleIds();
    if (!ids.length) return;
    select.on = true; select.ids = new Set(ids);
    selectBtn.setAttribute('aria-pressed', 'true');
    select.onChange(); draw();
    toast(`${ids.length} shows selected. Untick any you still want to finish, then Hold or Drop.`);
  });
  view.replaceChildren(h('section', { class: 'section' },
    h('div', { class: 'section-head' }, h('h2', {}, 'Library'), count, h('div', { class: 'push-end library-tools' }, search, selectBtn, groupBtn, h('a', { class: 'btn small ghost', href: '/api/library.csv', download: '' }, 'Export CSV'), sort)),
    h('div', { class: 'toolbar' }, chips),
    parts,
    bulk,
    grid,
    bar));
  draw();
  paintBulk();
  liveDraw = () => { draw(); paintBulk(); };
  // #/library?filter=unfinished&review=1 (from Up Next): open the review once, then drop the flag
  // from the address so later redraws can't re-select the shows you chose to keep.
  if (params.get('review') === '1') {
    history.replaceState(null, '', location.hash.replace(/([?&])review=1&?/, '$1').replace(/[?&]$/, ''));
    if (!select.on && !bulk.hidden) bulk.click();
  }
}
