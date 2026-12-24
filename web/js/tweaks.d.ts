/** Types for web/js/tweaks.js. */

export interface SavedTweaks {
  look: 'osu' | 'tangy';
  changed: string[];
}

export const TWEAKS: string[];
export function tweaksOn(saved: SavedTweaks | null | undefined): string[];
export function tweaksWith(saved: SavedTweaks | null | undefined, on: string[]): SavedTweaks;
export function applyTweaks(saved: SavedTweaks | null | undefined): void;
export function applyRememberedTweaks(): void;
