// Anime detail drawer: a modal <dialog> with a fixed top bar and a scrolling body.
import { api } from './api.js';
import { h, fill, icon, media, toast, statusPill, relTime, FORMAT_LABEL } from './ui.js';
import { runRelay } from './anilist-relay.js';
import { bus } from './bus.js';
import { rememberPlay } from './playcheck.js';
import { showCard } from './components.js';

const dialog = () => document.getElementById('drawer');

dialog().addEventListener('click', (e) => {
  // A click on the backdrop lands on the dialog element itself.
  if (e.target === dialog()) dialog().close();
});

let drawerTitle = null; // the tab title the panel last set

export function closeDrawer() {
  if (dialog().open) dialog().close();
}

const cleanEpisodeTitle = (title) => String(title || '').replace(/^Episode\s+\d+\s*[:\-–]\s*/i, '') || title;

export async function openAnime(partial) {
  let item = partial;
  if (!item.synopsis || !item.genres || item.inLibrary === undefined) {
    try {
      const full = await api.anime(item.malId);
      item = {
        ...full, ...partial,
        title: partial.title || full.titleEnglish || full.title,
        image: partial.image || full.imageUrl,
        synopsis: full.synopsis, genres: full.genres, status: full.status, format: full.format,
        averageScore: full.averageScore, nextAiringAt: full.nextAiringAt, nextAiringEpisode: full.nextAiringEpisode,
        inLibrary: full.inLibrary, totalEpisodes: full.totalEpisodes, listStatus: full.listStatus, rating: full.rating, episodeMinutes: full.episodeMinutes, watchedCount: full.watchedCount, airedEpisodes: full.airedEpisodes,
        releaseDate: full.releaseDate
      };
    } catch {}
  }

  const epContainer = h('div', { class: 'ep-grid' }, h('div', { class: 'skeleton' }));
  const summary = h('span', { class: 'sub num' });
  // AniList descriptions sometimes carry runs of blank lines; with white-space: pre-line they became a
  // gap and a lone "…" in the four clamped lines. One blank line between paragraphs is enough.
  const synopsisText = String(item.synopsis || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const synopsis = synopsisText ? h('p', { class: 'synopsis', 'data-expanded': 'false' }, synopsisText) : null;
  const more = synopsis ? h('button', { type: 'button', class: 'link-btn', 'aria-expanded': 'false' }, 'Show more') : null;
  if (more) {
    more.addEventListener('click', () => {
      const open = synopsis.dataset.expanded !== 'true';
      synopsis.dataset.expanded = String(open);
      more.setAttribute('aria-expanded', String(open));
      more.textContent = open ? 'Show less' : 'Show more';
    });
  }
  // Not out yet: no "I watched this", and the episode list explains why it's empty.
  const unreleased = item.status === 'NOT_YET_RELEASED';
  const premiereText = () => {
    const d = item.releaseDate && new Date(item.releaseDate);
    return d && !Number.isNaN(d.getTime()) && d > new Date()
      ? `Hasn’t aired yet: premieres ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}`
      : 'Hasn’t aired yet: no premiere date announced';
  };
  const airsAt = item.nextAiringAt ? item.nextAiringAt * (item.nextAiringAt < 1e12 ? 1000 : 1) : null;

  const refreshBtn = h('button', { type: 'button', class: 'btn small ghost' }, 'Refresh episodes');
  refreshBtn.addEventListener('click', async () => {
    refreshBtn.disabled = true;
    try {
      const before = epContainer.querySelectorAll('.ep-tile').length;
      await api.syncAnime(item.malId); await load();
      const after = epContainer.querySelectorAll('.ep-tile').length;
      toast(unreleased ? 'Nothing to fetch: it hasn’t aired yet' : after > before ? `Found ${after - before} new episode${after - before === 1 ? '' : 's'}` : `Up to date: ${after} episode${after === 1 ? '' : 's'}`);
    } catch (err) { toast(err.message); }
    refreshBtn.disabled = false;
  });
  const removeBtn = h('button', { type: 'button', class: 'btn small ghost btn-danger-quiet' }, 'Remove from library');
  removeBtn.addEventListener('click', async () => {
    // No confirm dialog: remove right away and offer Undo, which puts back the rating and list state too.
    removeBtn.disabled = true;
    try {
      const r = await api.remove(item.malId);
      bus.emit('library-changed');
      closeDrawer();
      toast(`Removed ${item.title}`, { label: 'Undo', onClick: async () => {
        try { await api.restore(r.removed); bus.emit('library-changed'); toast(`${item.title} is back`); } catch (err) { toast(err.message); }
      } });
    } catch (err) { removeBtn.disabled = false; toast(err.message); }
  });

  // External links + franchise (prequels, sequels, side stories), filled in once details load.
  // Upkeep lives in one quiet row at the end: outside links, then refresh and remove (never in the way of Play).
  const upkeep = () => (item.inLibrary === false ? [] : [refreshBtn, removeBtn]);
  const linksRow = h('div', { class: 'hero-actions upkeep-row' },
    h('a', { class: 'btn small ghost', href: `https://myanimelist.net/anime/${item.malId}`, target: '_blank', rel: 'noopener' }, 'MyAnimeList'), ...upkeep());
  const relatedSection = h('section', { class: 'section', hidden: true });
  const similarSection = h('section', { class: 'section', hidden: true });
  // Where this entry sits in its series (S1 -> a special -> S2), and what to watch after it.
  const orderStrip = h('nav', { class: 'watch-order', 'aria-label': 'Watch order', hidden: true });
  const orderNext = h('div', { class: 'order-next', hidden: true });
  const watchRow = h('div', { class: 'hero-actions watch-row' });
  // "Play next" sits above everything once the episode list tells us which episode and where.
  const playRow = h('div', { class: 'hero-actions play-row' });
  let details = null;
  api.details(item.malId).then((d) => {
    details = d;
    renderOrder(d.watchOrder || []);
    renderPlay();
    offerSequel();
    // Episodes drawn before the show's Crunchyroll link was known: redraw so those tiles open it too.
    if (episodesLoaded && d.links?.crunchyroll && !d.links.crunchyrollIsSearch
      && epContainer.querySelector('.ep-tile:not(.ep-upcoming) .ep-row > span.name')) load().catch(() => {});
    // Shows known only as someone's sequel or recommendation lack full metadata; fetch it (through the
    // browser relay when AniList blocks the server) and reopen once it has arrived.
    if (d.partial && !partial._refetched) {
      api.anime(item.malId, true).catch(() => {})
        .then(() => runRelay())
        .then(() => { if (dialog().open && document.getElementById('drawer-title')?.textContent === item.title) openAnime({ ...partial, _refetched: true }); });
    }
    const ext = (label, href, extra = {}) => h('a', { class: 'btn', href, target: '_blank', rel: 'noopener', ...extra }, label);
    const services = d.watchOn.filter((l) => !/crunchyroll/i.test(l.site));
    const hasCrunchyroll = !d.links.crunchyrollIsSearch || d.watchOn.some((l) => /crunchyroll/i.test(l.site));
    const crUrl = !d.links.crunchyrollIsSearch ? d.links.crunchyroll : (d.watchOn.find((l) => /crunchyroll/i.test(l.site))?.url || d.links.crunchyroll);
    fill(watchRow,
      h('span', { class: 'watch-label' }, 'Where to watch'),
      d.links.notOnCrunchyroll ? h('span', { class: 'chip', title: 'Crunchyroll’s search found no match in your region' }, 'Not on Crunchyroll') : null,
      ext(hasCrunchyroll ? 'Crunchyroll' : 'Search Crunchyroll', crUrl, {
        class: `btn small ${hasCrunchyroll ? 'primary' : ''}`,
        title: d.links.notOnCrunchyroll ? 'Crunchyroll search found no match for this show' : d.links.crunchyrollSource === 'franchise' ? 'Series page shared with its other seasons' : null }),
      ...services.map((l) => ext(l.site, l.url, { class: 'btn small' })));
    fill(linksRow,
      ext('MyAnimeList', d.links.myAnimeList, { class: 'btn small ghost' }),
      d.links.aniList ? ext('AniList', d.links.aniList, { class: 'btn small ghost' }) : null,
      ...upkeep());
    if (d.similar?.length) {
      similarSection.hidden = false;
      fill(similarSection,
        h('div', { class: 'section-head' }, h('h2', {}, 'More like this'), h('span', { class: 'sub' }, 'AniList users who liked this also recommend')),
        h('div', { class: 'related' }, d.similar.map((r) => relatedCard({ ...r, relationType: null, startDate: r.year ? String(r.year) : null, label: r.averageScore ? `★ ${r.averageScore}` : 'Recommended' }))));
    }
    if (!d.relations.length) return;
    relatedSection.hidden = false;
    fill(relatedSection,
      h('div', { class: 'section-head' }, h('h2', {}, 'Seasons and related'), h('span', { class: 'sub' }, `${d.relations.length} in this franchise`,
        // How long the rest of the series takes: this season's remainder plus later seasons.
        d.seriesLeft ? ` · ${d.seriesLeft.minutes >= 90 ? `~${Math.round(d.seriesLeft.minutes / 60)} h` : `~${d.seriesLeft.minutes} min`} left to finish the series (${d.seriesLeft.episodes} episodes, ${d.seriesLeft.seasons} more season${d.seriesLeft.seasons === 1 ? '' : 's'})` : '')),
      h('div', { class: 'related' }, orderedRelations(d).map(relatedCard)));
  }).catch(() => {});

  function renderOrder(list) {
    const at = list.findIndex((x) => x.current);
    if (list.length < 2 || at < 0) return;
    const stateOf = (x) => (x.status === 'NOT_YET_RELEASED' ? 'Coming' : x.episodes && x.watched >= x.episodes ? 'Seen'
      : x.watched ? `${x.watched}/${x.episodes ?? '?'}` : null);
    const open = (x) => openAnime({ malId: x.malId, title: x.title, image: x.image });
    // Each step says only its own part of the name (Season 2, Winter Arc): a title that starts with the
    // first entry's name (two words or more, punctuation aside) drops it. The full title is the tooltip.
    const bare = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const base = String(list[0].title || '').split(/\s+/).map(bare).filter(Boolean);
    const part = (x, i) => {
      const w = String(x.title || '').split(/\s+/);
      const b = w.map(bare);
      let n = 0; let j = 0; // n: base words matched, j: title words used (pure punctuation skipped)
      while (j < w.length && n < base.length) { if (!b[j]) { j += 1; continue; } if (b[j] !== base[n]) break; n += 1; j += 1; }
      if (base.length < 2 || n < base.length) return x.title;
      const rest = w.slice(j).join(' ').replace(/^[\s:\-–—,.]+/, '');
      return rest || (i === 0 && ['TV', 'TV_SHORT', 'ONA'].includes(x.format) ? 'Season 1' : x.title);
    };
    orderStrip.hidden = false;
    fill(orderStrip,
      h('span', { class: 'watch-order-label' }, `Watch order · ${at + 1} of ${list.length}`),
      h('ol', {}, list.map((x, i) => {
        const st = stateOf(x);
        return h('li', {}, h(x.current ? 'span' : 'button', {
          type: x.current ? null : 'button', class: `watch-order-step ${st === 'Seen' ? 'is-seen' : ''} ${x.status === 'NOT_YET_RELEASED' ? 'is-soon' : ''}`,
          'aria-current': x.current ? 'step' : null, title: `${x.title} · ${[x.startDate?.slice(0, 4), FORMAT_LABEL[x.format] || x.format, x.episodes ? `${x.episodes} eps` : null].filter(Boolean).join(' · ')}`,
          onclick: x.current ? null : () => open(x)
        }, h('span', { class: 'watch-order-n num' }, st === 'Seen' ? icon('check') : String(i + 1)),
        h('span', { class: 'watch-order-text' }, h('span', { class: 'one-line' }, part(x, i)),
          h('span', { class: 'watch-order-meta' }, [FORMAT_LABEL[x.format] || x.format, x.episodes ? `${x.episodes} ep${x.episodes === 1 ? '' : 's'}` : null, st && st !== 'Seen' ? st : null].filter(Boolean).join(' · ')))));
      })));
    // The strip scrolls sideways: bring this entry's step into view (sideways only, never the panel).
    requestAnimationFrame(() => {
      const ol = orderStrip.querySelector('ol'); const cur = ol?.querySelector('[aria-current]')?.closest('li');
      if (ol && cur && ol.scrollWidth > ol.clientWidth) ol.scrollLeft = Math.max(0, cur.offsetLeft - ol.offsetLeft - ol.clientWidth / 2 + cur.offsetWidth / 2);
    });
    const next = list[at + 1];
    if (!next) return;
    orderNext.hidden = false;
    fill(orderNext, h('button', { type: 'button', class: 'order-next-btn', onclick: () => open(next) },
      next.image ? h('img', { src: next.image, alt: '', loading: 'lazy', decoding: 'async' }) : null,
      h('span', { class: 'order-next-text' },
        h('span', { class: 'sub' }, `Next in order · ${at + 2} of ${list.length}${next.status === 'NOT_YET_RELEASED' ? ' · not out yet' : ''}`),
        h('strong', {}, next.title),
        h('span', { class: 'sub' }, [next.startDate?.slice(0, 4), FORMAT_LABEL[next.format] || next.format, next.episodes ? `${next.episodes} ep${next.episodes === 1 ? '' : 's'}` : null].filter(Boolean).join(' · '))),
      icon('right')));
  }

  /** Seasons and related in watch order (entries off the main line keep their place after them), each numbered. */
  function orderedRelations(d) {
    const at = new Map((d.watchOrder || []).map((x, i) => [x.malId, i]));
    const me = at.get(item.malId);
    // AniList's own labels can contradict the order (an OVA called the previous season but set after
    // it), so entries on the line are named by where they sit relative to this one.
    const place = (n) => (n === me - 1 ? 'Previous' : n === me + 1 ? 'Next' : n < me ? 'Earlier' : 'Later');
    const kind = (r) => (['TV', 'TV_SHORT', 'ONA'].includes(r.format) ? 'season' : ((l) => (/^[A-Z]+$/.test(l) ? l : l.toLowerCase()))(FORMAT_LABEL[r.format] || r.format || ''));
    return d.relations.map((r, i) => {
      const n = at.get(r.malId);
      return { ...r, i, order: n == null ? null : n + 1, label: n == null || me == null ? r.label : `${place(n)} ${kind(r)}`.trim() };
    })
      .sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || a.i - b.i);
  }

  function relatedCard(r) {
    const label = (r.order ? `${r.order}. ` : '') + (r.label || { PREQUEL: 'Previous season', SEQUEL: 'Next season', PARENT: 'Main story', SIDE_STORY: 'Side story', SPIN_OFF: 'Spin-off', ALTERNATIVE: 'Alternative', SUMMARY: 'Recap', EARLIER: 'Earlier season', LATER: 'Later season' }[r.relationType] || r.relationType);
    const done = r.episodes && r.watched >= r.episodes;
    const progressText = r.watched ? (done ? '✓ Watched' : `${r.watched}/${r.episodes ?? '?'} watched`) : (r.inLibrary ? 'Not started' : 'Not in library');
    const open = () => openAnime({ malId: r.malId, title: r.title, image: r.image });
    // One-tap Add for a related season that isn't in the library yet (not for unreleased ones).
    let addBtn = null;
    if (!r.inLibrary && r.status !== 'NOT_YET_RELEASED') {
      addBtn = h('button', { type: 'button', class: 'btn small ghost related-add' }, 'Add');
      addBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        addBtn.disabled = true;
        try { await api.add({ malId: r.malId, title: r.title, totalEpisodes: r.episodes }); addBtn.textContent = 'Added'; bus.emit('library-changed'); toast(`Added ${r.title}`); }
        catch (err) { addBtn.disabled = false; toast(err.message); }
      });
    }
    // Side-by-side layout: the text parts sit in .related-info next to the poster.
    return showCard({ show: { malId: r.malId, title: r.title, image: r.image }, open, cls: `related-card ${done ? 'is-completed' : ''}`, wrap: 'related-info',
      pill: h('span', { class: 'pill' }, label),
      meta: [r.startDate?.slice(0, 4), FORMAT_LABEL[r.format] || r.format, r.episodes ? `${r.episodes} eps` : null],
      metaFirst: true, sub: progressText, subClass: done ? 'done-text' : '', actions: addBtn });
  }

  function notInLibraryActions() {
    const add = h('button', { type: 'button', class: 'btn primary' }, 'Add to library');
    add.addEventListener('click', async () => {
      add.disabled = true;
      try { await api.add({ malId: item.malId, title: item.title, totalEpisodes: item.totalEpisodes }); bus.emit('library-changed'); toast(`Added ${item.title}`); openAnime({ malId: item.malId, title: item.title, image: item.image }); }
      catch (err) { add.disabled = false; toast(err.message); }
    });
    if (unreleased) return [add, h('span', { class: 'muted' }, premiereText())];
    const watched = h('button', { type: 'button', class: 'btn', title: 'Watched it on another service' }, 'I watched this');
    watched.addEventListener('click', async () => {
      watched.disabled = true;
      try { const r = await api.watchedElsewhere(item.malId); bus.emit('library-changed'); toast(`Marked ${item.title} as watched (${r.aired} episodes)`); openAnime({ malId: item.malId, title: item.title, image: item.image }); }
      catch (err) { watched.disabled = false; toast(err.message); }
    });
    return [add, watched];
  }

  // Your rating (1-5, click the same star again to clear) and list state (active, on hold, dropped).
  function listControls() {
    const stars = h('div', { class: 'stars', role: 'group', 'aria-label': 'Your rating' });
    const drawStars = () => stars.replaceChildren(...[1, 2, 3, 4, 5].map((n) => {
      const b = h('button', { type: 'button', class: 'star', 'aria-pressed': String((item.rating || 0) >= n), 'aria-label': `${n} star${n > 1 ? 's' : ''}`, title: n === item.rating ? 'Clear rating' : `Rate ${n}/5` }, '★');
      b.addEventListener('click', async () => {
        const next = item.rating === n ? null : n;
        try { await api.setRating(item.malId, next); item.rating = next; drawStars(); bus.emit('library-changed'); toast(next ? `Rated ${next}/5` : 'Rating cleared'); }
        catch (err) { toast(err.message); }
      });
      return b;
    }));
    drawStars();
    const statusBox = h('div', { class: 'hero-actions' });
    const LABEL = { on_hold: 'On hold', dropped: 'Dropped' };
    const drawStatus = () => {
      const set = async (status) => {
        try { await api.setListStatus(item.malId, status); item.listStatus = status; drawStatus(); bus.emit('library-changed'); toast(status ? `${LABEL[status]}: ${item.title}` : `${item.title} is active again`); }
        catch (err) { toast(err.message); }
      };
      const btn = (label, status, cls = 'btn small') => { const b = h('button', { type: 'button', class: cls }, label); b.addEventListener('click', () => set(status)); return b; };
      statusBox.replaceChildren(...[
        item.listStatus ? h('span', { class: `pill state-${item.listStatus.replace('_', '-')}` }, LABEL[item.listStatus]) : null,
        item.listStatus ? btn('Make active', null, 'btn small primary') : null,
        item.listStatus !== 'on_hold' ? btn('Put on hold', 'on_hold') : null,
        item.listStatus !== 'dropped' ? btn('Drop', 'dropped', 'btn small ghost') : null].filter(Boolean));
    };
    drawStatus();
    return h('div', { class: 'list-controls' }, h('span', { class: 'watch-label' }, 'Your rating'), stars, statusBox);
  }

  // "Mark all watched" for shows finished elsewhere; hidden once everything is ticked.
  const markAllBtn = h('button', { type: 'button', class: 'btn small ghost', hidden: true }, 'Mark all watched');
  markAllBtn.addEventListener('click', async () => {
    const last = Math.max(0, ...[...epContainer.querySelectorAll('.ep-tile')].map((t) => Number(t.dataset.episode) || 0));
    if (!last) return;
    markAllBtn.disabled = true;
    try {
      const r = await api.watchedThrough(item.malId, last); await load(); bus.emit('library-changed');
      toast(`All ${last} episodes marked watched`, undoMarks(r));
    }
    catch (err) { toast(err.message); }
    markAllBtn.disabled = false;
  });

  // Keys while this panel is open: P plays the next episode, W marks it watched (with Undo).
  dialog().onkeydown = async (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || /^(input|textarea|select)$/i.test(document.activeElement?.tagName || '')) return;
    const key = e.key.toLowerCase();
    if (key === 'p') { const a = playRow.querySelector('a'); if (a) { e.preventDefault(); a.click(); } return; }
    if (key === 'w' && nextEp && !nextEp.watched && item.inLibrary !== false) {
      e.preventDefault();
      const ep = nextEp.episodeNumber;
      try {
        const r = await api.toggleWatched(item.malId, ep, true); await load(); bus.emit('library-changed');
        toast(`E${ep} marked watched`, { label: 'Undo', onClick: async () => { try { await api.toggleWatched(item.malId, ep, false); await api.restoreListStatus(item.malId, r.previousListStatus); if (dialog().open) await load(); bus.emit('library-changed'); } catch (err) { toast(err.message); } } });
      } catch (err) { toast(err.message); }
    }
  };

  /** Undo for bulk ticks: unmark exactly the episodes that call changed, then redraw. */
  function undoMarks(r) {
    return { label: 'Undo', onClick: async () => {
      try { await api.unmark(item.malId, r.episodes || []); await api.restoreListStatus(item.malId, r.previousListStatus); if (dialog().open) await load(); bus.emit('library-changed'); } catch (err) { toast(err.message); }
    } };
  }

  /** "12 eps · ~4 h 48 min", or "~1 h 12 min left" once started. */
  function runtimeChip() {
    const eps = item.totalEpisodes || item.airedEpisodes;
    if (!eps || !item.episodeMinutes) return null;
    const fmt = (m) => (m < 60 ? `~${Math.round(m)} min` : `~${Math.floor(m / 60)} h${Math.round(m % 60) ? ` ${Math.round(m % 60)} min` : ''}`);
    const watched = item.watchedCount || 0;
    const left = Math.max(0, (item.airedEpisodes ?? eps) - watched);
    const text = watched && left ? `${fmt(left * item.episodeMinutes)} left` : `${eps} eps · ${fmt(eps * item.episodeMinutes)}`;
    return h('span', { class: 'chip num', title: `${item.episodeMinutes} min per episode` }, text);
  }

  const closeBtn = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close' }, icon('close'));
  closeBtn.addEventListener('click', closeDrawer);

  // The message bar may be living in this panel (see toast()); keep it before the panel redraws.
  const toastEl = document.getElementById('toast');
  if (toastEl && dialog().contains(toastEl)) document.body.append(toastEl);
  dialog().replaceChildren(
    h('div', { class: 'drawer-top' },
      h('span', { class: 'title one-line', id: 'drawer-title' }, item.title),
      closeBtn),
    h('div', { class: 'drawer-scroll' },
      h('div', { class: 'hero' },
        media({ src: item.image, alt: item.title, kind: 'poster' }),
        h('div', { class: 'hero-info' },
          h('h2', {}, item.title),
          h('div', { class: 'chips' },
            statusPill(item.status),
            item.format ? h('span', { class: 'chip' }, FORMAT_LABEL[item.format] || item.format) : null,
            item.averageScore ? h('span', { class: 'chip num' }, `★ ${item.averageScore}`) : null,
            runtimeChip(),
            ...(item.genres || []).slice(0, 6).map((g) => h('span', { class: 'chip' }, g))),
          airsAt ? h('p', { class: 'muted' }, `Episode ${item.nextAiringEpisode} ${airsAt > Date.now() ? 'airs' : 'aired'} ${relTime(airsAt)}`) : null,
          synopsis, more,
          playRow,
          watchRow,
          item.inLibrary === false ? null : listControls(),
          item.inLibrary === false ? h('div', { class: 'hero-actions' }, ...notInLibraryActions()) : null,
          linksRow)),
      orderStrip,
      // Episodes first: ticking them off is why you open a show; other seasons and lookalikes follow.
      item.inLibrary === false ? null : h('section', { class: 'section' },
        h('div', { class: 'section-head' }, h('h2', {}, 'Episodes'), summary,
          h('span', { class: 'sub pointer-only' }, 'Shift-click a check to mark everything up to it'),
          h('span', { class: 'sub touch-only' }, 'Hold a check to mark everything up to it'), markAllBtn),
        epContainer, orderNext),
      relatedSection,
      similarSection));

  // While a show is open its name leads the tab title (also when moving to a related season);
  // closing puts the page's title back.
  if (!dialog().open) {
    const pageTitle = document.title;
    // The close event arrives a moment after close(): restore the page title only if the panel's
    // title is still showing (navigation may already have set the new page's title).
    dialog().addEventListener('close', () => { if (document.title === drawerTitle) document.title = pageTitle; }, { once: true });
    dialog().showModal();
  }
  drawerTitle = `${item.title} · Tsuzuku`;
  document.title = drawerTitle;
  closeBtn.focus();
  // Show "Show more" only when the synopsis is actually clamped.
  if (synopsis) requestAnimationFrame(() => { if (synopsis.scrollHeight <= synopsis.clientHeight + 2) more.hidden = true; });

  function updateSummary() {
    // Count real episode tiles only (not the "airs Saturday" placeholder); say "aired" while it's airing.
    const all = epContainer.querySelectorAll('.ep-tile:not(.ep-upcoming)').length;
    const watched = epContainer.querySelectorAll('.ep-tile[data-watched="true"]').length;
    summary.textContent = `${watched} of ${all} ${item.status === 'RELEASING' ? 'aired ' : ''}watched`;
  }

  let allWatched = false;
  let episodesLoaded = false;

  /** Finished the season: the next thing to do is start the sequel, so say so where Play was. */
  function offerSequel() {
    if (!episodesLoaded || !allWatched || !details) return;
    const sequel = details.continueWith;
    if (!sequel || playRow.querySelector('.sequel-btn')) return;
    const started = sequel.watched > 0;
    const btn = h('button', { type: 'button', class: 'btn primary sequel-btn' }, started ? `Continue ${sequel.title}` : `Start ${sequel.title}`);
    btn.addEventListener('click', () => openAnime({ malId: sequel.malId, title: sequel.title, image: sequel.image }));
    playRow.append(btn);
  }

  // Responses can overlap (a check's reload and the details-triggered one): only the newest paints.
  let loadSeq = 0;
  let emptyRetries = 0;
  let plainTiles = false;
  async function load() {
    const mine = ++loadSeq;
    const data = await api.episodes(item.malId);
    if (mine !== loadSeq) return;
    const eps = data.seasons.flatMap((s) => s.episodes);
    const furthest = eps.reduce((m, e) => (e.watched && e.episodeNumber > m ? e.episodeNumber : m), 0);
    const next = eps.find((e) => e.episodeNumber === furthest + 1) || eps.find((e) => !e.watched);
    allWatched = eps.length > 0 && eps.every((e) => e.watched);
    episodesLoaded = true;
    markAllBtn.hidden = allWatched || eps.length === 0;

    // Long shows: watched episodes before the next one fold away behind a count, so the panel opens on what's next.
    // A finished show keeps only its last eight tiles out.
    const cut = next ? next.episodeNumber : (eps.length > 24 ? eps[eps.length - 8].episodeNumber : 0);
    const foldCount = eps.filter((e) => e.watched && e.episodeNumber < cut).length;
    const folded = foldCount > 8;
    // Episodes that haven't aired yet have no picture or title: rather than a wall of empty tiles,
    // the next one gets its air-time tile and the rest fold into one line.
    const now = Date.now();
    const notOut = (e) => !e.watched && !e.image && (
      (e.aired && new Date(e.aired).getTime() > now) ||
      (item.status === 'RELEASING' && item.nextAiringEpisode && e.episodeNumber >= item.nextAiringEpisode && !(e.episodeNumber === item.nextAiringEpisode && airsAt && airsAt <= now)));
    const future = eps.filter(notOut);
    const shown = eps.filter((e) => !notOut(e));
    plainTiles = shown.length > 0 && !shown.some((e) => e.image);
    epContainer.classList.toggle('ep-grid--plain', plainTiles);
    const tiles = shown.map((e) => { const t = tile(e); if (folded && e.watched && e.episodeNumber < cut) t.hidden = true; return t; });
    const unfold = folded ? h('button', { type: 'button', class: 'btn ghost unfold' }, next ? `Show ${foldCount} watched episodes` : `Show all ${eps.length} episodes`) : null;
    if (unfold) unfold.addEventListener('click', () => { tiles.forEach((t) => { t.hidden = false; }); unfold.remove(); });
    // Airing: a placeholder tile for the next episode with its air time.
    const airsLabel = airsAt ? `${new Date(airsAt).toLocaleString(undefined, { weekday: 'long', hour: 'numeric', minute: '2-digit' })} · ${airsAt > Date.now() ? 'in' : 'aired'} ${relTime(airsAt).replace(/^in /, '')}` : '';
    const nextAirTile = airsAt && item.nextAiringEpisode && !shown.some((e) => e.episodeNumber >= item.nextAiringEpisode)
      ? (plainTiles
        // No pictures anywhere: the next episode is a compact row like the rest.
        ? h('article', { class: 'card ep-tile ep-tile--plain ep-upcoming' },
          h('div', { class: 'ep-row' }, h('span', { class: 'ep-num num' }, `E${item.nextAiringEpisode}`), h('span', { class: 'name muted' }, airsLabel)))
        : h('article', { class: 'card ep-tile ep-upcoming' },
          h('div', { class: 'media ep-upcoming-media' }, h('span', { class: 'pill dark badge-start num' }, `E${item.nextAiringEpisode}`),
            h('span', { class: 'ep-upcoming-when' }, new Date(airsAt).toLocaleString(undefined, { weekday: 'long', hour: 'numeric', minute: '2-digit' }))),
          h('div', { class: 'ep-row' }, h('span', { class: 'name' }, `${airsAt > Date.now() ? 'Airs' : 'Aired'} ${relTime(airsAt)}`))))
      : null;
    // A show just added (or marked seen) gets its episodes a moment later: look again a few times
    // before suggesting a refresh.
    const waiting = !eps.length && !unreleased && emptyRetries < 5 && epContainer.isConnected;
    if (waiting) { emptyRetries += 1; setTimeout(() => { if (epContainer.isConnected) load(); }, 2000); }
    const emptyNote = h('div', { class: 'empty' }, unreleased ? `${premiereText()}. Episodes appear here once they air.` : waiting ? 'Loading episodes…' : 'No episodes yet. Try “Refresh episodes”.');
    const later = future.filter((e) => !(nextAirTile && e.episodeNumber === item.nextAiringEpisode));
    const laterNote = later.length
      ? h('p', { class: 'muted ep-later' }, later.length === 1 ? `E${later[0].episodeNumber} is not out yet.`
        : `${later.length} more episodes not out yet (E${later[0].episodeNumber}–E${later[later.length - 1].episodeNumber}).`)
      : null;
    // TMDB and Kitsu ask to be credited where their data is shown.
    const credit = data.credits?.length
      ? h('p', { class: 'muted ep-credit' }, 'Episode data from ', ...data.credits.flatMap((c, i) => [i ? ' and ' : null,
        h('a', { href: c.url, target: '_blank', rel: 'noopener' }, c.name)]).filter(Boolean),
        data.credits.some((c) => c.name === 'TMDB') ? '. This product uses the TMDB API but is not endorsed or certified by TMDB.' : '.')
      : null;
    fill(epContainer, unfold, shown.length ? tiles : (nextAirTile || laterNote ? null : emptyNote), nextAirTile, laterNote, credit);
    updateSummary();
    nextEp = next;
    renderPlay();
    offerSequel();
  }

  let nextEp = null;
  /** Play next: the exact episode when its URL is known, else the show's Crunchyroll page once details arrive. */
  function renderPlay() {
    if (!episodesLoaded) return;
    if (!nextEp) { fill(playRow); return; } // all watched: no Play (so P can't replay the last one)
    const nextName = !/^Episode \d+$/.test(nextEp.title || '') ? cleanEpisodeTitle(nextEp.title) : '';
    // Fallbacks: the show's Crunchyroll page, else the first service AniList lists (Netflix, HIDIVE, ...).
    const crSeries = details && !details.links.crunchyrollIsSearch ? { url: details.links.crunchyroll, site: 'Crunchyroll' } : null;
    const other = details?.watchOn?.[0] ? { url: details.watchOn[0].url, site: details.watchOn[0].site } : null;
    const fallback = crSeries || other;
    const url = nextEp.crunchyrollUrl || fallback?.url;
    fill(playRow, url
      ? h('a', { class: 'btn primary', href: url, target: '_blank', rel: 'noopener', onclick: () => { if (nextEp.crunchyrollUrl) rememberPlay(item, nextEp.episodeNumber); } }, icon('play'), ' ',
          nextEp.crunchyrollUrl ? `Play E${nextEp.episodeNumber}${nextName ? ` · ${nextName}` : ''}` : `Open on ${fallback.site} · next is E${nextEp.episodeNumber}`)
      : null);
  }

  function tile(ep) {
    const name = cleanEpisodeTitle(ep.title);
    const check = h('button', {
      type: 'button', class: 'check', 'aria-pressed': String(ep.watched),
      'aria-label': `Episode ${ep.episodeNumber} watched`,
      title: 'Toggle watched. Shift-click marks every episode up to this one.'
    }, icon('check'));
    const playPill = ep.crunchyrollUrl
      ? h('a', { class: 'play-overlay ep-play', href: ep.crunchyrollUrl, target: '_blank', rel: 'noopener', onclick: () => { if (!ep.watched) rememberPlay(item, ep.episodeNumber); }, 'aria-label': `Watch episode ${ep.episodeNumber} on Crunchyroll` }, icon('play'), h('span', {}, 'Play'))
      : null;
    // The whole tile opens the episode on Crunchyroll (its title link stretches over the tile; the
    // check sits above it). Without this episode's own link yet, it opens the show's Crunchyroll page.
    const showCr = details && !details.links.crunchyrollIsSearch ? details.links.crunchyroll : null;
    const tileUrl = ep.crunchyrollUrl || showCr;
    const nameEl = tileUrl
      ? h('a', { class: 'card-link name clamp-2', href: tileUrl, target: '_blank', rel: 'noopener',
          title: ep.crunchyrollUrl ? `${name} · play on Crunchyroll` : `${name} · this episode's own link isn't known yet, so this opens the show on Crunchyroll`,
          onclick: () => { if (ep.crunchyrollUrl && !ep.watched) rememberPlay(item, ep.episodeNumber); } }, name)
      : h('span', { class: 'name clamp-2', title: name }, name);
    // No pictures for any episode of this show (not on Crunchyroll, say): a compact row with the
    // number, not a grey box per episode.
    const el = plainTiles
      ? h('article', { class: `card ep-tile ep-tile--plain ${playPill ? 'has-play' : ''}`, 'data-watched': String(ep.watched), 'data-episode': String(ep.episodeNumber) },
          h('div', { class: 'ep-row' }, /^episode \d+$/i.test(name) ? null : h('span', { class: 'ep-num num' }, `E${ep.episodeNumber}`), nameEl, check))
      : h('article', { class: `card ep-tile ${playPill ? 'has-play' : ''}`, 'data-watched': String(ep.watched), 'data-episode': String(ep.episodeNumber) },
          media({ src: ep.image, alt: '', badges: [h('span', { class: 'pill dark badge-start num' }, `E${ep.episodeNumber}`), playPill] }),
          h('div', { class: 'ep-row' }, nameEl, check));
    // Touch: holding a check for half a second is the phone's Shift-click.
    // A time, not a flag: Android sends no click after a long press, and a flag left set would swallow the next tap.
    let heldAt = 0; let holdTimer = null;
    const stopHold = () => { clearTimeout(holdTimer); holdTimer = null; };
    check.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' || ep.watched) return;
      holdTimer = setTimeout(() => { holdTimer = null; heldAt = Date.now(); navigator.vibrate?.(15); check.dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true })); }, 500);
    });
    for (const t of ['pointerup', 'pointercancel', 'pointerleave']) check.addEventListener(t, stopHold);
    check.addEventListener('contextmenu', (e) => { if (holdTimer || Date.now() - heldAt < 800) e.preventDefault(); });
    check.addEventListener('click', async (e) => {
      // The tap that ends a hold already marked the run; don't toggle on top of it.
      if (!e.shiftKey && Date.now() - heldAt < 800) return;
      try {
        if (e.shiftKey && !ep.watched) {
          const r = await api.watchedThrough(item.malId, ep.episodeNumber);
          await load();
          if (r.episodes?.length > 1) toast(`${r.episodes.length} episodes marked watched, through E${ep.episodeNumber}`, undoMarks(r));
        } else {
          const r = await api.toggleWatched(item.malId, ep.episodeNumber, !ep.watched);
          ep.watched = r.watched;
          el.dataset.watched = String(ep.watched);
          check.setAttribute('aria-pressed', String(ep.watched));
          updateSummary();
        }
        bus.emit('library-changed');
      } catch (err) { toast(err.message); }
    });
    return el;
  }

  if (item.inLibrary !== false) load().catch((err) => { epContainer.replaceChildren(h('div', { class: 'empty' }, err.message)); });
}

