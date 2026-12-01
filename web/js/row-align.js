/**
 * Settings -> Show judgements and combo on scores, on a wide page: every row of a list gives its
 * judgements the width of the widest in that list, so the mods before them end in the same place
 * on every row however many objects a beatmap has. Measured rather than guessed, since a long map's
 * counts run to five digits and mania has six judgements to osu!'s four. Each list is measured on
 * its own, so one marathon in Recent Plays does not push Best Performance's mods along.
 *
 * Rows are drawn by many parts of the page, so this watches for them rather than being called by
 * each one, and measures again once a font has loaded, since that changes every width.
 */

/** The list a row belongs to: its parent, or past the box Select wraps it in on the scores page. */
function listOf(hits) {
  const row = hits.closest('.play-detail');
  const parent = row?.parentElement;
  return parent?.classList.contains('score-list__pick') ? parent.parentElement : parent;
}

/** Give every list's judgements one width: its widest. */
export function alignJudgements(root = document) {
  const lists = new Map();
  for (const hits of root.querySelectorAll('.play-detail__hits')) {
    const list = listOf(hits);
    if (!list) continue;
    if (!lists.has(list)) lists.set(list, []);
    lists.get(list).push(hits);
  }
  // Every width read before any is written, so the page is laid out once, not once per row.
  for (const list of lists.keys()) list.style.removeProperty('--hits-width');
  const widest = new Map();
  for (const [list, cells] of lists) {
    widest.set(list, Math.max(0, ...cells.map((cell) => cell.getBoundingClientRect().width)));
  }
  for (const [list, width] of widest) {
    if (width > 0) list.style.setProperty('--hits-width', `${Math.ceil(width)}px`);
  }
}

let scheduled = false;

function schedule() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    alignJudgements();
  });
}

const addsRows = (record) =>
  [...record.addedNodes].some(
    (node) => node.nodeType === 1 && (node.matches('.play-detail__hits') || node.querySelector('.play-detail__hits')),
  );

/**
 * Keep every list aligned from now on: as rows are drawn, as fonts arrive, and as the window crosses
 * into the wide layout, where the judgements have a box of their own.
 */
export function watchJudgements() {
  new MutationObserver((records) => {
    if (records.some(addsRows)) schedule();
  }).observe(document.body, { childList: true, subtree: true });
  document.fonts?.addEventListener?.('loadingdone', schedule);
  window.addEventListener('resize', schedule);
  schedule();
}
