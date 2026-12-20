/** Types for the parts of web/js/sections.js that the tests exercise. */

export function reconcileSectionOrder(
  saved: readonly string[] | null | undefined,
  defaultOrder: readonly string[],
  retiredDefaults?: readonly (readonly string[])[],
): string[];

/**
 * What to say, once, above a total osu! would not have calculated the same way. Empty when
 * the profile is scoring officially.
 */
export function countingNoteText(counting: {
  countUnresolved?: boolean;
  includeUnrankedMods?: boolean;
  preferStrippedPp?: boolean;
  extraMapStatuses?: readonly number[];
  ppSource?: string | null;
} | null | undefined): string;

/** A rosu-pp rework (#66) by the month it went live, in the page's language. */
export function reworkName(version: string): string;

/** A section's show-more control, accounting for attempts collapsed into Recent Plays rows. */
export function showMore(
  section: string,
  returned: number,
  requested: number,
  total: number,
  all?: boolean,
  represented?: number,
): string;

/** How Settings asks score rows to look, as `playRow` options. */
export interface RowLooks {
  starRating: boolean;
  starBadge: boolean;
  judgements: boolean;
  background: boolean;
  thumbnail: boolean;
}
export function rowLooks(config: Record<string, unknown> | null | undefined): RowLooks;

/** A row background's dim (percent) and blur (pixels), from config.json (issue #45). */
export const DEFAULT_COVER_DIM: number;
export const MAX_COVER_BLUR: number;
export function coverLook(config: Record<string, unknown> | null | undefined): { dim: number; blur: number };
export function applyCoverLook(look: { dim: number; blur: number }, root?: HTMLElement): void;

/** One score row, as osu-web's `.play-detail`. */
export function playRow(
  play: Record<string, unknown>,
  options?: { showWeight?: boolean; actions?: boolean; reorderable?: boolean; playcount?: string | null } & Partial<RowLooks>,
): string;
