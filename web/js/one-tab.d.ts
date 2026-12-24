export function answerTo(
  openedAt: number,
  tab: {
    openedAt: number;
    hidden: boolean;
    lastSeen: number | null;
    path: string;
    historyLength: number;
    busy: boolean;
  },
): { front: boolean; closable: boolean } | null;
export function joinTabs(options?: { busy?: () => boolean }): void;
