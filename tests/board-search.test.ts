import { describe, expect, it } from "vitest";
import {
  boardSearchScore,
  makeBoardSearchDocument,
  parseBoardQuery,
  rankOnlineSearch,
} from "../src/services/board-search";
import type { TMDBSearchResult } from "../src/types/tmdb";

const score = (
  title: string,
  query: string,
  year: number | null = null,
  metadata: string[] = [],
) =>
  boardSearchScore(
    makeBoardSearchDocument(title, null, year, metadata),
    parseBoardQuery(query),
  );

describe("board search", () => {
  it("matches abbreviations, unordered words, punctuation and sequel numbers", () => {
    expect(
      score("The Lord of the Rings: The Return of the King", "lotr return"),
    ).toBeGreaterThan(0);
    expect(
      score("Harry Potter and the Philosopher's Stone", "stone hp"),
    ).toBeGreaterThan(0);
    expect(
      score("Spider-Man: No Way Home", "spiderman no way"),
    ).toBeGreaterThan(0);
    expect(score("The Hunger Games: Catching Fire", "thg")).toBeGreaterThan(0);
    expect(score("Mission: Impossible III", "mi 3")).toBeGreaterThan(0);
    expect(score("Dune: Part Two", "dune 2")).toBeGreaterThan(0);
  });
  it("finds common misspellings without retrieving unrelated titles", () => {
    expect(score("Interstellar", "intersteller")).toBeGreaterThan(0);
    expect(score("Avengers: Doomsday", "avnegres doomsdy")).toBeGreaterThan(0);
    expect(score("Black Widow", "intersteller")).toBe(0);
  });
  it("distinguishes releases by year and includes people and genres", () => {
    expect(score("Dune", "dune 2021", 2021)).toBeGreaterThan(0);
    expect(score("Dune", "dune 2021", 1984)).toBe(0);
    expect(
      score("Top Gun: Maverick", "tom cruise", 2022, ["Tom Cruise", "Action"]),
    ).toBeGreaterThan(0);
    expect(
      score("Aliens", "science fiction", 1986, ["Science Fiction"]),
    ).toBeGreaterThan(0);
  });
  it("ranks the exact movie or TV title before less relevant popular results", () => {
    const item = (
      title: string,
      year: number,
      popularity: number,
      mediaKind: "movie" | "tv",
    ) =>
      ({
        title,
        year,
        popularity,
        mediaKind,
        originalTitle: null,
      }) as TMDBSearchResult;
    const results = rankOnlineSearch(
      [
        item("Dune", 1984, 200, "movie"),
        item("Dune", 2021, 30, "movie"),
        item("Dune: Prophecy", 2024, 400, "tv"),
      ],
      parseBoardQuery("dune 2021"),
    );
    expect(results.map((result) => result.year)).toEqual([2021]);
  });
});
