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
    badges: [status ? h('div', { class: 'badge-end' }, status) : null, e.onCrunchyroll ? h('span', { class: 'pill dark browse-cr', title: 'On Crunchyroll' }, 'CR') : null, tick],
    meta: [e.year, FORMAT_LABEL[e.format] || e.format, e.episodes && e.format !== 'MOVIE' ? `${e.episodes} ep${e.episodes === 1 ? '' : 's'}` : null]
  });
  // Covers come straight from MyAnimeList's and AniList's servers: don't tell them which page asked.
  const img = card.querySelector('img');
  if (img) img.referrerPolicy = 'no-referrer';
  return card;
}

function franchiseRow(f, onChange) {
  const left = f.entries.filter((e) => e.status !== 'NOT_YET_RELEASED' && e.state !== 'watched');
  const track = h('div', { class: 'browse-track', tabindex: '0', 'aria-label': f.title }, f.entries.map((e) => entryCard(e, f, onChange)));
  const all = left.length > 1 ? h('button', { type: 'button', class: 'btn small ghost' }, `Mark all ${left.length} seen`) : null;
  all?.addEventListener('click', async () => {
    all.disabled = true; all.textContent = 'Marking…';
    try {
      const r = await api.watchedElsewhereBatch(left.map((e) => e.malId));
      bus.emit('library-changed');
      onChange();
      toast(`Marked ${r.done.length} of ${f.title} as seen${r.skipped.length ? ` (${r.skipped.length} skipped)` : ''}`, { label: 'Undo', onClick: async () => {
        try { for (const d of r.done) await api.unmark(d.malId, d.episodes || [], d.addedToLibrary); bus.emit('library-changed'); onChange(); } catch (err) { toast(err.message); }
      } });
    } catch (err) { all.disabled = false; all.textContent = `Mark all ${left.length} seen`; toast(err.message); }
  });
  // A show on its own is just its card; a franchise is a framed block with its name and progress.
  if (f.entries.length === 1) return h('section', { class: 'browse-row is-single', 'aria-label': f.title }, track);
  const sub = f.watched ? `${f.watched} of ${f.released} seen` : `${f.entries.length} entries`;
  return h('section', { class: 'browse-row' },
    h('div', { class: 'browse-row-head' }, h('h2', { class: 'browse-row-title clamp-2', title: f.title }, f.title), h('span', { class: 'sub num' }, sub), all),
    track);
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
  const list = h('div', { class: 'browse-list' });
  const more = h('div', { class: 'browse-more', 'aria-hidden': 'true' });
  const note = h('p', { class: 'muted browse-note' });

  let seq = 0; let offset = 0; let total = 0; let loading = false;
  async function load(reset) {
    const my = reset ? ++seq : seq;
    if (loading && !reset) return;
    loading = true;
    if (reset) { offset = 0; fill(list, h('div', { class: 'skeleton' })); }
    try {
      const page = await api.browse({ ...s, letter: s.q ? null : s.letter, offset, limit: PAGE });
      if (my !== seq) return;
      total = page.total;
      if (reset) list.replaceChildren();
      list.append(...page.franchises.map((f) => franchiseRow(f, refresh)));
      offset += page.franchises.length;
      count.textContent = `${total.toLocaleString()} series${s.q ? ` matching “${s.q}”` : ` under ${s.letter}`}`;
      paintLetters(page.letters);
      if (!total) fill(list, h('div', { class: 'empty' }, h('b', {}, 'Nothing here'), h('span', {}, s.q ? `No anime matches “${s.q}” with these filters.` : 'No series under this letter with these filters.')));
      if (page.catalog?.lastUpdate) note.textContent = `Every anime from the anime-offline-database (manami-project, ODbL), updated ${page.catalog.lastUpdate}, and AniList for newer shows.`;
      if (!page.shows) fill(list, h('div', { class: 'empty' }, h('b', {}, 'The catalog is still loading'), h('span', {}, 'It loads in the background a few seconds after the app starts. Try again in a minute.')));
    } catch (err) { if (my === seq) fill(list, h('div', { class: 'empty' }, `Couldn't load: ${err.message}`)); }
    finally { if (my === seq) loading = false; }
  }
  // After a tick: reload what is on screen (same rows, fresh states) without losing the scroll.
  async function refresh() {
    const keep = offset;
    try {
      const page = await api.browse({ ...s, letter: s.q ? null : s.letter, offset: 0, limit: Math.max(PAGE, keep) });
      list.replaceChildren(...page.franchises.map((f) => franchiseRow(f, refresh)));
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
    timer = setTimeout(() => { s.q = search.value.trim().length >= 2 ? search.value.trim() : ''; writeState(s); load(true); }, 250);
  });
  // The next page when the end of the list comes into view.
  new IntersectionObserver((seen) => { if (seen.some((x) => x.isIntersecting) && offset < total && !loading) load(false); }, { rootMargin: '800px' }).observe(more);

  view.replaceChildren(h('section', { class: 'section browse' },
    h('div', { class: 'section-head' }, h('h2', {}, 'Browse'), count, h('div', { class: 'push-end library-tools' }, search, sort)),
    h('div', { class: 'toolbar' }, showChips, h('div', { class: 'chips' }, crBtn, spBtn)),
    letters,
    list, more, note));
  writeState(s);
  await load(true);
}
