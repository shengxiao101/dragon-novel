type Chapter = {volume: string; volumeTitle: string; number: number};
type Volume = {id: string; title: string; chapterCount: number};
type ChapterSummary = {volume: string; number: number; characters: number};
export type ReadingSession = {chapters: Chapter[]; start: number; text: string};

export function makeReadingSession(volumes: Volume[], index: ChapterSummary[], volume: string, number: number, text: string): ReadingSession {
  const byVolume = new Map(volumes.map(item => [item.id, {limit: item.chapterCount, numbers: new Set<number>()}]));
  for (const chapter of index) {
    const group = byVolume.get(chapter.volume);
    if (group && chapter.characters > 0 && chapter.number >= 1 && chapter.number <= group.limit) group.numbers.add(chapter.number);
  }
  const chapters = volumes.flatMap(item => {
    const numbers = byVolume.get(item.id)!.numbers;
    if (item.id === volume) numbers.add(number);
    return [...numbers].sort((a, b) => a - b).map(number => ({volume: item.id, volumeTitle: item.title, number}));
  });
  return {chapters, start: chapters.findIndex(chapter => chapter.volume === volume && chapter.number === number), text};
}

