import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StorageService } from "../src/services/storage";
import type { TMDBService } from "../src/api/tmdb";
import type { MediaItem } from "../src/models/media";
import { MediaStatus, MediaType } from "../src/types/enums";
import {
  boardStatus,
  moveBoardMedia,
  rateBoardMedia,
} from "../src/services/board-status-service";
import {
  addWatchSession,
  updateWatchSession,
} from "../src/services/watch-session-service";
import { clearMovieProgress } from "../src/services/movie-progress-service";
import { importEpisodesForShow } from "../src/services/episode-import";
import { markSeasonWatched } from "../src/services/episode-status-sync";
vi.mock("../src/services/watch-session-service", () => ({
  addWatchSession: vi.fn(),
  updateWatchSession: vi.fn(),
}));
vi.mock("../src/services/movie-progress-service", () => ({
  clearMovieProgress: vi.fn(),
}));
vi.mock("../src/services/episode-import", () => ({
  importEpisodesForShow: vi.fn(),
}));
vi.mock("../src/services/episode-status-sync", () => ({
  markSeasonWatched: vi.fn(),
}));

const movie = {
  id: "movie",
  type: MediaType.Movie,
  status: MediaStatus.PlanToWatch,
  watchCount: 0,
} as MediaItem;
const findSessions = vi.fn();
const update = vi.fn();
const findEpisodes = vi.fn();
const findProgress = vi.fn();
const storage = {
  watchSessions: { findByMediaId: findSessions },
  media: { update },
  episodes: { findByMediaId: findEpisodes },
  episodeProgress: { findByMediaId: findProgress },
} as unknown as StorageService;
const tmdb = {} as TMDBService;

beforeEach(() => {
  vi.resetAllMocks();
  findSessions.mockResolvedValue([]);
  findProgress.mockResolvedValue([]);
  findEpisodes.mockResolvedValue([]);
});
describe("movie board status and history", () => {
  it("logs the first completed viewing and clears partial progress", async () => {
    await moveBoardMedia(storage, tmdb, movie, MediaStatus.Completed);
    expect(addWatchSession).toHaveBeenCalledWith(
      storage,
      expect.objectContaining({
        mediaId: movie.id,
        watchDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      }),
    );
    expect(clearMovieProgress).toHaveBeenCalledWith(storage, movie.id);
    expect(update).toHaveBeenLastCalledWith(
      movie.id,
      expect.objectContaining({ status: MediaStatus.Completed }),
    );
  });
  it("keeps earlier viewings when moving around the queue and avoids a duplicate watch", async () => {
    findSessions.mockResolvedValue([{ id: "previous", inProgress: false }]);
    await moveBoardMedia(
      storage,
      tmdb,
      { ...movie, status: MediaStatus.Completed },
      MediaStatus.WatchLater,
    );
    await moveBoardMedia(
      storage,
      tmdb,
      { ...movie, status: MediaStatus.WatchLater },
      MediaStatus.Completed,
    );
    expect(addWatchSession).not.toHaveBeenCalled();
    expect(updateWatchSession).not.toHaveBeenCalled();
    expect(update).toHaveBeenLastCalledWith(
      movie.id,
      expect.objectContaining({ status: MediaStatus.Completed }),
    );
  });
  it("completes the existing in-progress session", async () => {
    findSessions.mockResolvedValue([{ id: "open", inProgress: true }]);
    await moveBoardMedia(storage, tmdb, movie, MediaStatus.Completed);
    expect(updateWatchSession).toHaveBeenCalledWith(
      storage,
      "open",
      expect.objectContaining({ inProgress: false }),
    );
    expect(addWatchSession).not.toHaveBeenCalled();
  });
  it("changes released TV episodes only, preserving earlier progress", async () => {
    const show = { ...movie, type: MediaType.TVShow };
    const watched = {
      id: "watched",
      seasonNumber: 1,
      episodeNumber: 1,
      airDate: "2020-01-01",
    };
    const unwatched = {
      id: "unwatched",
      seasonNumber: 1,
      episodeNumber: 2,
      airDate: "2020-01-02",
    };
    findEpisodes.mockResolvedValue([
      watched,
      unwatched,
      {
        id: "future",
        seasonNumber: 1,
        episodeNumber: 3,
        airDate: "2999-01-01",
      },
    ]);
    findProgress.mockResolvedValue([{ episodeId: "watched", watched: true }]);
    await moveBoardMedia(storage, tmdb, show, MediaStatus.Completed);
    expect(importEpisodesForShow).toHaveBeenCalledWith(storage, tmdb, show);
    expect(markSeasonWatched).toHaveBeenCalledWith(storage, [unwatched], true);
  });
  it("rates the last completed session while preserving queue status", async () => {
    findSessions.mockResolvedValue([
      { id: "watched", inProgress: false },
      { id: "open", inProgress: true },
    ]);
    await rateBoardMedia(storage, movie, 8);
    expect(updateWatchSession).toHaveBeenCalledWith(storage, "watched", {
      rating: 8,
    });
    expect(update).toHaveBeenLastCalledWith(movie.id, {
      status: MediaStatus.PlanToWatch,
    });
  });
  it("maps older rewatch and favorite statuses to useful board columns", () => {
    expect(boardStatus({ ...movie, status: MediaStatus.Rewatching })).toBe(
      MediaStatus.Watching,
    );
    expect(
      boardStatus({ ...movie, status: MediaStatus.Favorite, watchCount: 1 }),
    ).toBe(MediaStatus.Completed);
  });
});
