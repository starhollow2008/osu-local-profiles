/** Types for the parts of web/js/format.js that the tests exercise. */

export function audioTime(seconds: number, duration: number): string;
export const MAX_PP_DECIMALS: number;
export function setPpDecimals(n: unknown): void;
export function fmtPp(n: number | null | undefined): string;

export function fmtPpChange(n: number | null | undefined): string;
export function escapeHtml(s: unknown): string;
export function localDateTimeInput(ms: number): string;
