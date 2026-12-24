export function offlinePage(page: {
  lang: string;
  title: string;
  text: string;
  look: { page: string; card: string; text: string; font: string };
  tabs: string;
}): string;
export function keepOfflinePage(): Promise<void>;
