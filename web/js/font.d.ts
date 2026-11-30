/** Types for web/js/font.js. */

export type PageFont = 'nunito' | 'system' | 'torus' | 'custom';

export const FONTS: PageFont[];

export const CUSTOM_FAMILY: string;

export function customFaceCss(face: { url?: unknown; variable?: unknown } | null | undefined): string;

export function pageFont(): PageFont;

export function setPageFont(font: string): boolean;

export function fontInstalled(families?: string[]): boolean;

export function torusCheck(
  config: { font?: string; fontTorusChecked?: boolean } | null | undefined,
  installed?: () => boolean,
): { fontTorusChecked: true; font?: 'torus' } | null;

export function applyConfigFont(
  config: { font?: string; customFont?: string | null; customFontVariable?: boolean } | null | undefined,
): void;
