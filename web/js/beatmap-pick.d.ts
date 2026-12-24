export interface FoundBeatmap {
  md5: string;
  mode: number;
  title: string;
  titleOriginal?: string | null;
  beatmapsetId?: number | null;
  creator?: string | null;
  setTitle?: string | null;
  setTitleOriginal?: string | null;
  version?: string | null;
}
export function foundRows(found: FoundBeatmap[], open?: Set<string>): string;
export function nearEnd(list: { clientHeight: number; scrollTop: number; scrollHeight: number }): boolean;
