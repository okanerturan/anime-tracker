// Browse: every anime, one row per franchise (seasons, movies, OVAs in release order), A-Z.
// Tick what you've seen anywhere; filters find what you haven't started, or the gaps in what you have.
import { api } from '../api.js';
import { h, fill, icon, toast, FORMAT_LABEL } from '../ui.js';
import { openAnime } from '../drawer.js';
import { bus } from '../bus.js';
import { showCard } from '../components.js';

const LETTERS = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
const SHOWS = [['all', 'Everything'], ['new', 'Not started'], ['gaps', 'Started, not finished'], ['watched', 'Seen it all'], ['library', 'In my library']];
const SORTS = [['az', 'A–Z'], ['score', 'Best rated'], ['year', 'Newest']];
const PAGE = 30;

const params = () => new URLSearchParams(location.hash.split('?')[1] || '');
function readState() {
  const p = params();
  return { letter: p.get('letter') || 'A', q: p.get('q') || '', show: p.get('show') || 'all', cr: p.get('cr') === '1', specials: p.get('specials') === '1', sort: p.get('sort') || 'az' };
}
function writeState(s) {
  const p = new URLSearchParams();
  if (s.q) p.set('q', s.q); else p.set('letter', s.letter);
  if (s.show !== 'all') p.set('show', s.show);
  if (s.cr) p.set('cr', '1');
  if (s.specials) p.set('specials', '1');
  if (s.sort !== 'az') p.set('sort', s.sort);
  history.replaceState(null, '', `#/browse?${p}`);
}

/** "Season 2" out of "Mob Psycho 100 II" in the "Mob Psycho 100" row: the part after the row's name. */
function partTitle(entry, rowTitle) {
  const t = entry.title;
  if (t !== rowTitle && t.toLowerCase().startsWith(rowTitle.toLowerCase())) {
    const rest = t.slice(rowTitle.length).replace(/^[\s:,\-–~]+/, '').trim();
    if (rest) return rest;
  }
  return t;
}

const STATE_LABEL = { watched: 'Seen', partial: 'Started', library: 'In library' };

function entryCard(e, row, onChange) {
  const soon = e.status === 'NOT_YET_RELEASED';
  const seen = e.state === 'watched';
  // ✓ on the poster: seen it (anywhere). Seen ones show a filled tick that opens the show instead.
  const tick = soon ? null : h('button', {
    type: 'button', class: `icon-btn card-tick card-tick--bottom browse-tick ${seen ? 'is-done' : ''}`,
    'aria-label': seen ? `${e.title}: seen` : `Mark ${e.title} as seen`, title: seen ? 'Seen. Open it to change episodes' : 'Seen it (anywhere): mark every episode watched'
  }, icon('check'));
  tick?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (seen) { openAnime({ malId: e.malId, title: e.title, image: e.image }); return; }
    tick.disabled = true;
    try {
      const r = await api.watchedElsewhere(e.malId);
      bus.emit('library-changed');
      onChange();
      toast(`Marked ${e.title} as seen (${r.aired} episode${r.aired === 1 ? '' : 's'})`, { label: 'Undo', onClick: async () => {
        try { await api.unmark(e.malId, r.episodes || [], r.addedToLibrary); bus.emit('library-changed'); onChange(); } catch (err) { toast(err.message); }
      } });
    } catch (err) { tick.disabled = false; toast(err.message); }
  });
  const status = soon ? h('span', { class: 'pill upcoming' }, 'Coming')
    : e.state !== 'none' ? h('span', { class: `pill state-${e.state === 'watched' ? 'completed' : e.state === 'partial' ? 'watching' : 'not-started'}` }, e.state === 'partial' && e.episodes ? `${e.watchedEpisodes}/${e.episodes}` : STATE_LABEL[e.state])
    : null;
  const card = showCard({
    show: { malId: e.malId, title: e.title, image: e.image }, title: row.entries.length === 1 ? e.title : partTitle(e, row.title), lines: 2,
    cls: `browse-card is-${e.state}`,
    // Every card has the bar (empty when nothing is watched), so titles line up across the grid.
    progress: e.episodes ? Math.min(1, (e.watchedEpisodes || 0) / e.episodes) : e.state === 'watched' ? 1 : 0,
    badges: [status ? h('div', { class: 'badge-end' }, status) : null, e.onCrunchyroll ? h('span', { class: 'pill dark browse-cr', title: 'On Crunchyroll' }, 'CR') : null, tick],
    meta: [e.year, FORMAT_LABEL[e.format] || e.format, e.episodes && e.format !== 'MOVIE' ? `${e.episodes} ep${e.episodes === 1 ? '' : 's'}` : null]
  });
  // Covers come straight from MyAnimeList's and AniList's servers: don't tell them which page asked.
  const img = card.querySelector('img');
  if (img) img.referrerPolicy = 'no-referrer';
  return card;
}

// The latest copy of each franchise shown, so an open sheet can redraw itself after a tick.
const latest = new Map();

/** "Mark all N seen" for a franchise's released, unseen entries (one request, one Undo). */
function markAllButton(f, onChange, cls = 'btn small ghost') {
  const left = f.entries.filter((e) => e.status !== 'NOT_YET_RELEASED' && e.state !== 'watched');
  if (left.length < 2) return null;
  const label = `Mark all ${left.length} seen`;
  const btn = h('button', { type: 'button', class: cls }, label);
  btn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    btn.disabled = true; btn.textContent = 'Marking…';
    try {
      const r = await api.watchedElsewhereBatch(left.map((e) => e.malId));
      bus.emit('library-changed');
      await onChange();
      toast(`Marked ${r.done.length} of ${f.title} as seen${r.skipped.length ? ` (${r.skipped.length} skipped)` : ''}`, { label: 'Undo', onClick: async () => {
        try { for (const d of r.done) await api.unmark(d.malId, d.episodes || [], d.addedToLibrary); bus.emit('library-changed'); await onChange(); } catch (err) { toast(err.message); }
      } });
    } catch (err) { btn.disabled = false; btn.textContent = label; toast(err.message); }
  });
  return btn;
}

const years = (f) => {
  const ys = f.entries.map((e) => e.year).filter(Boolean);
  if (!ys.length) return null;
  const a = Math.min(...ys); const b = Math.max(...ys);
  return a === b ? String(a) : `${a}–${b}`;
};
const progressText = (f) => (f.watched ? `${f.watched} of ${f.released} seen` : `${f.entries.length} entries`);

/**
 * A franchise opened: every entry in release order, dealt out as cards in a sheet (like a Library
 * stack), each with its ✓. Ticks redraw the sheet in place.
 */
let sheet = null;
function openFranchise(f, onChange) {
  sheet?.remove();
  const close = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', title: 'Close' }, icon('close'));
  const dlg = h('dialog', { class: 'series-sheet browse-sheet', 'aria-label': `${f.title}: ${f.entries.length} entries` });
  const draw = (x) => {
    const again = async () => { await onChange(); const fresh = latest.get(x.id); if (fresh && dlg.open) draw(fresh); };
    fill(dlg,
      h('div', { class: 'series-head' },
        h('div', {}, h('h2', {}, x.title), h('p', { class: 'sub' }, `${progressText(x)} · numbered in release order`)),
        h('div', { class: 'series-head-tools' }, markAllButton(x, again, 'btn small'), close)),
      h('div', { class: 'cards series-cards', style: { '--rows': '4' } }, x.entries.map((e, i) => {
        const c = entryCard(e, x, again);
        c.style.setProperty('--i', String(i));
        c.append(h('span', { class: 'order-badge num', 'aria-label': `${i + 1} in order` }, String(i + 1)));
        return c;
      })));
  };
  draw(f);
  close.addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => setTimeout(() => { dlg.remove(); if (sheet === dlg) sheet = null; }, 400));
  sheet = dlg;
  document.body.append(dlg);
  dlg.showModal();
}

/** Cards view: a show alone is its card; a franchise is one stacked card that opens its sheet. */
function franchiseCard(f, onChange) {
  if (f.entries.length === 1) return entryCard(f.entries[0], f, onChange);
  const head = f.entries.find((e) => e.image) || f.entries[0];
  const others = f.entries.filter((e) => e !== head && e.image).slice(0, 3);
  const allSeen = f.released > 0 && f.watched === f.released;
  const state = allSeen ? h('span', { class: 'pill state-completed num' }, 'Seen all')
    : f.watched ? h('span', { class: 'pill state-watching num' }, `${f.watched}/${f.released} seen`) : null;
  const count = h('span', { class: 'pill dark stack-count num', role: 'img', 'aria-label': `${f.entries.length} in this franchise`, title: `${f.entries.length} in this franchise: open it to see them all` }, icon('stack'), String(f.entries.length));
  const el = showCard({
    show: { malId: head.malId, title: f.title, image: head.image }, open: () => openFranchise(f, onChange), title: f.title, lines: 2,
    cls: `browse-card is-stack ${allSeen ? 'is-watched' : ''}`,
    badges: [h('div', { class: 'badge-row' }, count, state), head.onCrunchyroll || f.entries.some((e) => e.onCrunchyroll) ? h('span', { class: 'pill dark browse-cr', title: 'On Crunchyroll' }, 'CR') : null],
    progress: f.released ? f.watched / f.released : 0,
    meta: [years(f), `${f.entries.length} entries`]
  });
  el.querySelectorAll('img').forEach((i) => { i.referrerPolicy = 'no-referrer'; });
  // The other entries' posters behind it, fanned on hover like a Library stack; each one opens its entry.
  el.prepend(
    h('div', { class: 'stack-deck', 'aria-hidden': 'true' }, others.map((y, i) => {
      const b = h('button', { type: 'button', tabindex: '-1', class: 'stack-card', title: y.title, style: { '--k': String(i + 1) } },
        h('img', { src: y.image, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' }), h('span', { class: 'stack-card-label' }, y.title));
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openAnime({ malId: y.malId, title: y.title, image: y.image }); });
      return b;
    }).reverse()),
    h('div', { class: 'stack-face', 'aria-hidden': 'true' }));
  el.addEventListener('pointerenter', () => {
    const r = el.getBoundingClientRect();
    const n = others.length || 1;
    const right = document.documentElement.clientWidth - 8 - r.right;
    const left = r.left - 8;
    const side = right >= r.width * 0.45 * n || right >= left ? 'right' : 'left';
    const room = side === 'right' ? right : left;
    el.dataset.fan = side;
    el.style.setProperty('--fan-open', `${Math.round(Math.max(0.16, Math.min(0.45, (room - r.width * 0.2) / (r.width * n))) * 100)}%`);
  });
  el.addEventListener('pointerleave', () => { delete el.dataset.folded; });
  return el;
}

/** List view: one line per franchise, a chip per entry. */
function franchiseLine(f, onChange) {
  const head = f.entries.find((e) => e.image) || f.entries[0];
  const single = f.entries.length === 1;
  const open = () => (single ? openAnime({ malId: head.malId, title: head.title, image: head.image }) : openFranchise(f, onChange));
  const thumb = h('button', { type: 'button', class: 'browse-line-thumb', 'aria-label': `Open ${f.title}`, onclick: open },
    head.image ? h('img', { src: head.image, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' }) : null);
  const chips = single ? null : h('div', { class: 'browse-chips' }, f.entries.map((e) => {
    const label = partTitle(e, f.title);
    return h('button', {
      type: 'button', class: `browse-chip is-${e.status === 'NOT_YET_RELEASED' ? 'soon' : e.state}`,
      title: `${e.title} · ${[e.year, FORMAT_LABEL[e.format] || e.format, e.episodes ? `${e.episodes} eps` : null].filter(Boolean).join(' · ')}${e.state === 'watched' ? ' · seen' : ''}`,
      onclick: () => openAnime({ malId: e.malId, title: e.title, image: e.image })
    }, e.state === 'watched' ? icon('check') : null, h('span', { class: 'one-line' }, label.length > 34 ? `${label.slice(0, 32)}…` : label));
  }));
  // One show: its own ✓ (Seen it). A franchise: Mark all seen.
  const e0 = f.entries[0];
  let action = null;
  if (single && e0.status !== 'NOT_YET_RELEASED') {
    if (e0.state === 'watched') action = h('span', { class: 'pill state-completed' }, 'Seen');
    else {
      action = h('button', { type: 'button', class: 'btn small ghost' }, 'Seen it');
      action.addEventListener('click', async () => {
        action.disabled = true;
        try {
          const r = await api.watchedElsewhere(e0.malId); bus.emit('library-changed'); await onChange();
          toast(`Marked ${e0.title} as seen`, { label: 'Undo', onClick: async () => { try { await api.unmark(e0.malId, r.episodes || [], r.addedToLibrary); bus.emit('library-changed'); await onChange(); } catch (err) { toast(err.message); } } });
        } catch (err) { action.disabled = false; toast(err.message); }
      });
    }
  } else if (!single) action = markAllButton(f, onChange);
  const meta = single ? [e0.year, FORMAT_LABEL[e0.format] || e0.format, e0.episodes && e0.format !== 'MOVIE' ? `${e0.episodes} eps` : null, e0.state === 'partial' && e0.episodes ? `${e0.watchedEpisodes}/${e0.episodes} watched` : null]
    : [years(f), progressText(f)];
  return h('article', { class: `browse-line is-${single ? e0.state : f.watched ? (f.watched === f.released ? 'watched' : 'partial') : 'none'}` },
    thumb,
    h('div', { class: 'browse-line-main' },
      h('button', { type: 'button', class: 'browse-line-title link-btn', onclick: open }, f.title),
      h('p', { class: 'muted num browse-line-meta' }, meta.filter(Boolean).join(' · '), f.entries.some((e) => e.onCrunchyroll) ? h('span', { class: 'pill dark browse-cr-inline' }, 'CR') : null),
      !single && f.released ? h('div', { class: 'browse-line-bar', style: { '--p': String(f.watched / f.released) } }) : null,
      chips),
    action ? h('div', { class: 'browse-line-action' }, action) : null);
}

export async function render(view) {
  const s = readState();
  const search = h('input', { type: 'search', class: 'search', placeholder: 'Search every anime…', 'aria-label': 'Search every anime', value: s.q, autocomplete: 'off' });
  const letters = h('nav', { class: 'browse-letters', 'aria-label': 'First letter' });
  const showChips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Show' });
  const crBtn = h('button', { type: 'button', class: 'chip-toggle', 'aria-pressed': String(s.cr), title: 'Only series with something on Crunchyroll' }, 'On Crunchyroll');
  const spBtn = h('button', { type: 'button', class: 'chip-toggle', 'aria-pressed': String(s.specials), title: 'Specials, recaps and shorts too' }, 'Specials');
  const sort = h('select', { class: 'select', 'aria-label': 'Sort' }, SORTS.map(([k, label]) => h('option', { value: k, selected: s.sort === k }, label)));
  const count = h('span', { class: 'sub num' });
  let mode = (() => { try { return localStorage.getItem('browse:view') || 'cards'; } catch { return 'cards'; } })();
  const list = h('div');
  const paintMode = () => {
    list.className = mode === 'list' ? 'browse-lines' : 'cards browse-grid';
    list.style.setProperty('--rows', '4');
  };
  paintMode();
  const modeChips = h('div', { class: 'chips browse-mode', role: 'group', 'aria-label': 'View' }, [['cards', 'Cards'], ['list', 'List']].map(([k, label]) => {
    const b = h('button', { type: 'button', class: 'chip-toggle', 'aria-pressed': String(mode === k) }, label);
    b.addEventListener('click', () => {
      mode = k; try { localStorage.setItem('browse:view', k); } catch {}
      for (const x of b.parentElement.children) x.setAttribute('aria-pressed', String(x === b));
      paintMode(); load(true);
    });
    return b;
  }));
  const item = (f) => { latest.set(f.id, f); return mode === 'list' ? franchiseLine(f, refresh) : franchiseCard(f, refresh); };
  const more = h('div', { class: 'browse-more', 'aria-hidden': 'true' });
  const note = h('p', { class: 'muted browse-note' });

  let seq = 0; let offset = 0; let total = 0; let loading = false;
  async function load(reset) {
    const my = reset ? ++seq : seq;
    if (loading && !reset) return;
    loading = true;
    if (reset) { offset = 0; if (!list.childElementCount) fill(list, h('div', { class: 'skeleton' })); }
    try {
      const page = await api.browse({ ...s, letter: s.q ? null : s.letter, offset, limit: PAGE });
      if (my !== seq) return;
      total = page.total;
      if (reset) list.replaceChildren();
      list.append(...page.franchises.map(item));
      offset += page.franchises.length;
      count.textContent = `${total.toLocaleString()} series${s.q ? ` matching “${s.q}”` : ` under ${s.letter}`}`;
      paintLetters(page.letters);
      if (!total) fill(list, h('div', { class: 'empty' }, h('b', {}, 'Nothing here'), h('span', {}, s.q ? `No anime matches “${s.q}” with these filters.` : 'No series under this letter with these filters.')));
      if (page.catalog?.lastUpdate) note.textContent = `Every anime from the anime-offline-database (manami-project, ODbL), updated ${page.catalog.lastUpdate}, and AniList for newer shows.`;
      // AniList is filling in English titles for this page: show them once they're in.
      if (page.pending && reset) setTimeout(() => { if (my === seq && list.isConnected) refresh(); }, 3500);
      if (!page.shows) fill(list, h('div', { class: 'empty' }, h('b', {}, 'The catalog is still loading'), h('span', {}, 'It loads in the background a few seconds after the app starts. Try again in a minute.')));
    } catch (err) { if (my === seq) fill(list, h('div', { class: 'empty' }, `Couldn't load: ${err.message}`)); }
    finally { if (my === seq) loading = false; }
  }
  // After a tick: reload what is on screen (same rows, fresh states) without losing the scroll.
  async function refresh() {
    const keep = offset;
    try {
      const page = await api.browse({ ...s, letter: s.q ? null : s.letter, offset: 0, limit: Math.max(PAGE, keep) });
      list.replaceChildren(...page.franchises.map(item));
      offset = page.franchises.length; total = page.total;
      paintLetters(page.letters);
    } catch {}
  }
  function paintLetters(counts) {
    fill(letters, LETTERS.map((L) => {
      const n = counts[L] || 0;
      const b = h('button', { type: 'button', class: 'browse-letter', 'aria-pressed': String(!s.q && s.letter === L), disabled: !n, title: `${n} series` }, L === '#' ? '0–9' : L);
      b.addEventListener('click', () => { s.letter = L; s.q = ''; search.value = ''; writeState(s); load(true); window.scrollTo({ top: 0 }); });
      return b;
    }));
  }
  fill(showChips, SHOWS.map(([k, label]) => {
    const b = h('button', { type: 'button', class: 'chip-toggle', 'aria-pressed': String(s.show === k) }, label);
    b.addEventListener('click', () => { s.show = k; for (const x of showChips.children) x.setAttribute('aria-pressed', String(x === b)); writeState(s); load(true); });
    return b;
  }));
  crBtn.addEventListener('click', () => { s.cr = !s.cr; crBtn.setAttribute('aria-pressed', String(s.cr)); writeState(s); load(true); });
  spBtn.addEventListener('click', () => { s.specials = !s.specials; spBtn.setAttribute('aria-pressed', String(s.specials)); writeState(s); load(true); });
  sort.addEventListener('change', () => { s.sort = sort.value; writeState(s); load(true); });
  let timer = null;
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { s.q = search.value.trim().length >= 2 ? search.value.trim() : ''; writeState(s); load(true); }, 90);
  });
  // The next page when the end of the list comes into view.
  new IntersectionObserver((seen) => { if (seen.some((x) => x.isIntersecting) && offset < total && !loading) load(false); }, { rootMargin: '800px' }).observe(more);

  view.replaceChildren(h('section', { class: 'section browse' },
    h('div', { class: 'section-head' }, h('h2', {}, 'Browse'), count, h('div', { class: 'push-end library-tools' }, search, modeChips, sort)),
    h('div', { class: 'toolbar' }, showChips, h('div', { class: 'chips' }, crBtn, spBtn)),
    letters,
    list, more, note));
  writeState(s);
  await load(true);
}
