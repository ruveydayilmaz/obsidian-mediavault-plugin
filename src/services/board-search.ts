import { MediaType } from "../types/enums";
import type { MediaItem } from "../models/media";
import type { TMDBSearchResult } from "../types/tmdb";

const ALIASES: Record<string, string> = {
  lotr: "lord of the rings",
  potc: "pirates of the caribbean",
  hp: "harry potter",
  mi: "mission impossible",
  sw: "star wars",
  spiderman: "spider man",
  xmen: "x men",
};
const NUMBERS: Record<string, string> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  ii: "2",
  iii: "3",
  iv: "4",
  vi: "6",
  vii: "7",
  viii: "8",
  ix: "9",
  xi: "11",
  xii: "12",
};
const STOP = new Set(["a", "an", "the", "of", "and", "in", "to", "for"]);
const PUNCTUATION = new RegExp("[^\\p{L}\\p{N}]+", "gu");

export function normalizeBoardText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/&/g, " and ")
    .replace(PUNCTUATION, " ")
    .trim()
    .split(/\s+/)
    .map((word) => NUMBERS[word] ?? word)
    .join(" ");
}

export function expandBoardQuery(query: string): string {
  return query
    .trim()
    .replace(
      /\b(lotr|potc|hp|mi|sw|spiderman|xmen)\b/gi,
      (word) => ALIASES[word.toLowerCase()],
    );
}

// A bounded edit distance with adjacent transpositions for common typing slips.
function closeWord(query: string, word: string): boolean {
  const limit = query.length >= 7 ? 2 : query.length >= 4 ? 1 : 0;
  if (!limit || Math.abs(query.length - word.length) > limit) return false;
  let earlier: number[] = [];
  let previous = Array.from({ length: word.length + 1 }, (_, index) => index);
  for (let row = 1; row <= query.length; row++) {
    const current = [row];
    for (let col = 1; col <= word.length; col++) {
      current[col] = Math.min(
        current[col - 1] + 1,
        previous[col] + 1,
        previous[col - 1] + (query[row - 1] === word[col - 1] ? 0 : 1),
      );
      if (
        row > 1 &&
        col > 1 &&
        query[row - 1] === word[col - 2] &&
        query[row - 2] === word[col - 1]
      )
        current[col] = Math.min(current[col], earlier[col - 2] + 1);
    }
    earlier = previous;
    previous = current;
  }
  return previous[word.length] <= limit;
}

export interface BoardSearchDocument {
  titles: string[];
  titleWords: string[];
  metadata: string[];
  initials: string[];
}

export function makeBoardSearchDocument(
  title: string,
  originalTitle: string | null,
  year: number | null,
  metadata: string[] = [],
): BoardSearchDocument {
  const titles = [
    ...new Set(
      [title, originalTitle ?? ""].map(normalizeBoardText).filter(Boolean),
    ),
  ];
  const titleWords = [...new Set(titles.flatMap((name) => name.split(" ")))];
  const initials = titles.flatMap((name) => {
    const words = name.split(" ");
    const initial = (parts: string[]) => parts.map((word) => word[0]).join("");
    return [
      initial(words),
      initial(words.filter((word) => !STOP.has(word))),
      initial(words[0] === "the" ? words.slice(1) : words),
    ];
  });
  return {
    titles,
    titleWords,
    initials,
    metadata: [
      ...new Set(
        [String(year ?? ""), ...metadata]
          .map(normalizeBoardText)
          .filter(Boolean)
          .flatMap((word) => word.split(" ")),
      ),
    ],
  };
}

const mediaDocuments = new WeakMap<MediaItem, BoardSearchDocument>();

export function mediaSearchDocument(media: MediaItem): BoardSearchDocument {
  const cached = mediaDocuments.get(media);
  if (cached) return cached;
  const document = makeBoardSearchDocument(
    media.title,
    media.originalTitle,
    media.year,
    [
      ...media.genres,
      ...media.tags,
      ...media.cast.map((person) => person.name),
      ...media.crew
        .filter(
          (person) => person.job === "Director" || person.job === "Creator",
        )
        .map((person) => person.name),
      media.imdbId ?? "",
      media.type === MediaType.TVShow ? "tv show series" : "movie film",
    ],
  );
  mediaDocuments.set(media, document);
  return document;
}

export interface BoardQuery {
  text: string;
  words: string[];
  compact: string;
}

export function parseBoardQuery(raw: string): BoardQuery {
  const text = normalizeBoardText(expandBoardQuery(raw));
  return {
    text,
    words: text ? text.split(" ") : [],
    compact: text.replace(/ /g, ""),
  };
}

export function boardSearchScore(
  document: BoardSearchDocument,
  query: BoardQuery,
): number {
  if (!query.text) return 1;
  let score = 0;
  for (const title of document.titles) {
    if (title === query.text) return 1000;
    if (title.startsWith(query.text)) score = Math.max(score, 750);
    else if (title.includes(query.text)) score = Math.max(score, 620);
    if (title.replace(/ /g, "").includes(query.compact))
      score = Math.max(score, 600);
  }
  if (
    query.words.length === 1 &&
    query.compact.length >= 2 &&
    query.compact.length <= 8 &&
    document.initials.some((initial) => initial.startsWith(query.compact))
  )
    score = Math.max(score, 570);
  let tokenScore = 0;
  for (const token of query.words) {
    if (document.titleWords.includes(token)) tokenScore += 65;
    else if (document.titleWords.some((word) => word.startsWith(token)))
      tokenScore += 48;
    else if (document.titleWords.some((word) => word.includes(token)))
      tokenScore += 36;
    else if (document.metadata.includes(token)) tokenScore += 20;
    else if (document.metadata.some((word) => word.startsWith(token)))
      tokenScore += 12;
    else if (/^\d+$/.test(token)) return score;
    else if (document.titleWords.some((word) => closeWord(token, word)))
      tokenScore += 23;
    else return score;
  }
  return Math.max(score, 100 + (tokenScore / query.words.length) * 5);
}

export function rankOnlineSearch(
  items: TMDBSearchResult[],
  query: BoardQuery,
): TMDBSearchResult[] {
  const scored = items.map((item) => ({
    item,
    score: boardSearchScore(
      makeBoardSearchDocument(item.title, item.originalTitle, item.year),
      query,
    ),
  }));
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.item.popularity - a.item.popularity ||
      a.item.title.localeCompare(b.item.title),
  );
  const matched = scored.filter(({ score }) => score > 0);
  return (matched.length ? matched : scored.slice(0, 4)).map(
    ({ item }) => item,
  );
}
